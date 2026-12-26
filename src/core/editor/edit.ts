import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, link, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { watch } from 'chokidar'
import type { FSWatcher } from 'chokidar'
import type { Host } from '../contracts/host.ts'
import type { PathRef, RemoteItem } from '../contracts/item.ts'
import type { CustomVersioning, PreferenceStore, SessionPool } from '../contracts/services.ts'
import type { Session } from '../contracts/session.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { sanitizeLocalName } from '../transfer/names.ts'
import { Mutex, sleep } from '../util/async.ts'
import { isDescendant, refOf } from '../util/paths.ts'
import { hashStream } from '../util/streams.ts'
import type { EditOptions } from './index.ts'
import { removeWorkingCopy, writeRecord } from './leftovers.ts'
import { currentRef, replaceFile, sameRevision, statOrUndefined, undoReplace } from './replace.ts'
import type { Progress } from './replace.ts'

export interface EditSessionOptions {
  pool: SessionPool
  file: RemoteItem
  folder: string
  id: string
  preferences: PreferenceStore
  versioning: CustomVersioning
  debounce: number
  options: EditOptions
}

/** Bookmarks can change while a file is open, and several can lead to the same account. */
const isSameAccount = (a: Host, b: Host) => a.protocol === b.protocol && a.vendor === b.vendor && a.hostname.toLowerCase() === b.hostname.toLowerCase() && a.port === b.port && (a.username ?? '') === (b.username ?? '') && !a.anonymous === !b.anonymous

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? ''
/** The file is in use by another program. */
const BUSY = ['EBUSY', 'EPERM', 'EACCES']

/** One file opened in an external editor: a working copy that is uploaded after every change until it is closed. */
export class EditSession {
  readonly localPath: string
  /** Resolves when the working copy is gone, or left alone because of its changes. */
  readonly closed: Promise<void>
  readonly #o: EditSessionOptions
  readonly #folder: string
  readonly #mutex = new Mutex()
  #done!: () => void
  #started: Promise<void> | undefined
  #watcher: FSWatcher | undefined
  #timer: NodeJS.Timeout | undefined
  /** Where the file is now: the current one, or one previous version, which is never written back. */
  #file: PathRef
  /** Content and attributes of the last state both sides had in common. */
  #hash = ''
  #remote: RemoteItem
  /** Content the user decided not to upload. */
  #declined: string | undefined
  #closing: Promise<void> | undefined

  constructor(o: EditSessionOptions) {
    this.#o = o
    this.#remote = o.file
    this.#file = o.file.attributes.previousVersion ? refOf(o.file) : currentRef(o.file)
    this.#folder = join(o.folder, o.id)
    this.localPath = join(this.#folder, sanitizeLocalName(o.file.name))
    this.closed = new Promise(resolve => { this.#done = resolve })
  }

  get host(): Host { return this.#o.pool.host }
  isFor(host: Host, item: RemoteItem): boolean {
    const { path, versionId } = item.attributes.previousVersion ? item : currentRef(item)
    return isSameAccount(host, this.host) && path === this.#file.path && versionId === this.#file.versionId && (item.fileId === undefined || this.#file.fileId === undefined || item.fileId === this.#file.fileId)
  }

  start(signal?: AbortSignal): Promise<void> { return this.#started = this.#start(signal) }
  async #start(signal?: AbortSignal): Promise<void> {
    try {
      await mkdir(this.#folder, { recursive: true, mode: 0o700 })
      // First of all, so that a crash leaves nothing behind that nobody knows about.
      await writeRecord(this.#folder, this.localPath)
      const writable = await this.#download(signal)
      if (writable && this.#file.versionId === undefined && !this.#o.file.attributes.previousVersion) await this.#watch()
      else await chmod(this.localPath, 0o400)
    } catch (e) {
      await this.close()
      throw toBackendError(e, { path: this.#o.file.path })
    }
  }

  /** The file is opened again: fetches it anew when only the server's copy has changed. False when this session has ended. */
  async join(pool: SessionPool, options: EditOptions): Promise<boolean> {
    await this.#started?.catch(() => undefined)
    if (this.#closing) { await this.closed; return false }
    // Questions and problems belong to the window that has opened the file last.
    await this.#mutex.run(async () => { this.#o.pool = pool; this.#o.options = options })
    await this.#synchronize()
    const { signal } = options, o = signal ? { signal } : {}
    await this.#mutex.run(async () => {
      if (!this.#watcher || await this.#hashLocal() !== this.#hash) return
      const remote = await this.#o.pool.use(s => s.features.stat(this.#file, o), o)
      if (!sameRevision(remote.attributes, this.#remote.attributes)) await this.#download(signal)
    })
    return !this.#closing
  }

  /** The file, or a folder above it, was moved. Later changes go to the new place. */
  moved(source: RemoteItem, target: RemoteItem): void {
    void this.#mutex.run(async () => {
      const { path, fileId } = this.#file
      if (path !== source.path) {
        if (isDescendant(path, source.path)) this.#file = { ...this.#file, path: target.path + path.slice(source.path.length) }
        return
      }
      const id = target.fileId ?? fileId
      this.#file = { ...currentRef(target), ...(id !== undefined && { fileId: id }) }
      // Some servers give a moved file a new date.
      if (sameRevision(source.attributes, this.#remote.attributes)) this.#remote = target
    })
  }

  /** Uploads pending changes and removes the working copy, unless that would lose changes. */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      clearTimeout(this.#timer)
      if (this.#watcher) {
        await this.#watcher.close()
        await this.#reappeared()
        await this.#synchronize()
        const hash = await this.#mutex.run(() => this.#hashLocal()).catch(() => '')
        if (hash !== undefined && hash !== this.#hash) return
      }
      await removeWorkingCopy(this.#folder)
    })().finally(() => this.#done())
    return this.#closing
  }
  /** Editors that save by replacing the file delete it for a moment. The new content is in another file then. */
  async #reappeared(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const names = await readdir(this.#folder).catch(() => [])
      if (!names.length || await this.#exists()) return
      await sleep(100)
    }
  }
  async #exists(): Promise<boolean> { return stat(this.localPath).then(() => true, e => codeOf(e) !== 'ENOENT') }

  /**
   * Returns whether the connection allows writing. The working copy is replaced only by a complete file, because everything
   * that differs from the last common state is taken for a change of the user and uploaded.
   */
  async #download(signal?: AbortSignal): Promise<boolean> {
    const o = signal ? { signal } : {}, target = this.#folder + '.download'
    try {
      const { remote, writable } = await this.#o.pool.use(async session => {
        const { features } = session
        const remote = await features.stat(this.#file, o)
        const output = createWriteStream(target, { mode: 0o600 })
        await pipeline(await features.read(this.#file, o), output, o)
        const { size } = remote.attributes
        if (size !== undefined && remote.type === 'file' && output.bytesWritten !== size) throw new BackendError('interoperability', `Only ${output.bytesWritten} of ${size} bytes could be read`)
        return { remote, writable: features.write !== undefined && !session.host.readOnly }
      }, o)
      const hash = await hashStream(createReadStream(target), 'sha256')
      try { await rename(target, this.localPath) } catch (e) {
        // An editor keeps the file locked. It goes on with the version it has, and the next upload finds the conflict.
        if (this.#hash && BUSY.includes(codeOf(e))) return writable
        throw e
      }
      this.#remote = remote
      this.#hash = hash
      this.#declined = undefined
      await writeRecord(this.#folder, this.localPath, hash)
      return writable
    } finally { await rm(target, { force: true }).catch(() => undefined) }
  }

  /** Watches the folder: many editors save by replacing the file, which ends a watch on the file itself. */
  async #watch(): Promise<void> {
    const watcher = this.#watcher = watch(this.#folder, { ignoreInitial: true, depth: 0, atomic: false, ignorePermissionErrors: true })
    // Any event counts, as names may be reported in a different case or form; the content decides.
    watcher.on('all', () => this.#schedule())
    watcher.on('error', e => this.#o.options.onError?.(toBackendError(e)))
    await new Promise<void>(resolve => { watcher.once('ready', () => resolve()) })
  }

  #schedule(): void {
    if (this.#closing) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => { void this.#synchronize() }, this.#o.debounce)
  }

  /** Uploads the working copy when its content differs from the last common state. Failures are reported, never thrown. */
  #synchronize(): Promise<void> {
    return this.#mutex.run(async () => {
      if (!this.#watcher) return
      const snapshot = this.#folder + '.snapshot'
      try {
        const source = await this.#snapshot(snapshot)
        if (source && source.hash !== this.#hash && source.hash !== this.#declined) await this.#upload(source)
      } catch (e) {
        this.#o.options.onError?.(toBackendError(e, { path: this.#file.path }))
      } finally {
        await rm(snapshot, { force: true }).catch(() => undefined)
      }
    })
  }

  /**
   * Reads the working copy without getting in the way of the editor. Windows does not replace a file that is open, but it does
   * when the file is open under a second name only.
   */
  async #read<T>(read: (path: string) => Promise<T>): Promise<T> {
    const second = this.#folder + '.reading'
    await rm(second, { force: true })
    // Not every file system knows links.
    const linked = await link(this.localPath, second).then(() => true, () => false)
    try { return await read(linked ? second : this.localPath) } finally { await rm(second, { force: true }).catch(() => undefined) }
  }

  /** Copies the working copy once it is complete. Undefined while an editor is just replacing it. */
  async #snapshot(target: string): Promise<{ path: string; size: number; hash: string } | undefined> {
    for (let attempt = 0; ; attempt++) {
      try {
        const before = await stat(this.localPath)
        await this.#read(path => pipeline(createReadStream(path), createWriteStream(target, { mode: 0o600 })))
        await sleep(Math.min(this.#o.debounce, 200))
        const after = await stat(this.localPath)
        if (before.size === after.size && before.mtimeMs === after.mtimeMs && (await stat(target)).size === after.size) return { path: target, size: after.size, hash: await hashStream(createReadStream(target), 'sha256') }
      } catch (e) {
        // Being saved: the event of the new file starts another attempt.
        if (codeOf(e) === 'ENOENT') return undefined
        if (!BUSY.includes(codeOf(e)) || attempt >= 50) throw e
        await sleep(200)
      }
    }
  }

  async #upload(source: { path: string; size: number; hash: string }): Promise<void> {
    const { pool, preferences, versioning, options: { onConflict, onUploaded } } = this.#o
    const file = this.#file
    const current = await pool.use(session => statOrUndefined(session, file))
    if (current && !sameRevision(current.attributes, this.#remote.attributes)) {
      if (!onConflict) throw new BackendError('conflict', 'The file was changed on the server since it was opened', { path: file.path })
      // Asked without occupying a connection.
      if (!await onConflict(this.#o.file, current)) { this.#declined = source.hash; return }
    }
    const temporaryId = randomUUID(), progress: Progress = {}
    const options = (session: Session) => ({ options: preferences.forHost(session.host, session.descriptor), versioning, temporaryId, progress })
    const uploaded = await pool.use(async session => {
      // The lost attempt may have given the file a new id.
      const { fileId: _, ...place } = file, target: PathRef = progress.repeated ? place : file
      try { return await session.features.stat(await replaceFile(session, target, current, source, options(session))) } finally { progress.repeated = true }
    }).catch(async (e: unknown) => {
      await pool.use(session => undoReplace(session, file, options(session))).catch(() => undefined)
      throw e
    })
    this.#file = currentRef({ ...file, ...refOf(uploaded) })
    this.#remote = uploaded
    this.#hash = source.hash
    await writeRecord(this.#folder, this.localPath, this.#hash)
    onUploaded?.(uploaded)
  }

  /** Undefined when the working copy was deleted. */
  async #hashLocal(): Promise<string | undefined> {
    try { return await this.#read(path => hashStream(createReadStream(path), 'sha256')) } catch (e) {
      if (codeOf(e) === 'ENOENT') return undefined
      throw e
    }
  }
}
