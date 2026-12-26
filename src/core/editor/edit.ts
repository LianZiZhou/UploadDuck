import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { watch } from 'chokidar'
import type { FSWatcher } from 'chokidar'
import type { PathRef, RemoteItem } from '../contracts/item.ts'
import type { CustomVersioning, PreferenceStore, SessionPool } from '../contracts/services.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { sanitizeLocalName } from '../transfer/names.ts'
import { Mutex, sleep } from '../util/async.ts'
import { refOf } from '../util/paths.ts'
import { hashStream } from '../util/streams.ts'
import type { EditOptions } from './index.ts'
import { removeWorkingCopy, writeRecord } from './leftovers.ts'
import { currentRef, replaceFile, sameRevision, statOrUndefined } from './replace.ts'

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

/** One file opened in an external editor: a working copy that is uploaded after every change until it is closed. */
export class EditSession {
  readonly localPath: string
  /** Resolves when the working copy is gone. */
  readonly closed: Promise<void>
  readonly #o: EditSessionOptions
  readonly #folder: string
  /** What is opened: the current file, or one previous version, which is never written back. */
  readonly #source: PathRef
  readonly #mutex = new Mutex()
  #done!: () => void
  #watcher: FSWatcher | undefined
  #timer: NodeJS.Timeout | undefined
  /** Content and attributes of the last state both sides had in common. */
  #hash = ''
  #remote: RemoteItem
  /** Content the user decided not to upload. */
  #declined: string | undefined
  #closing: Promise<void> | undefined

  constructor(o: EditSessionOptions) {
    this.#o = o
    this.#remote = o.file
    this.#source = o.file.attributes.previousVersion ? refOf(o.file) : currentRef(o.file)
    this.#folder = join(o.folder, o.id)
    this.localPath = join(this.#folder, sanitizeLocalName(o.file.name))
    this.closed = new Promise(resolve => { this.#done = resolve })
  }

  async start(signal?: AbortSignal): Promise<void> {
    try {
      await mkdir(this.#folder, { recursive: true })
      const writable = await this.#download(signal)
      if (writable && !this.#source.versionId && !this.#o.file.attributes.previousVersion) await this.#watch()
      else await chmod(this.localPath, 0o444)
    } catch (e) {
      await this.close()
      throw toBackendError(e, { path: this.#o.file.path })
    }
  }

  /** The file is opened again: fetches it anew when only the server's copy has changed. */
  async refresh(options: EditOptions): Promise<void> {
    this.#o.options = options
    await this.#synchronize()
    await this.#mutex.run(async () => {
      if (!this.#watcher || await this.#hashLocal() !== this.#hash) return
      const remote = await this.#o.pool.use(s => s.features.stat(this.#source, options.signal ? { signal: options.signal } : {}), options.signal ? { signal: options.signal } : {})
      if (!sameRevision(remote.attributes, this.#remote.attributes)) await this.#download(options.signal)
    })
  }

  /** Uploads pending changes and removes the working copy, unless that would lose changes. */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      clearTimeout(this.#timer)
      if (this.#watcher) {
        await this.#watcher.close()
        await this.#synchronize()
        const hash = await this.#hashLocal().catch(() => this.#hash)
        if (hash !== undefined && hash !== this.#hash) return
      }
      await removeWorkingCopy(this.#folder)
    })().finally(() => this.#done())
    return this.#closing
  }

  /** Returns whether the connection allows writing. */
  async #download(signal?: AbortSignal): Promise<boolean> {
    const o = signal ? { signal } : {}
    return this.#o.pool.use(async session => {
      const { features } = session
      this.#remote = await features.stat(this.#source, o)
      await pipeline(await features.read(this.#source, o), createWriteStream(this.localPath), o)
      this.#hash = await hashStream(createReadStream(this.localPath), 'sha256')
      this.#declined = undefined
      await writeRecord(this.#folder, this.localPath, this.#hash)
      return features.write !== undefined && !session.host.readOnly
    }, o)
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
        this.#o.options.onError?.(toBackendError(e, { path: this.#o.file.path }))
      } finally {
        await rm(snapshot, { force: true }).catch(() => undefined)
      }
    })
  }

  /** Copies the working copy once it is complete. Undefined while an editor is just replacing it. */
  async #snapshot(target: string): Promise<{ path: string; size: number; hash: string } | undefined> {
    for (let attempt = 0; ; attempt++) {
      try {
        const before = await stat(this.localPath)
        await copyFile(this.localPath, target)
        await sleep(Math.min(this.#o.debounce, 200))
        const after = await stat(this.localPath)
        if (before.size === after.size && before.mtimeMs === after.mtimeMs) return { path: target, size: after.size, hash: await hashStream(createReadStream(target), 'sha256') }
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        // Being saved: the event of the new file starts another attempt.
        if (code === 'ENOENT') return undefined
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(code ?? '') || attempt >= 50) throw e
        await sleep(200)
      }
    }
  }

  async #upload(source: { path: string; size: number; hash: string }): Promise<void> {
    const { pool, preferences, versioning, options: { onConflict, onUploaded } } = this.#o
    const file = currentRef(this.#o.file)
    const current = await pool.use(session => statOrUndefined(session, file))
    if (current && !sameRevision(current.attributes, this.#remote.attributes)) {
      if (!onConflict) throw new BackendError('conflict', 'The file was changed on the server since it was opened', { path: file.path })
      // Asked without occupying a connection.
      if (!await onConflict(this.#o.file, current)) { this.#declined = source.hash; return }
    }
    const uploaded = await pool.use(async session => {
      await replaceFile(session, file, current, source, { options: preferences.forHost(session.host, session.descriptor), versioning })
      return session.features.stat(file)
    })
    this.#remote = uploaded
    this.#hash = source.hash
    await writeRecord(this.#folder, this.localPath, this.#hash)
    onUploaded?.(uploaded)
  }

  /** Undefined when the working copy was deleted. */
  async #hashLocal(): Promise<string | undefined> {
    try { return await hashStream(createReadStream(this.localPath), 'sha256') } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
  }
}
