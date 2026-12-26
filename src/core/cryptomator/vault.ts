import type { Logger } from '../contracts/context.ts'
import type { ItemAttributes, PathRef, RemoteItem } from '../contracts/item.ts'
import type { ListOptions, OpOptions, SessionFeatures } from '../contracts/session.ts'
import { BackendError, isCanceled, toBackendError } from '../errors.ts'
import { mapLimit, sleep } from '../util/async.ts'
import { basename, dirname, isDescendant, isFolder, joinPath, makeItem, normalizePath } from '../util/paths.ts'
import { bufferStream, readAll } from '../util/streams.ts'
import { clearSize, openAll, sealAll } from './content.ts'
import type { NodeType } from './content.ts'
import { entryPath, nameBytes } from './layout.ts'
import type { Folder, Layout, Slot } from './layout.ts'
import { vaultFailure } from './primitives.ts'

/** The undecorated session that an operation runs on. */
export interface Io { readonly features: SessionFeatures; readonly concurrent: boolean }
type Report = (item: RemoteItem, reason: string) => void
/** An existing entry of a vault. */
export interface Entry { type: NodeType; slot: Slot; parent: Folder; name: string; /** Item at `slot.path`. */ item: RemoteItem }

/** Other clients can replace folders, so ids are read again after this time. Milliseconds. */
const FOLDER_TTL = 60_000
/** The same before a change, which would hit the wrong folder or get lost in one that is gone. */
const FOLDER_TTL_CHANGE = 5_000
/** Time in which another client that has started to create the same folder may still replace its id. */
const YOUNG = 15_000
const CLEANUP_TIMEOUT = 10_000
/** Time in which a server may still carry out a removal after the connection was lost, and what is waited for it. */
const DOUBT = 60_000
const SETTLE = 3_000
const MAX_LINKS = 16
/** File with the full name in the container of a shortened one. */
const LONG_NAME = 'name.c9s'
const CONTAINER = /\.(c9r|c9s|uvf)$/
const MAX_LONG_NAMES = 20_000
const PARALLEL = 8

export function isNotFound(e: unknown): boolean { return e instanceof BackendError && e.code === 'not-found' }
export function signalOf(options?: OpOptions): OpOptions { return options?.signal ? { signal: options.signal } : {} }
/** Reads one of the small files that make up the structure of a vault. */
export async function readSmall(io: Io, file: PathRef, options?: OpOptions): Promise<Buffer> {
  try { return await readAll(await io.features.read(file, signalOf(options)), 256 * 1024) } catch (e) { throw toBackendError(e) }
}

const located = new WeakSet<BackendError>()
/** Replaces the encrypted path in an error by the one the user knows. The first, most specific path wins. */
export function withClearPath(e: unknown, path: string): BackendError {
  if (e instanceof BackendError && located.has(e)) return e
  const { code, message, title, status, retryAfter } = toBackendError(e)
  const error = new BackendError(code, message, { title, path, cause: e, ...(status !== undefined && { status }), ...(retryAfter !== undefined && { retryAfter }) })
  located.add(error)
  return error
}

/** Attributes that are as true for the clear text as for the encrypted file. Everything else is dropped. */
const KEPT = ['modified', 'created', 'accessed', 'etag', 'mode', 'owner', 'group', 'acl', 'storageClass', 'region', 'encryption', 'previousVersion', 'deleteMarker', 'trashed', 'hidden', 'lockToken', 'revision', 'incompleteUpload', 'readable', 'writable'] as const satisfies (keyof ItemAttributes)[]
export function clearAttributes(attributes: ItemAttributes): ItemAttributes {
  return Object.fromEntries(KEPT.filter(k => attributes[k] !== undefined).map(k => [k, attributes[k]]))
}

/** An unlocked vault. Shared by all sessions of a connection, therefore every method takes the session to use. */
export class Vault {
  readonly directory: PathRef
  readonly format: number
  readonly layout: Layout
  readonly #log: Logger | undefined
  /** Folders by clear-text path; `link` marks paths that lead there through a link. */
  readonly #folders = new Map<string, { folder: Folder; since: number; link: boolean }>()
  /** Full names of shortened ones by path of the mapping file. They never change, since the short name is a hash. */
  readonly #longNames = new Map<string, string>()
  /** Remote folders known to exist. */
  readonly #existing = new Set<string>()
  /** Folders created here by the path of their storage, with the time. */
  readonly #young = new Map<string, number>()
  /** Containers of files that are being uploaded here. They are incomplete, but nothing is wrong with them. */
  readonly filling = new Set<string>()
  /** Containers whose removal got no answer, with the time. */
  readonly #doubtful = new Map<string, number>()
  /** Emptied containers that could not be removed. The next listing tries again. */
  readonly #leftovers = new Set<string>()
  #users = 0
  #retired = false

  constructor(directory: PathRef, format: number, layout: Layout, log?: Logger) {
    this.directory = directory
    this.format = format
    this.layout = layout
    this.#log = log
  }

  ref(path: string, type: 'file' | 'directory' = 'file'): PathRef {
    return { path, type, ...(this.directory.region !== undefined && { region: this.directory.region }) }
  }
  contains(path: string): boolean { return path === this.directory.path || isDescendant(path, this.directory.path) }

  // ---- keys
  /** Keeps the keys until the returned function is called, even if the vault is locked in the meantime. */
  hold(): () => void {
    if (this.#retired && !this.#users) throw vaultFailure('The vault is locked.', { path: this.directory.path })
    this.#users++
    let held = true
    return () => {
      if (!held) return
      held = false
      if (!--this.#users && this.#retired) this.#destroy()
    }
  }
  async use<T>(fn: () => Promise<T>): Promise<T> {
    const release = this.hold()
    try { return await fn() } finally { release() }
  }
  /** Overwrites the keys as soon as nobody needs them any more. */
  retire(): void {
    this.#retired = true
    if (!this.#users) this.#destroy()
  }
  #destroy(): void {
    this.layout.destroy()
    this.#folders.clear()
  }

  // ---- small files
  readSmall(io: Io, path: string, options?: OpOptions): Promise<Buffer> { return readSmall(io, this.ref(path), options) }
  async writeSmall(io: Io, path: string, data: Buffer, options?: OpOptions): Promise<void> {
    await io.features.write!(this.ref(path), bufferStream(data), { size: data.length, ...signalOf(options) })
  }

  // ---- folders
  /** An id is only as recent as the ids of the folders it was found through. */
  #remember(path: string, folder: Folder, through: string[], link = false): Folder {
    const since = Math.min(Date.now(), ...through.map(p => this.#folders.get(p)?.since ?? Infinity))
    this.#folders.set(path, { folder, since, link })
    return folder
  }
  #cached(path: string) {
    const known = this.#folders.get(path)
    return known && known.since > Date.now() - FOLDER_TTL ? known : undefined
  }
  /** Has to be called before a change. */
  renew(): void {
    const limit = Date.now() - FOLDER_TTL_CHANGE
    for (const [path, { since }] of this.#folders) if (since <= limit) this.#folders.delete(path)
  }
  /** A removal whose answer got lost may still be carried out, and would take along what was stored in the same container since. */
  async #settle(io: Io, path: string, slot: Slot, options?: OpOptions): Promise<void> {
    const { container } = slot
    if (container === undefined || (this.#doubtful.get(container) ?? 0) < Date.now() - DOUBT) return
    await sleep(SETTLE, options?.signal)
    if (!await this.isComplete(io, slot, options)) throw new BackendError('retriable', undefined, { path })
    const { long } = await this.slot(io, path, 'file', options)
    if (long) this.#longNames.delete(long.path)
    await this.repairLongName(io, { ...slot, ...(long && { long }) }, options)
    this.#doubtful.delete(container)
  }
  /**
   * Has to be called after something was stored for the entry at `path`. Another client may have replaced a folder above
   * it meanwhile: uploads can take hours, and not every server lets only one client create a folder. The new entry would
   * be out of reach then, so the caller has to repeat the operation.
   */
  async confirm(io: Io, path: string, slot: Slot, options?: OpOptions): Promise<void> {
    await this.#settle(io, path, slot, options)
    this.renew()
    for (const [storage, time] of this.#young) if (time <= Date.now() - YOUNG) this.#young.delete(storage)
    for (const [known, { folder }] of this.#folders) if (this.#young.has(folder.path)) this.#folders.delete(known)
    const now = await this.slot(io, path, 'file', options).catch((e: unknown) => { if (isNotFound(e)) return undefined; throw e })
    // The type makes no difference for the folder that an entry is in.
    if (now && dirname(entryPath(now)) === dirname(entryPath(slot))) return
    this.forgetFolders()
    throw new BackendError('retriable', 'The folder was replaced by another client in the meantime.', { path })
  }
  /** Has to be called when folders or links were changed. Links make it hard to tell which paths are affected. */
  forgetFolders(): void { this.#folders.clear() }

  /** The folder stored under exactly this name; links are not followed. */
  async #child(io: Io, parent: Folder, name: string, options?: OpOptions): Promise<Folder | undefined> {
    try {
      return this.layout.openFolder(await this.readSmall(io, this.layout.slot(parent, name, 'directory').path, options))
    } catch (e) { if (isNotFound(e)) return undefined; throw e }
  }
  /** Resolves a clear-text folder, following links. Rejects with `not-found`. */
  async folder(io: Io, path: string, options?: OpOptions, links = 0): Promise<Folder> {
    if (path === this.directory.path) return this.layout.root
    const known = this.#cached(path)
    if (known) return known.folder
    const parent = await this.folder(io, dirname(path), options, links)
    const folder = await this.#child(io, parent, basename(path), options)
    if (folder) return this.#remember(path, folder, [dirname(path)])
    const target = await this.#linkTarget(io, parent, path, options)
    if (target === undefined || links >= MAX_LINKS) throw new BackendError('not-found', undefined, { path })
    return this.#remember(path, await this.folder(io, target, options, links + 1), [dirname(path), target], true)
  }
  /** The folder at `path` and all folders above it as they are now, through links. The last one is the folder itself. */
  async lineage(io: Io, path: string, options?: OpOptions, links = 0): Promise<Folder[]> {
    if (path === this.directory.path) return [this.layout.root]
    const above = await this.lineage(io, dirname(path), options, links)
    const folder = await this.#child(io, above.at(-1)!, basename(path), options)
    if (folder) return [...above, folder]
    const target = await this.#linkTarget(io, above.at(-1)!, path, options)
    if (target === undefined || links >= MAX_LINKS) throw new BackendError('not-found', undefined, { path })
    return this.lineage(io, target, options, links + 1)
  }
  /** Path a link points to, or undefined when there is no link or its target is outside of the vault. */
  async #linkTarget(io: Io, parent: Folder, path: string, options?: OpOptions): Promise<string | undefined> {
    let target: string
    try { target = await this.readLink(io, this.layout.slot(parent, basename(path), 'symlink').path, options) } catch (e) { if (isNotFound(e)) return undefined; throw e }
    const resolved = normalizePath(target.startsWith('/') ? target : joinPath(dirname(path), target))
    return this.contains(resolved) ? resolved : undefined
  }
  async readLink(io: Io, path: string, options?: OpOptions): Promise<string> {
    return openAll(this.layout.content, 'symlink', await this.readSmall(io, path, options)).toString('utf8')
  }

  /** Creates a remote folder unless it exists. False when somebody else has created it, as far as the server tells. */
  async ensure(io: Io, path: string, options?: OpOptions): Promise<boolean> {
    if (this.#existing.has(path)) return false
    let created = true
    try {
      await io.features.mkdir!(this.ref(path, 'directory'), signalOf(options))
    } catch (e) {
      if (isCanceled(e)) throw e
      // Servers report an existing folder in many ways.
      const found = await io.features.stat(this.ref(path, 'directory'), signalOf(options)).catch(() => undefined)
      if (found?.type !== 'directory') throw e
      created = false
    }
    // Containers can be deleted by any client; only the few folders above the contents are worth remembering.
    if (dirname(dirname(path)) === this.directory.path || dirname(path) === this.directory.path) this.#existing.add(path)
    return created
  }
  /** Creates the remote folder for the children of `folder`, with the backup of its id. */
  async createStorage(io: Io, folder: Folder, options?: OpOptions): Promise<void> {
    const create = async () => { await this.ensure(io, dirname(folder.path), options); await this.ensure(io, folder.path, options) }
    try { await create() } catch (e) {
      if (!isNotFound(e)) throw e
      // Another client has removed the empty folder above.
      this.#existing.clear()
      await create()
    }
    const backup = this.layout.backup?.(folder)
    if (backup) await this.writeSmall(io, backup.path, backup.data, options)
  }
  /** Removes the storage of a folder that did not become visible. */
  async discardStorage(io: Io, folder: Folder): Promise<void> {
    await this.#cleanUp(io, async options => { await this.#delete(io, await this.#collect(this.tree(io, folder.path, options)), options) })
  }
  /** Writes the full name of a shortened one. */
  async writeLongName(io: Io, { long }: Slot, options?: OpOptions): Promise<void> {
    if (long) await this.writeSmall(io, long.path, Buffer.from(long.name), options)
  }
  /** Creates what has to exist before a file can be stored at `slot`. */
  async prepare(io: Io, slot: Slot, options?: OpOptions): Promise<void> {
    const { container, long } = slot
    if (long && !long.beside && !container) { await this.ensure(io, dirname(dirname(long.path)), options); await this.ensure(io, dirname(long.path), options) }
    // An entry without its name would be unreadable, so the name goes first where it is stored outside.
    if (long?.beside || !container) await this.writeLongName(io, slot, options)
    if (!container) return
    await this.ensure(io, container, options)
    if (!long?.beside) await this.writeLongName(io, slot, options)
  }
  /** An upload would not make a file visible again whose full name got lost. */
  async repairLongName(io: Io, slot: Slot, options?: OpOptions): Promise<void> {
    const { long } = slot
    if (!long) return
    try { await this.#longName(io, { path: long.path, matches: name => name === long.name }, options) } catch (e) {
      if (!(e instanceof BackendError) || (e.code !== 'vault-failure' && e.code !== 'not-found')) throw e
      await this.writeLongName(io, slot, options)
    }
  }
  /** Runs `store`, which puts contents into the container of `slot`. A failure leaves no incomplete entry behind. */
  async fill<T>(io: Io, slot: Slot, store: () => Promise<T>): Promise<T> {
    const { container } = slot
    if (!container) return store()
    this.filling.add(container)
    try { return await store() } catch (e) { await this.tidy(io, slot); throw e } finally { this.filling.delete(container) }
  }
  /** Stores one of the small files that make an entry. */
  #store(io: Io, slot: Slot, data: Buffer, options?: OpOptions): Promise<void> {
    return this.fill(io, slot, async () => { await this.prepare(io, slot, options); await this.writeSmall(io, slot.path, data, options) })
  }
  /** Registers a folder below `parent`. This makes it visible, so its storage has to exist already. */
  async link(io: Io, parent: Folder, path: string, folder: Folder, options?: OpOptions): Promise<void> {
    await this.#store(io, this.layout.slot(parent, basename(path), 'directory'), this.layout.sealFolder(folder), options)
  }
  /** Creates a folder. Rejects with `conflict` when another client was faster. */
  async createFolder(io: Io, path: string, options?: OpOptions): Promise<void> {
    const parent = await this.folder(io, dirname(path), options)
    const name = basename(path)
    const slot = this.layout.slot(parent, name, 'directory')
    const taken = async () => slot.container !== undefined && (await this.#contents(io, slot.container, options)).some(i => i.name !== LONG_NAME)
    if (slot.container) {
      try {
        if (slot.long?.beside) await this.writeLongName(io, slot, options)
        // On most servers only one client can create the container. The other one gives it time to write the id.
        const mine = await this.ensure(io, slot.container, options)
        let found = await taken()
        for (let i = 0; !mine && !found && i < 5; i++) { await sleep(200, options?.signal); found = await taken() }
        if (found) throw new BackendError('conflict', undefined, { path })
      } catch (e) { await this.tidy(io, slot); throw e }
    }
    const folder = this.layout.newFolder()
    let stored: Folder | undefined
    try {
      await this.createStorage(io, folder, options)
      this.#young.set(folder.path, Date.now())
      if (slot.container) {
        if (!slot.long?.beside) await this.writeLongName(io, slot, options)
        // Object stores let everybody create the container. Nothing may come between this look for another client and the id.
        if (await taken()) throw new BackendError('conflict', undefined, { path })
        await this.writeSmall(io, slot.path, this.layout.sealFolder(folder), options)
      } else await this.link(io, parent, path, folder, options)
      // Where both could write, everybody has to use the id that was written last.
      stored = await this.#child(io, parent, name, options)
      if (!stored) throw new BackendError('not-found', undefined, { path })
    } catch (e) {
      // The answer to a request that succeeded may have been lost. A visible folder keeps its storage.
      await this.#cleanUp(io, async o => { stored = await this.#child(io, parent, name, o); if (stored?.path !== folder.path) await this.discardStorage(io, folder) })
      await this.tidy(io, slot)
      this.forgetFolders()
      throw e
    }
    if (stored.path !== folder.path) await this.discardStorage(io, folder)
    await this.confirm(io, path, slot, options)
  }
  async writeLink(io: Io, parent: Folder, name: string, target: string, options?: OpOptions): Promise<void> {
    await this.#store(io, this.layout.slot(parent, name, 'symlink'), sealAll(this.layout.content, 'symlink', nameBytes(target)), options)
  }

  // ---- cleaning up
  /** Runs after a failure or an abort, therefore without the signal of the caller, and does not hide the reason. */
  async #cleanUp(io: Io, fn: (options: OpOptions) => Promise<void>): Promise<boolean> {
    const signal = AbortSignal.timeout(CLEANUP_TIMEOUT)
    // What stays would be reported as unreadable from now on, which is worth a second attempt.
    try { await fn({ signal }).catch(() => fn({ signal })); return true } catch (e) { this.#log?.warn('Cannot remove an incomplete entry of a vault', { reason: toBackendError(e).message }); return false }
  }
  async #collect(refs: AsyncIterable<PathRef>): Promise<PathRef[]> {
    const all: PathRef[] = []
    for await (const ref of refs) all.push(ref)
    return all
  }
  #delete(io: Io, refs: PathRef[], options?: OpOptions): Promise<void> { return io.features.delete!.run(refs, signalOf(options)) }
  /**
   * Removes the container of an entry that has nothing but its name. `left`: the entry has another name now, or was to get one.
   * What is still in the container may go later, when the server carries out a request whose answer got lost; so look again.
   */
  async tidy(io: Io, slot: Slot, left = false): Promise<void> {
    const { container } = slot
    if (!container || !io.features.delete) return
    let used = false
    const remove = async (refs: PathRef[], options: OpOptions) => {
      try { await this.#delete(io, refs, options) } catch (e) { if (toBackendError(e).retriable) this.#doubtful.set(container, Date.now()); throw e }
    }
    const done = await this.#cleanUp(io, async options => {
      used = (await this.#contents(io, container, options)).some(i => i.name !== LONG_NAME)
      if (used) return
      if (await this.#isEmptied(io, slot, options)) await remove(await this.#collect(this.tree(io, container, options)), options)
      if (slot.long?.beside) await remove([this.ref(slot.long.path)], options)
    })
    if (done && !(used && left)) this.#leftovers.delete(container); else this.#leftovers.add(container)
  }
  /** Ends an interrupted removal of `refs` where nothing or only a name is left, which would be reported as unreadable. */
  async tidyAll(io: Io, refs: PathRef[]): Promise<void> {
    for (const { path, type } of refs) if (type === 'directory' && CONTAINER.test(path)) await this.tidy(io, { path, container: path })
  }
  /** Removes what stands for an entry in its parent folder, but not the storage of a folder. */
  async discardEntry(io: Io, slot: Slot, options?: OpOptions): Promise<void> {
    await this.#delete(io, await this.#collect(this.#entryFiles(io, slot, this.ref(slot.path), options)), options)
  }
  /** Whether the file that tells the type of an entry is there. */
  async isComplete(io: Io, slot: Slot, options?: OpOptions): Promise<boolean> {
    try { return (await io.features.stat(this.ref(slot.path), signalOf(options))).type === 'file' } catch (e) { if (isNotFound(e)) return false; throw e }
  }

  // ---- single entries
  /** Where the entry at a clear-text path is stored if it has the given type. */
  async slot(io: Io, path: string, type: NodeType, options?: OpOptions): Promise<Slot> {
    return this.layout.slot(await this.folder(io, dirname(path), options), basename(path), type)
  }
  /** Current files in a container; empty when there is no such folder. */
  async #contents(io: Io, container: string, options?: ListOptions): Promise<RemoteItem[]> {
    const items: RemoteItem[] = []
    try {
      for await (const chunk of io.features.list(this.ref(container, 'directory'), { ...signalOf(options), ...(options?.versions && { versions: true }) })) items.push(...chunk)
    } catch (e) {
      if (isNotFound(e)) return []
      // Some servers say this when a file is in place of the folder, but others when they are busy. A folder that is there
      // must not pass for a missing one, or it would be created again with another id.
      if (!(e instanceof BackendError) || (e.code !== 'conflict' && e.code !== 'invalid-argument')) throw e
      const there = await io.features.stat(this.ref(container), signalOf(options)).catch(() => undefined)
      if (there?.type !== 'file') throw e
      return []
    }
    return items
  }
  /** Which of the files in a container tells its type. */
  #marker(parent: Folder, name: string, items: RemoteItem[]): { type: NodeType; slot: Slot } | undefined {
    const present = (['directory', 'symlink', 'file'] as const).map(type => ({ type, slot: this.layout.slot(parent, name, type) }))
      .filter(({ slot }) => slot.container !== undefined && items.some(i => i.name === basename(slot.path) && !i.attributes.previousVersion && !i.attributes.deleteMarker))
    if (this.layout.strict && present.length > 1) throw vaultFailure('An entry of the vault has no clear type.')
    return present[0]
  }
  /** Looks an entry up. `hint` is the most likely type and saves requests. */
  async find(io: Io, path: string, hint: PathRef['type'], options?: OpOptions): Promise<Entry | undefined> {
    const parent = await this.folder(io, dirname(path), options)
    const name = basename(path)
    const listed = new Set<string>()
    const first: NodeType = hint === 'volume' ? 'directory' : hint
    for (const type of [first, ...(['file', 'directory', 'symlink'] as const).filter(t => t !== first)]) {
      const slot = this.layout.slot(parent, name, type)
      if (slot.container) {
        if (listed.has(slot.container)) continue
        listed.add(slot.container)
        const items = await this.#contents(io, slot.container, options)
        const marker = this.#marker(parent, name, items)
        if (marker) return { ...marker, parent, name, item: items.find(i => i.name === basename(marker.slot.path))! }
      } else {
        const item = await io.features.stat(this.ref(slot.path), signalOf(options)).catch((e: unknown) => { if (isNotFound(e)) return undefined; throw e })
        if (item?.type === 'file') return { type, slot, parent, name, item }
      }
    }
    return undefined
  }
  async get(io: Io, path: string, hint: PathRef['type'], options?: OpOptions): Promise<Entry> {
    const entry = await this.find(io, path, hint, options)
    if (!entry) throw new BackendError('not-found', undefined, { path })
    return entry
  }
  /** Remote file with the contents of a clear-text file, following links. */
  async content(io: Io, file: PathRef, options?: OpOptions, links = 0): Promise<PathRef> {
    if (file.type === 'symlink') {
      const target = await this.#linkTarget(io, await this.folder(io, dirname(file.path), options), file.path, options)
      const entry = target === undefined || links >= MAX_LINKS ? undefined : await this.find(io, target, 'file', options)
      if (!entry || entry.type === 'directory') throw new BackendError('not-found', 'The link does not lead to a file in the vault', { path: file.path })
      return this.content(io, { path: target!, type: entry.type }, options, links + 1)
    }
    const slot = await this.slot(io, file.path, 'file', options)
    return {
      ...this.ref(slot.path),
      ...(file.versionId !== undefined && { versionId: file.versionId }),
      // Ids belong to the contents, which is the only remote file of an entry without container.
      ...(file.fileId !== undefined && !slot.container && { fileId: file.fileId }),
    }
  }

  // ---- clear-text items
  fileItem(path: string, item: { attributes: ItemAttributes; fileId?: string; versionId?: string }, slot: Slot): RemoteItem {
    const size = clearSize(this.layout.content, item.attributes.size)
    return {
      ...makeItem(path, 'file', { ...clearAttributes(item.attributes), ...(size !== undefined && { size }) }),
      ...(item.versionId !== undefined && { versionId: item.versionId }),
      ...(item.fileId !== undefined && !slot.container && { fileId: item.fileId }),
    }
  }
  /** `item` stands for the folder on the server: its container, or the file with its id. */
  folderItem(path: string, item: RemoteItem): RemoteItem {
    const attributes = clearAttributes(item.attributes)
    // Permissions of the file with the id say nothing about the folder.
    if (item.type === 'file') delete attributes.mode
    return makeItem(path, 'directory', attributes)
  }
  async linkItem(io: Io, path: string, link: string, item: RemoteItem, options?: OpOptions): Promise<RemoteItem> {
    const linkTarget = await this.readLink(io, link, options)
    return makeItem(path, 'symlink', clearAttributes(item.attributes), { linkTarget, ...await this.#targetType(io, path, linkTarget, options) })
  }
  async #targetType(io: Io, path: string, target: string, options?: OpOptions): Promise<Pick<RemoteItem, 'linkTargetType'>> {
    const resolved = normalizePath(target.startsWith('/') ? target : joinPath(dirname(path), target))
    if (!this.contains(resolved)) return {}
    if (resolved === this.directory.path) return { linkTargetType: 'directory' }
    try {
      const type = (await this.find(io, resolved, 'file', options))?.type
      if (type === 'file' || type === 'directory') return { linkTargetType: type }
      if (type === 'symlink') { await this.folder(io, resolved, options); return { linkTargetType: 'directory' } }
    } catch (e) { if (isCanceled(e)) throw e }
    return {}
  }
  async item(io: Io, path: string, entry: Entry, options?: OpOptions): Promise<RemoteItem> {
    const { type, slot } = entry
    if (type === 'file') return this.fileItem(path, entry.item, slot)
    if (type === 'symlink') return this.linkItem(io, path, slot.path, entry.item, options)
    if (!slot.container) return this.folderItem(path, entry.item)
    // Object stores may know the container only as the common prefix of its files.
    const container = await io.features.stat(this.ref(slot.container, 'directory'), signalOf(options)).catch((e: unknown) => { if (isNotFound(e)) return entry.item; throw e })
    return this.folderItem(path, container)
  }

  // ---- listing
  /** Entries that cannot be read are reported, or make the listing fail at its end: nobody may take them for missing. */
  async *list(io: Io, path: string, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    const release = this.hold()
    let unreadable = 0
    const report = (item: RemoteItem, reason: string) => {
      this.#log?.warn('An entry of a vault cannot be read', { path: item.path, reason })
      if (options.onUnreadable) options.onUnreadable({ path: item.path, reason })
      else unreadable++
    }
    try {
      yield* this.#list(io, path, options, report, true)
      if (unreadable) throw vaultFailure(`Entries of this folder that cannot be decrypted: ${unreadable}`, { path })
    } finally { release() }
  }
  async *#list(io: Io, path: string, options: ListOptions, report: Report, retry: boolean): AsyncGenerator<RemoteItem[]> {
    const folder = await this.folder(io, path, options)
    const decrypt = async (items: RemoteItem[]) => (await mapLimit(items, io.concurrent ? PARALLEL : 1, i => this.#decrypt(io, folder, path, i, options, report))).flat()
    const waiting: RemoteItem[] = []
    let empty = true
    let stale = false
    try {
      for await (const items of io.features.list(this.ref(folder.path, 'directory'), { ...signalOf(options), ...(options.versions && { versions: true }) })) {
        empty = false
        // A session for one operation at a time is busy until the listing ends.
        if (!io.concurrent) { waiting.push(...items); continue }
        const clear = await decrypt(items)
        if (clear.length) yield clear
      }
    } catch (e) {
      if (!isNotFound(e) || !empty) throw withClearPath(e, path)
      if (!retry) throw path === this.directory.path ? vaultFailure('The folder with the contents of the vault is missing.', { path }) : withClearPath(e, path)
      stale = true
    }
    if (stale) {
      // Another client may have replaced the folder by one with a new id.
      this.forgetFolders()
      yield* this.#list(io, path, options, report, false)
      return
    }
    for (let i = 0; i < waiting.length; i += 100) {
      const clear = await decrypt(waiting.slice(i, i + 100))
      if (clear.length) yield clear
    }
  }
  async #decrypt(io: Io, folder: Folder, path: string, item: RemoteItem, options: ListOptions, report: Report): Promise<RemoteItem[]> {
    const encoded = this.layout.parse(folder, item)
    if (!encoded) return []
    if (encoded.container !== undefined && this.#leftovers.has(encoded.container)) await this.tidy(io, { path: encoded.container, container: encoded.container })
    try {
      const encrypted = encoded.name ?? await this.#longName(io, encoded.long!, options)
      const { name, type } = this.layout.decode(folder, encrypted)
      const child = joinPath(path, name)
      if (!encoded.container) {
        const slot = this.#placed(this.layout.slot(folder, name, type ?? 'file'), item)
        if (type === 'directory') return [this.folderItem(child, item)]
        return [type === 'symlink' ? await this.linkItem(io, child, slot.path, item, options) : this.fileItem(child, item, slot)]
      }
      this.#placed(this.layout.slot(folder, name, 'directory'), item)
      if (this.#cached(child)?.link === false && !this.layout.strict && !encoded.long) return [this.folderItem(child, item)]
      const items = await this.#contents(io, encoded.container, options)
      const marker = this.#marker(folder, name, items)
      if (!marker && (this.filling.has(encoded.container) || items.some(i => i.attributes.previousVersion || i.attributes.deleteMarker))) return []
      if (!marker && this.#leftovers.has(encoded.container)) return []
      if (!marker) throw new BackendError('not-found', 'The entry is incomplete. It may still be uploaded by another client.')
      if (marker.type === 'directory') return [this.folderItem(child, item)]
      const files = items.filter(i => i.name === basename(marker.slot.path))
      if (marker.type === 'file') return files.map(f => this.fileItem(child, f, marker.slot))
      return [await this.linkItem(io, child, marker.slot.path, files[0]!, options)]
    } catch (e) {
      // One damaged entry must not hide the others.
      if (!(e instanceof BackendError) || (e.code !== 'vault-failure' && e.code !== 'not-found')) throw e
      // Entries can vanish while the folder is listed.
      if (e.code === 'not-found' && (!await this.#exists(io, item, options) || this.#leftovers.has(encoded.container ?? ''))) return []
      report(item, e.message)
      return []
    }
  }
  /** Every operation looks for an entry at the place that its name demands. Elsewhere it could be listed but not reached. */
  #placed(slot: Slot, item: RemoteItem): Slot {
    if (basename(entryPath(slot)) !== item.name) throw vaultFailure('The entry is not stored in the place that its name demands.')
    return slot
  }
  async #exists(io: Io, item: PathRef, options?: OpOptions): Promise<boolean> {
    try { await io.features.stat(item, signalOf(options)); return true } catch (e) { if (isNotFound(e)) return false; throw e }
  }
  async #longName(io: Io, long: { path: string; matches(name: string): boolean }, options?: OpOptions): Promise<string> {
    const known = this.#longNames.get(long.path)
    if (known !== undefined) return known
    const name = (await this.readSmall(io, long.path, options)).toString('utf8').trim()
    if (!long.matches(name)) throw vaultFailure('The name of an entry is damaged or has been tampered with.')
    if (this.#longNames.size >= MAX_LONG_NAMES) this.#longNames.clear()
    this.#longNames.set(long.path, name)
    return name
  }

  // ---- removal
  /** Remote files and folders below and including `path`, children first. `known` spares listing it. */
  async *tree(io: Io, path: string, options?: OpOptions, known?: RemoteItem[]): AsyncGenerator<PathRef> {
    if (!io.features.delete!.recursive) {
      // The full name goes last. Without it nobody could tell what is left of an entry.
      const items = known ?? await this.#raw(io, path, options)
      for (const i of [...items.filter(i => i.name !== LONG_NAME), ...items.filter(i => i.name === LONG_NAME)]) {
        if (i.type === 'directory') yield* this.tree(io, i.path, options)
        else yield this.ref(i.path)
      }
    }
    yield this.ref(path, 'directory')
  }
  async #raw(io: Io, path: string, options?: OpOptions): Promise<RemoteItem[]> {
    const items: RemoteItem[] = []
    for await (const chunk of io.features.list(this.ref(path, 'directory'), signalOf(options))) items.push(...chunk)
    return items
  }
  /** Everything stored for an entry, contents first, so that an interrupted removal can be repeated. */
  async *remains(io: Io, item: PathRef, options?: OpOptions): AsyncGenerator<PathRef> {
    if (item.versionId !== undefined) { yield await this.content(io, item, options); return }
    const parent = await this.folder(io, dirname(item.path), options)
    const name = basename(item.path)
    // A folder type is not taken for granted: removing a link must never remove the folder it leads to.
    const folder = isFolder(item) ? await this.#child(io, parent, name, options) : undefined
    if (folder) yield* this.#storage(io, folder, options, new Set([this.layout.root.path]))
    let type: NodeType
    try { type = folder ? 'directory' : await this.#removable(io, item, options) } catch (e) {
      const rest = this.layout.slot(parent, name, 'directory')
      if (!isNotFound(e) || !await this.#isEmptied(io, rest, options)) throw e
      // An interrupted removal has got as far as this. What is left would be reported as unreadable from now on.
      yield* this.#entryFiles(io, rest, this.ref(rest.path), options)
      return
    }
    const slot = this.layout.slot(parent, name, type)
    yield* this.#entryFiles(io, slot, type === 'file' && !slot.container ? await this.content(io, { ...item, type }, options) : this.ref(slot.path), options)
  }
  /** Whether the container of an entry is there, but holds nothing except its name. */
  async #isEmptied(io: Io, { container }: Slot, options?: OpOptions): Promise<boolean> {
    if (container === undefined) return false
    const items = await this.#contents(io, container, options)
    return items.every(i => i.name === LONG_NAME) && (items.length > 0 || this.#exists(io, this.ref(container, 'directory'), options))
  }
  /** Type of an entry that is no folder. Another client may have put a folder in its place, whose contents would be lost. */
  async #removable(io: Io, item: PathRef, options?: OpOptions): Promise<NodeType> {
    if (!isFolder(item) && !this.layout.slot(this.layout.root, basename(item.path), item.type as NodeType).container) return item.type as NodeType
    const { type } = await this.get(io, item.path, isFolder(item) ? 'symlink' : item.type, options)
    if (type === 'directory' || (type === 'file' && isFolder(item))) throw new BackendError('not-found', undefined, { path: item.path })
    return type
  }
  async *#entryFiles(io: Io, slot: Slot, content: PathRef, options?: OpOptions): AsyncGenerator<PathRef> {
    if (slot.container) yield* this.tree(io, slot.container, options)
    else yield content
    if (slot.long?.beside) yield this.ref(slot.long.path)
  }
  /**
   * Children of a folder and of all folders below it. `seen` guards against ids that form a cycle. Rejects before it
   * touches a folder with entries that cannot be read: nobody knows what they are, and contents of folders would be lost.
   */
  async *#storage(io: Io, folder: Folder, options: OpOptions | undefined, seen: Set<string>): AsyncGenerator<PathRef> {
    if (seen.has(folder.path)) return
    seen.add(folder.path)
    let items: RemoteItem[]
    try { items = await this.#raw(io, folder.path, options) } catch (e) { if (isNotFound(e)) return; throw e }
    let unreadable = 0
    const below = await mapLimit(items, io.concurrent ? PARALLEL : 1, async i => {
      try { return await this.#folderBehind(io, folder, i, options) } catch (e) {
        if (!(e instanceof BackendError) || e.code !== 'vault-failure') throw e
        unreadable++
        return undefined
      }
    })
    if (unreadable) throw vaultFailure(`The folder is not deleted because of entries that cannot be decrypted: ${unreadable}. Lock the vault to delete encrypted files.`)
    for (const f of below) if (f) yield* this.#storage(io, f, options, seen)
    yield* this.tree(io, folder.path, options, items)
  }
  /** Undefined unless the item stands for a folder. Throws `vault-failure` when it cannot be read. */
  async #folderBehind(io: Io, parent: Folder, item: RemoteItem, options?: OpOptions): Promise<Folder | undefined> {
    const encoded = this.layout.parse(parent, item)
    if (!encoded) return undefined
    // Nothing but a name, or even less, is no loss.
    const items = encoded.container === undefined ? undefined : await this.#contents(io, encoded.container, options)
    if (items?.every(i => i.name === LONG_NAME)) return undefined
    let name: string, type: NodeType | undefined
    try { ({ name, type } = this.layout.decode(parent, encoded.name ?? await this.#longName(io, encoded.long!, options))) } catch (e) {
      throw isNotFound(e) ? vaultFailure('The name of an entry is missing.') : e
    }
    this.#placed(this.layout.slot(parent, name, type ?? (items ? 'directory' : 'file')), item)
    if (items) {
      const marker = this.#marker(parent, name, items)
      if (!marker) throw vaultFailure('An entry of the vault has no clear type.')
      type = marker.type
    }
    return type === 'directory' ? this.#child(io, parent, name, options) : undefined
  }
}
