import type { Logger } from '../contracts/context.ts'
import type { ItemAttributes, PathRef, RemoteItem } from '../contracts/item.ts'
import type { ListOptions, OpOptions, SessionFeatures } from '../contracts/session.ts'
import { BackendError, isCanceled, toBackendError } from '../errors.ts'
import { mapLimit } from '../util/async.ts'
import { basename, dirname, isDescendant, isFolder, joinPath, makeItem, normalizePath } from '../util/paths.ts'
import { bufferStream, readAll } from '../util/streams.ts'
import { clearSize, openAll, sealAll } from './content.ts'
import type { NodeType } from './content.ts'
import { nameBytes } from './layout.ts'
import type { Folder, Layout, Slot } from './layout.ts'
import { vaultFailure } from './primitives.ts'

/** The undecorated session that an operation runs on. */
export interface Io { readonly features: SessionFeatures; readonly concurrent: boolean }
/** An existing entry of a vault. */
export interface Entry { type: NodeType; slot: Slot; parent: Folder; name: string; /** Item at `slot.path`. */ item: RemoteItem }

/** Other clients can replace folders, so ids are read again after this time. Milliseconds. */
const FOLDER_TTL = 60_000
const MAX_LINKS = 16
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
  readonly #folders = new Map<string, { folder: Folder; expires: number; link: boolean }>()
  /** Full names of shortened ones by path of the mapping file. They never change, since the short name is a hash. */
  readonly #longNames = new Map<string, string>()
  /** Remote folders known to exist. */
  readonly #existing = new Set<string>()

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

  // ---- small files
  readSmall(io: Io, path: string, options?: OpOptions): Promise<Buffer> { return readSmall(io, this.ref(path), options) }
  async writeSmall(io: Io, path: string, data: Buffer, options?: OpOptions): Promise<void> {
    await io.features.write!(this.ref(path), bufferStream(data), { size: data.length, ...signalOf(options) })
  }

  // ---- folders
  #remember(path: string, folder: Folder, link = false): Folder {
    this.#folders.set(path, { folder, expires: Date.now() + FOLDER_TTL, link })
    return folder
  }
  #cached(path: string) {
    const known = this.#folders.get(path)
    return known && known.expires > Date.now() ? known : undefined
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
    if (folder) return this.#remember(path, folder)
    const target = await this.#linkTarget(io, parent, path, options)
    if (target === undefined || links >= MAX_LINKS) throw new BackendError('not-found', undefined, { path })
    return this.#remember(path, await this.folder(io, target, options, links + 1), true)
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

  /** Creates a remote folder unless it exists. */
  async ensure(io: Io, path: string, options?: OpOptions): Promise<void> {
    if (this.#existing.has(path)) return
    try {
      await io.features.mkdir!(this.ref(path, 'directory'), signalOf(options))
    } catch (e) {
      if (isCanceled(e)) throw e
      // Servers report an existing folder in many ways.
      const found = await io.features.stat(this.ref(path, 'directory'), signalOf(options)).catch(() => undefined)
      if (found?.type !== 'directory') throw e
    }
    // Containers can be deleted by any client; only the few folders above the contents are worth remembering.
    if (dirname(dirname(path)) === this.directory.path || dirname(path) === this.directory.path) this.#existing.add(path)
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
  /** Creates what has to exist before a file can be stored at `slot`. */
  async prepare(io: Io, slot: Slot, options?: OpOptions): Promise<void> {
    if (slot.container) await this.ensure(io, slot.container, options)
    if (!slot.long) return
    if (!slot.container) { await this.ensure(io, dirname(dirname(slot.long.path)), options); await this.ensure(io, dirname(slot.long.path), options) }
    await this.writeSmall(io, slot.long.path, Buffer.from(slot.long.name), options)
  }
  /** Registers a folder below `parent`. This makes it visible, so its storage has to exist already. */
  async link(io: Io, parent: Folder, path: string, folder: Folder, options?: OpOptions): Promise<void> {
    const slot = this.layout.slot(parent, basename(path), 'directory')
    await this.prepare(io, slot, options)
    await this.writeSmall(io, slot.path, this.layout.sealFolder(folder), options)
    this.#remember(path, folder)
  }
  async writeLink(io: Io, parent: Folder, name: string, target: string, options?: OpOptions): Promise<void> {
    const slot = this.layout.slot(parent, name, 'symlink')
    await this.prepare(io, slot, options)
    await this.writeSmall(io, slot.path, sealAll(this.layout.content, 'symlink', nameBytes(target)), options)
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
      // Some servers do not say `not-found` when a file is in place of the folder.
      if (e instanceof BackendError && ['not-found', 'conflict', 'invalid-argument'].includes(e.code)) return []
      throw e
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
  async *list(io: Io, path: string, options: ListOptions = {}, retry = true): AsyncGenerator<RemoteItem[]> {
    const folder = await this.folder(io, path, options)
    const decrypt = async (items: RemoteItem[]) => (await mapLimit(items, io.concurrent ? PARALLEL : 1, i => this.#decrypt(io, folder, path, i, options))).flat()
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
      yield* this.list(io, path, options, false)
      return
    }
    for (let i = 0; i < waiting.length; i += 100) {
      const clear = await decrypt(waiting.slice(i, i + 100))
      if (clear.length) yield clear
    }
  }
  async #decrypt(io: Io, folder: Folder, path: string, item: RemoteItem, options: ListOptions): Promise<RemoteItem[]> {
    const encoded = this.layout.parse(folder, item)
    if (!encoded) return []
    try {
      const encrypted = encoded.name ?? await this.#longName(io, encoded.long!, options)
      const { name, type } = this.layout.decode(folder, encrypted)
      const child = joinPath(path, name)
      if (!encoded.container) {
        const slot = this.layout.slot(folder, name, type ?? 'file')
        if (type === 'directory') return [this.folderItem(child, item)]
        return [type === 'symlink' ? await this.linkItem(io, child, slot.path, item, options) : this.fileItem(child, item, slot)]
      }
      if (this.#cached(child)?.link === false && !this.layout.strict && !encoded.long) return [this.folderItem(child, item)]
      const items = await this.#contents(io, encoded.container, options)
      const marker = this.#marker(folder, name, items)
      if (!marker) {
        this.#log?.warn('Ignoring an incomplete entry in a vault', { path: item.path })
        return []
      }
      if (marker.type === 'directory') return [this.folderItem(child, item)]
      const files = items.filter(i => i.name === basename(marker.slot.path))
      if (marker.type === 'file') return files.map(f => this.fileItem(child, f, marker.slot))
      return [await this.linkItem(io, child, marker.slot.path, files[0]!, options)]
    } catch (e) {
      // One damaged entry must not hide the others; entries can also vanish while the folder is listed.
      if (!(e instanceof BackendError) || (e.code !== 'vault-failure' && e.code !== 'not-found')) throw e
      this.#log?.warn('Ignoring an unreadable entry in a vault', { path: item.path, reason: e.message })
      return []
    }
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
      for (const i of known ?? await this.#raw(io, path, options)) {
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
    const type = folder ? 'directory' : isFolder(item) ? (await this.get(io, item.path, 'symlink', options)).type : item.type as NodeType
    const slot = this.layout.slot(parent, name, type)
    if (slot.container) yield* this.tree(io, slot.container, options)
    else yield type === 'file' ? await this.content(io, { ...item, type }, options) : this.ref(slot.path)
  }
  /** Children of a folder and of all folders below it. `seen` guards against ids that form a cycle. */
  async *#storage(io: Io, folder: Folder, options: OpOptions | undefined, seen: Set<string>): AsyncGenerator<PathRef> {
    if (seen.has(folder.path)) return
    seen.add(folder.path)
    let items: RemoteItem[]
    try { items = await this.#raw(io, folder.path, options) } catch (e) { if (isNotFound(e)) return; throw e }
    const below = await mapLimit(items, io.concurrent ? PARALLEL : 1, i => this.#folderBehind(io, folder, i, options))
    for (const f of below) if (f) yield* this.#storage(io, f, options, seen)
    yield* this.tree(io, folder.path, options, items)
  }
  async #folderBehind(io: Io, parent: Folder, item: RemoteItem, options?: OpOptions): Promise<Folder | undefined> {
    const encoded = this.layout.parse(parent, item)
    if (!encoded) return undefined
    try {
      const { name, type = 'directory' } = this.layout.decode(parent, encoded.name ?? await this.#longName(io, encoded.long!, options))
      const isFile = !encoded.container && this.layout.slot(parent, name, 'directory').container !== undefined
      return type === 'directory' && !isFile ? await this.#child(io, parent, name, options) : undefined
    } catch (e) {
      if (e instanceof BackendError && (e.code === 'vault-failure' || e.code === 'not-found')) return undefined
      throw e
    }
  }
}
