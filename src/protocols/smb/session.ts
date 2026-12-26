import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import type {
  CopyFeature, Credentials, DeleteFeature, ItemAttributes, ListOptions, LockFeature, MoveFeature, OpOptions, PathRef, Quota, ReadOptions, RemoteItem, SessionFeatures, VersioningFeature, WriteOptions, WriteResult,
} from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, isFolder, isRoot, joinPath, makeItem } from '../../core/util/paths.ts'
import { bufferStream } from '../../core/util/streams.ts'
import {
  abandon, childOf, closeFile, copyChunks, createEntry, flushFile, getFreeSpace, getStatus, hasTimes, listSnapshots, lockFile, openContents, openDirectory, openFile, readDirectory, remove, removeTree, rename,
  setLock, setTimes, setTimestamps, settle, truncate, visit, writeContents, writeSmall,
} from './files.ts'
import type { Details, OpenFile, Parameters, Times } from './files.ts'
import { Access, Attribute, Disposition, Options } from './messages.ts'
import type { DirectoryEntry } from './messages.ts'
import { fromWire, toWire } from './names.ts'
import { Namespace } from './namespace.ts'
import type { Place } from './namespace.ts'
import type { Identity } from './ntlm.ts'
import { isLink } from './reparse.ts'
import { interruptible, Server } from './server.ts'
import { readSettings } from './settings.ts'
import type { Settings } from './settings.ts'
import { listShares } from './shares.ts'
import { hasStatus, Status } from './status.ts'
import { toFileTime } from './wire.ts'

const PORT = 445
const ANONYMOUS: Identity = { user: '', domain: '', password: '' }
const GUEST: Identity = { user: 'Guest', domain: '', password: '' }
/** Files up to this size are uploaded with a single round trip. */
const SMALL_FILE = 256 * 1024

/** Files locked by all sessions of this process: a transfer may use another session than the one that took the lock. */
const locks = new Map<string, OpenFile>()

/** The first path segment is the share. */
export class SmbSession extends BaseSession {
  #settings!: Settings
  #server: Server | undefined
  #namespace!: Namespace
  #identity: Identity = ANONYMOUS
  /** Shares that are known without a list from the server. */
  readonly #shares = new Set<string>()
  readonly #locks = new Set<string>()
  /** The share of the bookmark has snapshots. */
  #snapshots = false
  readonly #features: SessionFeatures = this.#createFeatures()

  override get concurrent(): boolean { return true }
  get encrypted(): boolean { return this.#server?.encrypted ?? false }
  get features(): SessionFeatures { return this.#features }

  // ---- connection

  protected async open(signal?: AbortSignal): Promise<void> {
    const { host, context } = this
    const settings = this.#settings = readSettings(context)
    const server: Server = this.#server = new Server(host.hostname, host.port || PORT, context, settings, () => { if (this.#server === server) this.markDisconnected() })
    this.#namespace = new Namespace(server, settings.dfs, async (name, closing) => {
      const other = new Server(name, PORT, context, settings)
      await other.connect(closing)
      await other.login(this.#identity, closing)
      return other
    })
    await server.connect(signal)
    await this.authenticate(
      { title: `Login ${host.hostname}`, fields: { username: { label: 'Username' }, password: { label: 'Password', secret: true }, anonymous: true, save: true } },
      c => Boolean(c.anonymous || c.username && c.password !== undefined),
      c => this.#login(server, c, signal),
    )
    const share = host.defaultPath?.split('/').find(Boolean)
    if (!share) return
    this.#shares.add(share)
    // Snapshots of the server replace the versions that the application would keep itself.
    if (this.#keepsVersions()) this.#snapshots = await this.#run({ path: `/${share}`, type: 'volume' }, place => listSnapshots(place, signal), signal).then(s => s.length > 0, e => { if (isCanceled(e)) throw e; return false })
  }

  async #login(server: Server, credentials: Credentials, signal?: AbortSignal): Promise<void> {
    // Guests may see more than anonymous users, but the account is often disabled.
    const identities = credentials.anonymous ? [GUEST, ANONYMOUS] : [parseUser(credentials.username ?? '', credentials.password ?? '', this.#settings.domain)]
    for (const [i, identity] of identities.entries()) {
      if (server.closed) await server.connect(signal)
      try {
        await server.login(identity, signal)
        this.#identity = identity
        return
      } catch (e) {
        const { code } = toBackendError(e)
        if (!credentials.anonymous || code !== 'login-failure' && code !== 'access-denied') throw e
        if (i === identities.length - 1) throw new BackendError('login-failure', 'The server does not allow anonymous access', { cause: e })
      }
    }
  }

  protected async shutdown(): Promise<void> {
    const server = this.#server
    this.#server = undefined
    if (!server) return
    for (const token of this.#locks) locks.delete(token)
    this.#locks.clear()
    await Promise.all([this.#namespace.close(), server.close()])
  }

  async ping(signal?: AbortSignal): Promise<void> {
    if (!this.#server) throw new BackendError('connection-lost')
    await this.#server.ping(signal)
  }

  #keepsVersions(): boolean { return this.context.options.getBoolean('versioning.enable', false) }

  // ---- paths

  /** Runs `fn` at the location of the file; repeated when the server refers to another one. */
  async #run<T>({ path }: PathRef, fn: (place: Place) => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfAborted(signal)
    if (!this.#server) throw new BackendError('connection-lost')
    const names = path.split('/').slice(1).map(n => toWire(n, this.#settings.mapNames))
    try {
      return await this.#namespace.run(path, names, signal, fn)
    } catch (e) {
      throw toBackendError(e, { fallback: 'interoperability', path })
    }
  }
  /** For everything that changes files, which exist inside of shares only. */
  async #change<T>(ref: PathRef, fn: (place: Place) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (ref.path.split('/').length < 3) throw new BackendError('unsupported', 'Shares can only be managed on the server', { path: ref.path })
    if (ref.versionId) throw new BackendError('unsupported', 'Previous versions cannot be changed', { path: ref.path })
    return this.#run(ref, fn, signal)
  }

  #item(ref: PathRef, { attributes: bits, target, reparseTag, ...status }: Details): RemoteItem {
    const { path, versionId } = ref
    const directory = (bits & Attribute.DIRECTORY) !== 0
    const link = isLink(reparseTag)
    const letters = [[Attribute.READONLY, 'R'], [Attribute.HIDDEN, 'H'], [Attribute.SYSTEM, 'S']] as const
    const flags = letters.filter(([bit]) => bits & bit).map(([, letter]) => letter).join('')
    const attributes: ItemAttributes = {
      ...(!directory && { size: status.size }),
      ...(status.modified !== undefined && { modified: status.modified }), ...(status.created !== undefined && { created: status.created }), ...(status.accessed !== undefined && { accessed: status.accessed }),
      ...(bits & Attribute.HIDDEN && { hidden: true }),
      // The bit has another meaning for folders.
      ...(bits & Attribute.READONLY && !directory && { writable: false }),
      ...(flags && { custom: { 'smb.attributes': flags } }),
      ...(versionId !== undefined && { previousVersion: true }),
    }
    return makeItem(path, link ? 'symlink' : directory ? path.split('/').length === 2 ? 'volume' : 'directory' : 'file', attributes, {
      ...(versionId !== undefined && { versionId }), ...(link && { linkTargetType: directory ? 'directory' : 'file' }), ...(target !== undefined && { linkTarget: target }),
    })
  }

  // ---- reading

  async #stat(ref: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    throwIfAborted(signal)
    if (isRoot(ref)) return makeItem('/', 'directory')
    return this.#item(ref, await this.#run(ref, place => getStatus(place, signal, snapshotOf(ref)), signal))
  }

  async *#list(directory: PathRef, { signal }: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    if (isRoot(directory)) { yield await this.#listVolumes(signal); return }
    const opened = await this.#run(directory, place => openDirectory(place, signal, snapshotOf(directory)), signal)
    try {
      for await (const entries of readDirectory(opened, signal)) yield await mapLimit(entries, 8, entry => this.#child(directory, entry, signal))
    } catch (e) {
      throw toBackendError(e, { fallback: 'interoperability', path: directory.path })
    }
  }

  async #child(directory: PathRef, entry: DirectoryEntry, signal?: AbortSignal): Promise<RemoteItem> {
    const ref: PathRef = { path: joinPath(directory.path, fromWire(entry.name, this.#settings.mapNames)), type: 'file', ...(directory.versionId !== undefined && { versionId: directory.versionId }) }
    if (!isLink(entry.reparseTag)) return this.#item(ref, entry)
    const { target } = await this.#run(ref, place => getStatus(place, signal, snapshotOf(ref)), signal).catch(e => { if (isCanceled(e)) throw e; return { target: undefined } })
    return this.#item(ref, { ...entry, ...(target !== undefined && { target }) })
  }

  async #listVolumes(signal?: AbortSignal): Promise<RemoteItem[]> {
    throwIfAborted(signal)
    const server = this.#server
    if (!server) throw new BackendError('connection-lost')
    const volume = (name: string) => makeItem(`/${name}`, 'volume')
    let shares
    try {
      shares = await listShares(server, signal)
    } catch (e) {
      const error = toBackendError(e, { fallback: 'interoperability' })
      if (isCanceled(error) || server.closed) throw error
      this.context.transcript('info', error.message)
      if (!this.#shares.size) await this.#askForShare(server, signal)
      return [...this.#shares].map(volume)
    }
    const items = shares.filter(s => s.kind === 'disk' && s.name.toUpperCase() !== 'IPC$').map(s => makeItem(`/${s.name}`, 'volume', { ...((s.special || s.name.endsWith('$')) && { hidden: true }), ...(s.comment && { custom: { 'smb.comment': s.comment } }) }))
    const listed = new Set(items.map(i => i.name.toLowerCase()))
    // Servers do not list every share, and the one of the bookmark may be misspelled.
    const unlisted = [...this.#shares].filter(name => !listed.has(name.toLowerCase()))
    const exists = await Promise.all(unlisted.map(name => server.tree(name, signal).then(() => true, e => { if (isCanceled(e)) throw e; return false })))
    return [...items, ...unlisted.filter((_, i) => exists[i]).map(volume)]
  }

  async #askForShare(server: Server, signal?: AbortSignal): Promise<void> {
    for (let reason = 'The server does not list its shares. Enter the name of a share.'; ;) {
      const answer = await this.context.login.prompt(this.host, this.descriptor, { title: 'Share Name', reason, fields: { username: { label: 'Share Name' } } })
      const share = answer.username?.replace(/^[\\/]+|[\\/]+$/g, '')
      if (!share) continue
      try {
        await server.tree(toWire(share, false), signal)
        this.#shares.add(share)
        return
      } catch (e) {
        if (!hasStatus(e, Status.BAD_NETWORK_NAME, Status.ACCESS_DENIED)) throw e
        reason = `${e.message}. Enter the name of a share.`
      }
    }
  }

  async #read(file: PathRef, { signal, offset = 0, length = Infinity }: ReadOptions = {}): Promise<Readable> {
    try {
      return await this.#run(file, place => openContents(place, offset, length, signal, snapshotOf(file)), signal)
    } catch (e) {
      throw hasStatus(e, Status.FILE_IS_A_DIRECTORY) ? new BackendError('invalid-argument', 'This is a folder', { path: file.path, cause: e }) : e
    }
  }

  // ---- writing

  async #write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { signal, size, lockToken } = options
    const times: Times = { created: options.created, modified: options.modified }
    try {
      const locked = lockToken === undefined ? undefined : locks.get(lockToken)
      // A lock ends with its connection.
      if (locked && !locked.place.server.closed) return this.#written(file, await this.#writeLocked(locked, source, options, times))
      let content = source
      if (size !== undefined && size <= SMALL_FILE && !options.append) {
        const data = await this.#collect(source, size, file.path, signal)
        const status = await this.#change(file, place => this.#replace(place, p => writeSmall(place, p, data, times, signal), async () => undefined, options), signal)
        if (status) return this.#written(file, { ...status, reparseTag: 0 })
        content = bufferStream(data)
      }
      const opened = await this.#change(file, place => options.append
        ? openFile(place, { ...WRITING, disposition: Disposition.OPEN_IF }, signal)
        : this.#replace(place, p => openFile(place, p, signal), async p => { const f = await openFile(place, p, signal); await truncate(f, 0, signal); return f }, options), signal)
      try {
        const status = await this.#fill(opened, content, options, times)
        return this.#written(file, { ...status ?? await getStatus(opened.place, signal), reparseTag: 0 })
      } catch (e) {
        await abandon(opened, signal)
        throw toBackendError(e, { fallback: 'interoperability', path: file.path })
      }
    } catch (e) {
      source.destroy()
      throw toBackendError(e, { fallback: 'interoperability', path: file.path })
    }
  }

  /** Servers refuse to overwrite hidden and system files, but allow to replace their contents. */
  async #replace<T>(place: Place, overwrite: (p: Parameters) => Promise<T>, rewrite: (p: Parameters) => Promise<T>, { exists, signal }: WriteOptions): Promise<T> {
    try {
      return await overwrite({ ...WRITING, disposition: Disposition.OVERWRITE_IF })
    } catch (e) {
      if (!hasStatus(e, Status.ACCESS_DENIED) || exists === false) throw e
      const status = await getStatus(place, signal).catch(() => undefined)
      if (!status || !(status.attributes & (Attribute.HIDDEN | Attribute.SYSTEM))) throw e
      return rewrite({ ...WRITING, disposition: Disposition.OPEN })
    }
  }

  async #collect(source: Readable, size: number, path: string, signal?: AbortSignal): Promise<Buffer> {
    const onAbort = () => source.destroy(new BackendError('canceled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      throwIfAborted(signal)
      const parts: Buffer[] = []
      let length = 0
      for await (const chunk of source as AsyncIterable<Buffer>) {
        length += chunk.length
        if (length > size) break
        parts.push(chunk)
      }
      if (length !== size) throw sizeError(size, length, path)
      return Buffer.concat(parts)
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** Writes the contents and closes the file. */
  async #fill(file: OpenFile, source: Readable, { signal, size, append, offset = 0 }: WriteOptions, times: Times): Promise<Omit<Details, 'reparseTag'> | undefined> {
    const start = append ? offset : 0
    if (append) {
      if (file.status.size < start) throw new BackendError('conflict', 'The file on the server is shorter than expected', { path: file.place.path })
      if (file.status.size > start) await truncate(file, start, signal)
    }
    const written = await writeContents(file, source, start, signal)
    if (size !== undefined && written !== size) throw sizeError(size, written, file.place.path)
    if (hasTimes(times)) await setTimes(file, times, signal)
    return closeFile(file, signal)
  }

  /** Uses the file that was opened for the lock, because it keeps out every other one. */
  async #writeLocked(file: OpenFile, source: Readable, { signal, size, append, offset = 0 }: WriteOptions, times: Times): Promise<Details> {
    const start = append ? offset : 0
    if ((await getStatus(file.place, signal)).size < start) throw new BackendError('conflict', 'The file on the server is shorter than expected', { path: file.place.path })
    await setLock(file, false, signal)
    try {
      await truncate(file, start, signal)
      const written = await writeContents(file, source, start, signal)
      if (size !== undefined && written !== size) throw sizeError(size, written, file.place.path)
      if (hasTimes(times)) await setTimes(file, times, signal)
      // Others can only see the contents reliably after this, as the file stays open.
      await flushFile(file, signal)
    } finally {
      // Also after an abort, but then without waiting.
      await interruptible(setLock(file, true), signal)
    }
    return getStatus(file.place, signal)
  }

  #written(file: PathRef, status: Details): WriteResult {
    return { ref: { path: file.path, type: 'file' }, attributes: this.#item({ path: file.path, type: 'file' }, status).attributes }
  }

  async #create(ref: PathRef, kind: 'file' | 'directory', signal?: AbortSignal): Promise<RemoteItem> {
    const status = await this.#change(ref, place => createEntry(place, kind, signal), signal)
    return this.#item({ path: ref.path, type: kind }, { ...status, reparseTag: 0 })
  }

  async #rename(source: PathRef, target: PathRef, overwrite: boolean, signal?: AbortSignal): Promise<RemoteItem> {
    const parent: PathRef = { path: dirname(target.path), type: 'directory' }
    const to = await this.#change(target, () => this.#run(parent, async folder => {
      if (folder.name) await visit(folder, signal)
      return childOf(folder, toWire(basename(target.path), this.#settings.mapNames))
    }, signal), signal)
    await this.#change(source, async from => {
      if (from.tree !== to.tree) throw new BackendError('unsupported', 'Files cannot be moved between shares', { path: source.path })
      try {
        await rename(from, to, overwrite, signal)
      } catch (e) {
        // The server does not replace folders.
        if (!overwrite || !hasStatus(e, Status.ACCESS_DENIED, Status.OBJECT_NAME_COLLISION) || from.name.toLowerCase() === to.name.toLowerCase()) throw e
        const existing = await getStatus(to, signal).catch(() => undefined)
        if (!existing || !(existing.attributes & Attribute.DIRECTORY)) throw e
        await removeTree(to, signal)
        await rename(from, to, false, signal)
      }
    }, signal)
    return this.#stat({ path: target.path, type: source.type }, signal)
  }

  async #copy(source: PathRef, target: PathRef, overwrite: boolean, signal?: AbortSignal): Promise<RemoteItem> {
    if (source.path.toLowerCase() === target.path.toLowerCase() && !source.versionId) throw new BackendError('conflict', 'A file cannot be copied to itself', { path: source.path })
    if (isFolder(source)) {
      await this.#create(target, 'directory', signal).catch(e => { if (!overwrite || !hasStatus(e, Status.OBJECT_NAME_COLLISION)) throw e })
      return this.#stat({ path: target.path, type: 'directory' }, signal)
    }
    const from = await this.#run(source, place => openFile(place, { access: Access.READ_DATA | Access.READ_ATTRIBUTES, options: Options.NON_DIRECTORY, snapshot: snapshotOf(source) }, signal), signal)
    try {
      // The server reads the target while it copies.
      const access = WRITING.access | Access.READ_DATA
      const to = await this.#change(target, place => overwrite
        ? this.#replace(place, p => openFile(place, { ...p, access }, signal), async p => { const f = await openFile(place, { ...p, access }, signal); await truncate(f, 0, signal); return f }, { signal })
        : openFile(place, { ...WRITING, access, disposition: Disposition.CREATE }, signal), signal)
      try {
        await this.#copyContents(from, to, signal)
        await setTimes(to, { modified: from.status.modified }, signal)
        await closeFile(to, signal)
      } catch (e) {
        await settle(abandon(to).then(() => overwrite ? undefined : remove(to.place)), signal)
        throw toBackendError(e, { fallback: 'interoperability', path: target.path })
      }
    } finally {
      await abandon(from, signal)
    }
    return this.#stat({ path: target.path, type: 'file' }, signal)
  }

  /** Lets the server copy when it can; otherwise the data takes the way through this computer. */
  async #copyContents(from: OpenFile, to: OpenFile, signal?: AbortSignal): Promise<void> {
    if (from.place.server === to.place.server) {
      try {
        return await copyChunks(from, to, signal)
      } catch (e) {
        const { code } = toBackendError(e)
        // Some servers only copy inside of one share.
        if (code !== 'unsupported' && code !== 'access-denied' && code !== 'not-found' && code !== 'invalid-argument') throw e
      }
    }
    const source = await openContents(from.place, 0, Infinity, signal, from.snapshot)
    await writeContents(to, source, 0, signal)
  }

  async #delete(items: PathRef[], { signal, onDeleted }: OpOptions & { onDeleted?: (item: PathRef) => void } = {}): Promise<void> {
    const one = async (item: PathRef) => {
      await this.#change(item, place => isFolder(item) ? removeTree(place, signal) : remove(place, signal), signal)
      onDeleted?.(item)
    }
    // A folder may follow its own contents.
    let files: PathRef[] = []
    for (const item of items) {
      if (!isFolder(item)) { files.push(item); continue }
      await mapLimit(files, 16, one)
      files = []
      await one(item)
    }
    await mapLimit(files, 16, one)
  }

  // ---- other features

  /** Previous versions from the snapshots of the volume, newest first, each content once. */
  async #versions(file: PathRef, signal?: AbortSignal): Promise<RemoteItem[]> {
    let tokens: string[]
    try {
      tokens = await this.#run(file, place => listSnapshots(place, signal), signal)
    } catch (e) {
      if (hasStatus(e, Status.INVALID_DEVICE_REQUEST, Status.NOT_SUPPORTED)) return []
      throw e
    }
    const status = (snapshot?: bigint) => this.#run(file, place => getStatus(place, signal, snapshot), signal).catch(e => { if (toBackendError(e).code === 'not-found') return undefined; throw e })
    const refs = tokens.sort().reverse().map((versionId): PathRef => ({ path: file.path, type: file.type, versionId }))
    const [current, ...old] = await mapLimit([undefined, ...refs], 8, ref => status(ref && snapshotOf(ref)))
    let newer = current
    return refs.flatMap((ref, i) => {
      const version = old[i]
      if (!version || newer && version.modified === newer.modified && version.size === newer.size) return []
      newer = version
      return [this.#item(ref, version)]
    })
  }

  async #quota({ signal, path }: OpOptions & { path?: PathRef } = {}): Promise<Quota> {
    const share = path?.path.split('/')[1] || [...this.#shares][0]
    if (!share) throw new BackendError('unsupported', 'Choose a share to see its free space')
    const { total, free, available } = await this.#run({ path: `/${share}`, type: 'volume' }, place => getFreeSpace(place, signal), signal)
    return { used: total - free, available }
  }

  async #lock(file: PathRef, signal?: AbortSignal): Promise<string> {
    const token = randomUUID()
    locks.set(token, await this.#change(file, place => lockFile(place, signal), signal))
    this.#locks.add(token)
    return token
  }
  async #unlock(file: PathRef, token: string, signal?: AbortSignal): Promise<void> {
    const locked = locks.get(token)
    if (!locked) throw new BackendError('not-found', 'The lock does not exist any more', { path: file.path })
    locks.delete(token)
    this.#locks.delete(token)
    if (!locked.place.server.closed) await closeFile(locked, signal)
  }

  #createFeatures(): SessionFeatures {
    const self = this
    const sameShare = (a: PathRef, b: PathRef) => a.path.split('/')[1]!.toLowerCase() === b.path.split('/')[1]!.toLowerCase()
    const move: MoveFeature = { recursive: true, supported: sameShare, run: (s, t, o) => self.#rename(s, t, o?.overwrite ?? false, o?.signal) }
    // Folders are copied one by one by the caller. Links have no contents that could be copied.
    const copy: CopyFeature = { recursive: false, supported: s => s.type !== 'symlink', run: (s, t, o) => self.#copy(s, t, o?.overwrite ?? false, o?.signal) }
    const remove: DeleteFeature = { recursive: true, run: (items, o) => self.#delete(items, o) }
    const lock: LockFeature = { lock: (f, o) => self.#lock(f, o?.signal), unlock: (f, token, o) => self.#unlock(f, token, o?.signal) }
    const versioning: VersioningFeature = {
      deletable: false,
      versions: (f, o) => self.#versions(f, o?.signal),
      // The snapshot itself stays as it is; its contents become the current file.
      revert: async (v, o) => { await self.#copy(v, { path: v.path, type: 'file' }, true, o?.signal) },
    }
    return {
      home: async () => ({ path: '/', type: 'directory' }),
      list: (d, o) => self.#list(d, o),
      stat: (p, o) => self.#stat(p, o?.signal),
      read: (f, o) => self.#read(f, o),
      write: (f, source, o) => self.#write(f, source, o),
      mkdir: (d, o) => self.#create(d, 'directory', o?.signal),
      touch: async (f, o) => {
        const item = await self.#create(f, 'file', o?.signal)
        const times: Times = { created: o?.created, modified: o?.modified }
        if (!hasTimes(times)) return item
        await self.#change(f, place => setTimestamps(place, times, o?.signal), o?.signal)
        return self.#stat(f, o?.signal)
      },
      move, copy, delete: remove, lock,
      timestamps: { set: (item, times, o) => self.#change(item, place => setTimestamps(place, times, o?.signal), o?.signal) },
      quota: o => self.#quota(o),
      /** Absent when the user wants the application to keep versions and the server does not. */
      get versioning() { return self.#keepsVersions() && !self.#snapshots ? undefined : versioning },
    }
  }
}

const WRITING = {
  access: Access.WRITE_DATA | Access.READ_ATTRIBUTES | Access.WRITE_ATTRIBUTES, options: Options.NON_DIRECTORY | Options.SEQUENTIAL_ONLY, attributes: Attribute.NORMAL,
} as const satisfies Parameters

const sizeError = (expected: number, actual: number, path: string) => new BackendError('interoperability', `Expected ${expected} bytes, got ${actual}`, { path })

/** `DOMAIN\\user`, `user@domain` or a plain name in the default domain. */
function parseUser(name: string, password: string, defaultDomain: string): Identity {
  const slash = name.indexOf('\\')
  if (slash >= 0) return { domain: name.slice(0, slash), user: name.slice(slash + 1), password }
  // The server knows the domain of a principal name.
  return { domain: name.includes('@') ? '' : defaultDomain, user: name, password }
}

/** Time of a snapshot, from its token `@GMT-YYYY.MM.DD-HH.MM.SS`. */
function snapshotOf({ versionId, path }: PathRef): bigint | undefined {
  if (versionId === undefined) return undefined
  const m = /^@GMT-(\d{4})\.(\d\d)\.(\d\d)-(\d\d)\.(\d\d)\.(\d\d)$/.exec(versionId)
  if (!m) throw new BackendError('invalid-argument', 'Invalid version', { path })
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number) as [number, number, number, number, number, number]
  return toFileTime(Date.UTC(year, month - 1, day, hour, minute, second))
}
