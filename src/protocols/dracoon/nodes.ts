import type { AclEntry, ItemAttributes, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpClient } from '../../core/net/http.ts'
import { basename, dirname, joinPath, makeItem, normalizePath } from '../../core/util/paths.ts'
import { PAGE_SIZE, pages, parseDate } from './api.ts'
import type { ApiNode, DeletedNode, NodePermissions, NodeType } from './api.ts'

/** What is remembered about a node. */
export interface NodeInfo {
  id: number
  type: NodeType | 'root'
  path: string
  encrypted: boolean
  permissions?: NodePermissions
}

const ROOT_NODE: NodeInfo = { id: 0, type: 'root', path: '/', encrypted: false }
const CACHE_SIZE = 20_000
/** Characters that DRACOON does not allow in names; `:` and `|` would also break the filter syntax. */
const ILLEGAL = /[\\<>:"|?*/]/

const ROLES: [keyof NodePermissions, string][] = [
  ['manage', 'MANAGE'], ['read', 'READ'], ['create', 'CREATE'], ['change', 'CHANGE'], ['delete', 'DELETE'],
  ['manageDownloadShare', 'DOWNLOAD_SHARE'], ['manageUploadShare', 'UPLOAD_SHARE'],
  ['readRecycleBin', 'RECYCLE_BIN_READ'], ['restoreRecycleBin', 'RECYCLE_BIN_RESTORE'], ['deleteRecycleBin', 'RECYCLE_BIN_DELETE'],
]

/** Finds nodes by path. The API addresses nodes by id only, and a file gets a new id with every version. */
export class NodeTree {
  readonly #http: HttpClient
  readonly #user: () => { id: number; name: string }
  readonly #cache = new Map<string, NodeInfo>()
  readonly #pageSize: number
  /** Older servers can only search for a part of the name. */
  #nameFilter: 'eq' | 'cn' = 'eq'

  constructor(http: HttpClient, user: () => { id: number; name: string }) {
    this.#http = http
    this.#user = user
    this.#pageSize = Math.min(Math.max(1, http.context.options.getNumber('dracoon.listing.chunksize', PAGE_SIZE)), PAGE_SIZE)
  }

  // ---- cache

  /** Names are not case-sensitive. */
  #key(path: string): string { return path.toLowerCase() }

  cached(ref: PathRef): NodeInfo | undefined {
    if (ref.path === '/') return ROOT_NODE
    if (ref.versionId !== undefined) return undefined
    const info = this.#cache.get(this.#key(ref.path))
    return info && (ref.fileId === undefined || ref.fileId === String(info.id)) ? info : undefined
  }

  remember(path: string, node: ApiNode): NodeInfo {
    const info: NodeInfo = { id: node.id, type: node.type, path, encrypted: node.isEncrypted === true, ...(node.permissions && { permissions: node.permissions }) }
    const key = this.#key(path)
    // The oldest entries go first, so move the entry to the end.
    this.#cache.delete(key)
    this.#cache.set(key, info)
    if (this.#cache.size > CACHE_SIZE) this.#cache.delete(this.#cache.keys().next().value!)
    return info
  }

  /** Drops a node and everything below it. */
  forget(path: string): void {
    const key = this.#key(path)
    const known = this.#cache.get(key)
    this.#cache.delete(key)
    if (known?.type === 'file') return
    for (const other of this.#cache.keys()) if (other.startsWith(key + '/')) this.#cache.delete(other)
  }

  // ---- lookup

  /** Current node at `ref`. */
  async node(ref: PathRef, signal?: AbortSignal): Promise<ApiNode> {
    if (ref.fileId !== undefined) {
      try { return await this.get(ref.fileId, signal) } catch (e) {
        // The file was replaced: the id belongs to a previous version now.
        if (!isMissing(e)) throw e
        this.forget(ref.path)
      }
    }
    return this.#find(ref.path, signal)
  }

  async get(id: number | string, signal?: AbortSignal): Promise<ApiNode> {
    return this.#http.json<ApiNode>({ url: `/nodes/${encodeURIComponent(id)}`, ...(signal && { signal }) })
  }

  #deleted(id: string, signal?: AbortSignal): Promise<DeletedNode> {
    return this.#http.json<DeletedNode>({ url: `/nodes/deleted_nodes/${encodeURIComponent(id)}`, ...(signal && { signal }) })
  }

  async #find(path: string, signal?: AbortSignal): Promise<ApiNode> {
    const name = basename(path)
    if (ILLEGAL.test(name)) throw notFound(path)
    return this.with({ path: dirname(path), type: 'directory' }, signal, async parent => {
      if (parent.type === 'file') throw notFound(path)
      const search = async (): Promise<ApiNode | undefined> => {
        let similar: ApiNode | undefined
        for await (const items of pages<ApiNode>(this.#http, '/nodes', { parent_id: parent.id, filter: `name:${this.#nameFilter}:${name}` }, signal)) {
          const exact = items.find(n => n.name === name)
          if (exact) return exact
          similar ??= items.find(n => n.name.toLowerCase() === name.toLowerCase())
        }
        return similar
      }
      const node = await search().catch(e => {
        if (this.#nameFilter === 'cn' || !(e instanceof BackendError) || e.code !== 'invalid-argument') throw e
        this.#nameFilter = 'cn'
        return search()
      })
      if (!node) throw notFound(path)
      this.remember(path, node)
      return node
    })
  }

  /** Id and type of `ref`, from the cache when possible. */
  async resolve(ref: PathRef, signal?: AbortSignal): Promise<NodeInfo> {
    if (ref.versionId !== undefined) {
      const node = await this.#deleted(ref.versionId, signal)
      return { id: node.id, type: node.type, path: ref.path, encrypted: node.isEncrypted === true }
    }
    const known = this.cached(ref)
    if (known) return known
    const node = await this.node(ref, signal)
    return this.remember(joinPath(parentOf(node, ref.path), node.name), node)
  }

  /** Runs `work` with the node of `ref`, and once more when the remembered id turns out to be outdated. */
  async with<T>(ref: PathRef, signal: AbortSignal | undefined, work: (node: NodeInfo) => Promise<T>): Promise<T> {
    const known = this.cached(ref)
    if (!known) return work(await this.resolve(ref, signal))
    // Another client may have replaced the node since.
    try { return await work(known) } catch (e) {
      if (known.type === 'root' || !isMissing(e)) throw e
      this.forget(ref.path)
      const node = await this.resolve({ path: ref.path, type: ref.type }, signal)
      if (node.id === known.id) throw e
      return work(node)
    }
  }

  /** The data room that contains `path`, or is `path`. */
  async roomOf(path: string, signal?: AbortSignal): Promise<NodeInfo> {
    for (let p = path; p !== '/'; p = dirname(p)) {
      const info = await this.resolve({ path: p, type: 'directory' }, signal)
      if (info.type === 'room') return info
    }
    throw new BackendError('unsupported', 'Only data rooms are possible at the top', { path })
  }

  // ---- features

  async stat(ref: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    if (ref.path === '/') return makeItem('/', 'directory')
    if (ref.versionId !== undefined) return this.version(await this.#deleted(ref.versionId, signal))
    const node = await this.node(ref, signal)
    return this.item(node, parentOf(node, ref.path))
  }

  async *list(directory: PathRef, options: OpOptions = {}): AsyncGenerator<RemoteItem[]> {
    const { signal } = options
    const first = await this.with(directory, signal, async parent => {
      if (parent.type === 'file') throw notFound(directory.path)
      const iterator = pages<ApiNode>(this.#http, '/nodes', { parent_id: parent.id, sort: 'name:asc' }, signal, this.#pageSize)
      return { iterator, page: await iterator.next() }
    })
    for (let { page } = first; !page.done; page = await first.iterator.next()) yield page.value.map(node => this.item(node, directory.path))
  }

  async *search(directory: PathRef, query: string, options: OpOptions = {}): AsyncGenerator<RemoteItem[]> {
    const parent = await this.resolve(directory, options.signal)
    for await (const items of pages<ApiNode>(this.#http, '/nodes/search', { search_string: query, parent_id: parent.id, depth_level: -1 }, options.signal)) {
      yield items.map(node => this.item(node))
    }
  }

  // ---- conversion

  /** `parent` keeps the spelling of a path that the caller uses already. */
  item(node: ApiNode, parent = normalizePath(node.parentPath ?? '/')): RemoteItem {
    const path = joinPath(parent, node.name)
    this.remember(path, node)
    const { permissions: p } = node
    const container = node.type !== 'file'
    const custom: Record<string, string> = { 'dracoon.type': node.type }
    if (node.isEncrypted) custom['dracoon.encrypted'] = 'true'
    if (node.classification) custom['dracoon.classification'] = String(node.classification)
    if (node.expireAt) custom['dracoon.expires'] = node.expireAt
    if (node.referenceId !== undefined) custom['dracoon.reference'] = String(node.referenceId)
    const attributes: ItemAttributes = {
      ...dates(node), custom,
      ...(node.size !== undefined && { size: node.size }),
      ...(node.mediaType && { contentType: node.mediaType }),
      ...(node.createdBy && { owner: userName(node.createdBy) }),
      ...(node.branchVersion !== undefined && { revision: String(node.branchVersion) }),
      // The checksum of an encrypted file is that of the encrypted content.
      ...(!container && !node.isEncrypted && /^[0-9a-f]{32}$/i.test(node.hash ?? '') && { checksum: { algorithm: 'md5', hash: node.hash!.toLowerCase() } }),
      ...(p && { readable: p.read, writable: container ? p.create : p.change || p.delete, acl: { entries: this.#acl(p) } }),
    }
    return makeItem(path, node.type === 'room' && parent === '/' ? 'volume' : container ? 'directory' : 'file', attributes, { fileId: String(node.id) })
  }

  /** The permissions of the own account. They are granted per data room and cannot be edited here. */
  #acl(permissions: NodePermissions): AclEntry[] {
    const { id, name } = this.#user()
    return ROLES.filter(([key]) => permissions[key]).map(([, role]) => ({ kind: 'canonicalUser', identifier: String(id), displayName: name, role, editable: false }))
  }

  /** Entry of the recycle bin. */
  version(node: DeletedNode, trashed = false): RemoteItem {
    const deleted = parseDate(node.deletedAt)
    const id = String(node.id)
    return makeItem(joinPath(normalizePath(node.parentPath), node.name), node.type === 'file' ? 'file' : 'directory', {
      ...dates(node), previousVersion: true, ...(trashed && { trashed }),
      ...(node.size !== undefined && { size: node.size }),
      custom: { 'dracoon.type': node.type, ...(node.isEncrypted && { 'dracoon.encrypted': 'true' }), ...(deleted !== undefined && { 'dracoon.deleted': String(deleted) }) },
    }, { fileId: id, versionId: id })
  }
}

/** Folder of a node: that of `path` in the spelling of the caller, unless the node was moved. */
function parentOf(node: ApiNode, path: string): string {
  const parent = dirname(path)
  const actual = node.parentPath === undefined ? parent : normalizePath(node.parentPath)
  return actual.toLowerCase() === parent.toLowerCase() ? parent : actual
}

function dates(node: Pick<ApiNode, 'timestampCreation' | 'timestampModification' | 'createdAt' | 'updatedAt'>): Pick<ItemAttributes, 'modified' | 'created'> {
  const modified = parseDate(node.timestampModification ?? node.updatedAt)
  const created = parseDate(node.timestampCreation ?? node.createdAt)
  return { ...(modified !== undefined && { modified }), ...(created !== undefined && { created }) }
}

export function userName(user: { userName?: string; firstName?: string; lastName?: string; displayName?: string }): string {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.displayName || user.userName || ''
}

export function isMissing(e: unknown): boolean { return e instanceof BackendError && e.code === 'not-found' }
export function notFound(path: string): BackendError { return new BackendError('not-found', undefined, { path }) }