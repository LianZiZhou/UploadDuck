import type { DeleteFeature, EncryptionFeature, MetadataFeature, OpOptions, PathRef, Quota, RemoteItem, TimestampFeature, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpClient } from '../../core/net/http.ts'
import { mapLimit } from '../../core/util/async.ts'
import { basename, dirname, isRoot, normalizePath } from '../../core/util/paths.ts'
import { pages, parseDate, sendOnce } from './api.ts'
import type { ApiNode, DeletedNode, DeletedNodeSummary, NodeType } from './api.ts'
import { CLASSIFICATION, EXPIRES, fromMetadata, NOTES, timestampsOf, toMetadata } from './attributes.ts'
import type { KeyRing } from './keys.ts'
import { isMissing, notFound } from './nodes.ts'
import type { NodeInfo, NodeTree } from './nodes.ts'

const TRIPLE_CRYPT = 'triple-crypt'
/** Nodes per request when deleting. */
const BATCH = 100

interface Relocation extends OpOptions { overwrite?: boolean }

/** Everything that changes nodes, except their content. */
export class NodeManager {
  readonly #http: HttpClient
  readonly #tree: NodeTree
  readonly #keys: KeyRing
  readonly #userId: number

  constructor(http: HttpClient, tree: NodeTree, keys: KeyRing, userId: number) {
    this.#http = http
    this.#tree = tree
    this.#keys = keys
    this.#userId = userId
  }

  /** Creates a folder, or a data room at the top or when a volume is asked for. */
  async mkdir(directory: PathRef, { signal }: OpOptions = {}): Promise<RemoteItem> {
    const name = basename(directory.path)
    const node = await this.#tree.with({ path: dirname(directory.path), type: 'directory' }, signal, parent => {
      const top = parent.type === 'root'
      const room = top || (parent.type === 'room' && directory.type === 'volume')
      return this.#http.json<ApiNode>({
        method: 'POST', url: room ? '/nodes/rooms' : '/nodes/folders', retries: 0, ...(signal && { signal }),
        // A room needs an administrator unless it inherits the permissions of its parent.
        json: { name, ...(!top && { parentId: parent.id }), ...(room && (top ? { adminIds: [this.#userId] } : { inheritPermissions: true })) },
      })
    })
    return this.#tree.item(node, dirname(directory.path))
  }

  // ---- move and copy

  /** Data rooms stay where they are, and files keep their encryption. */
  #relocatable(source: PathRef, target: PathRef): boolean {
    const from = this.#tree.cached(source), to = this.#tree.cached({ path: dirname(target.path), type: 'directory' })
    return source.versionId === undefined && !isRoot(source) && dirname(source.path) !== '/' && dirname(target.path) !== '/' && source.type !== 'volume'
      && from?.type !== 'room' && !(from && to && from.encrypted !== to.encrypted)
  }

  movable(source: PathRef, target: PathRef): boolean {
    return source.versionId === undefined && !isRoot(source) && dirname(source.path) === dirname(target.path) || this.#relocatable(source, target)
  }
  copyable(source: PathRef, target: PathRef): boolean { return source.path !== target.path && this.#relocatable(source, target) }

  async move(source: PathRef, target: PathRef, options: Relocation = {}): Promise<RemoteItem> {
    const { signal, overwrite } = options
    const node = await this.#tree.node(source, signal)
    const parent = await this.#tree.resolve({ path: dirname(target.path), type: 'directory' }, signal)
    if (parent.id !== (node.parentId ?? 0)) return this.#relocate('move_to', source, node, parent, target, options)
    let replaced: ApiNode | undefined
    if (overwrite && node.type === 'file') {
      const existing = await this.#tree.node({ path: target.path, type: 'file' }, signal).catch(e => { if (isMissing(e)) return undefined; throw e })
      if (existing?.type === 'file' && existing.id !== node.id) replaced = existing
    }
    if (replaced && node.permissions?.change === false) throw new BackendError('access-denied', 'You are not allowed to rename this file', { path: source.path })
    let renamed: ApiNode
    try {
      // Renaming has no strategy for conflicts. The replaced file remains in the recycle bin.
      if (replaced) await this.#remove(replaced.id, signal)
      renamed = await this.#update(node, { name: basename(target.path) }, signal)
    } catch (e) {
      // Independent of `signal`, which may be the reason for getting here. Fails when the file has been renamed nevertheless.
      if (replaced) await this.#restore(replaced.id, 'fail', AbortSignal.timeout(10_000)).catch(r => this.#http.context.log.warn('Cannot restore the replaced file', { reason: toBackendError(r).message }))
      throw e
    }
    this.#tree.forget(source.path)
    this.#tree.forget(target.path)
    return this.#tree.item(renamed, dirname(target.path))
  }

  async copy(source: PathRef, target: PathRef, options: Relocation = {}): Promise<RemoteItem> {
    const { signal } = options
    return this.#relocate('copy_to', source, await this.#tree.node(source, signal), await this.#tree.resolve({ path: dirname(target.path), type: 'directory' }, signal), target, options)
  }

  async #relocate(action: 'move_to' | 'copy_to', source: PathRef, node: ApiNode, parent: NodeInfo, target: PathRef, { signal, overwrite }: Relocation): Promise<RemoteItem> {
    const name = basename(target.path)
    // A copy cannot be told from a file that was there before.
    const done = async () => { if (action === 'copy_to') return false; const now = await this.#tree.get(node.id, signal); return now.parentId === parent.id && now.name === name }
    await sendOnce(this.#http, {
      method: 'POST', url: `/nodes/${parent.id}/${action}`, ...(signal && { signal }),
      json: {
        items: [{ id: node.id, name, ...timestampsOf(node) }],
        resolutionStrategy: overwrite ? 'overwrite' : 'fail', ...(overwrite && { keepShareLinks: true }),
      },
    }, done)
    if (action === 'move_to') this.#tree.forget(source.path)
    this.#tree.forget(target.path)
    // The users of the target room may be others than those of the source.
    if (parent.encrypted) this.#keys.distributeInBackground((await this.#tree.roomOf(dirname(target.path), signal)).id, true)
    return this.#tree.stat({ path: target.path, type: target.type }, signal)
  }

  // ---- delete

  /** Deleted files and folders are kept in the recycle bin of their room; versions are removed for good. */
  readonly delete: DeleteFeature = {
    recursive: true,
    run: (items, options) => this.#delete(items, options),
    trash: (items, options) => this.#delete(items, options),
  }

  async #remove(id: number, signal?: AbortSignal): Promise<void> {
    const gone = () => this.#tree.get(id, signal).then(() => false, e => { if (isMissing(e)) return true; throw e })
    await sendOnce(this.#http, { method: 'DELETE', url: `/nodes/${id}`, ...(signal && { signal }) }, gone)
  }

  async #delete(items: PathRef[], { signal, onDeleted }: Parameters<DeleteFeature['run']>[1] = {}): Promise<void> {
    if (items.some(isRoot)) throw new BackendError('unsupported', 'The top folder cannot be deleted')
    const versions = items.filter(i => i.versionId !== undefined)
    for (let i = 0; i < versions.length; i += BATCH) {
      const batch = versions.slice(i, i + BATCH)
      await this.#http.send({ method: 'DELETE', url: '/nodes/deleted_nodes', json: { deletedNodeIds: batch.map(v => Number(v.versionId)) }, ...(signal && { signal }) })
      for (const version of batch) onDeleted?.(version)
    }
    const done = (item: PathRef) => { this.#tree.forget(item.path); onDeleted?.(item) }
    // Something else may have taken the place of an item. A folder must not be deleted instead of a file.
    const idOf = (item: PathRef, node: NodeInfo) => { if ((node.type === 'file') !== (item.type === 'file')) throw notFound(item.path); return node.id }
    const single = (item: PathRef) => this.#tree.with(item, signal, async node => this.#remove(idOf(item, node), signal))
    // One request can only delete nodes of the same folder.
    for (const siblings of Map.groupBy(items.filter(i => i.versionId === undefined), i => dirname(i.path)).values()) {
      for (let i = 0; i < siblings.length; i += BATCH) {
        const batch = siblings.slice(i, i + BATCH)
        if (batch.length === 1) { await single(batch[0]!); done(batch[0]!); continue }
        const nodeIds = await mapLimit(batch, 4, async item => item.fileId !== undefined ? Number(item.fileId) : idOf(item, await this.#tree.resolve(item, signal)))
        try {
          await this.#http.send({ method: 'DELETE', url: '/nodes', json: { nodeIds }, ...(signal && { signal }) })
          batch.forEach(done)
        } catch (e) {
          if (!isMissing(e)) throw e
          // An outdated id fails the whole request.
          for (const item of batch) { await single(item).catch(e => { if (!isMissing(e)) throw e }); done(item) }
        }
      }
    }
  }

  // ---- attributes

  #update(node: { id: number; type: NodeType }, changes: Record<string, unknown>, signal?: AbortSignal): Promise<ApiNode> {
    return this.#http.json<ApiNode>({ method: 'PUT', url: `/nodes/${node.type}s/${node.id}`, json: { ...timestampsOf(node as ApiNode), ...changes }, ...(signal && { signal }) })
  }

  readonly timestamps: TimestampFeature = {
    set: async (item, times, { signal } = {}) => {
      const node = await this.#tree.node(item, signal)
      await this.#update(node, timestampsOf(node, times), signal)
    },
  }

  readonly metadata: MetadataFeature = {
    suggestions: [CLASSIFICATION, EXPIRES, NOTES],
    get: async (item, { signal } = {}) => toMetadata(await this.#tree.node(item, signal)),
    set: async (item, metadata, { signal } = {}) => {
      const { classification, expiration, notes = '' } = fromMetadata(metadata, true)
      const node = await this.#tree.node(item, signal)
      if (expiration && node.type !== 'file') throw new BackendError('invalid-argument', 'Only files can expire.', { path: item.path })
      await this.#update(node, {
        notes, ...(classification && node.type !== 'room' && { classification }), ...(node.type === 'file' && { expiration: expiration ?? { enableExpiration: false } }),
      }, signal)
      if (classification && node.type === 'room' && classification !== node.classification) {
        await this.#http.send({ method: 'PUT', url: `/nodes/rooms/${node.id}/config`, json: { classification }, ...(signal && { signal }) })
      }
    },
  }

  /** Client-side encryption is a property of empty data rooms at the top. */
  readonly encryption: EncryptionFeature = {
    options: async item => item?.type === 'volume' ? [{ algorithm: 'none', label: 'None' }, { algorithm: TRIPLE_CRYPT, label: 'Triple-Crypt (client-side)' }] : [],
    get: async (item, { signal } = {}) => ({ algorithm: (await this.#tree.node(item, signal)).isEncrypted ? TRIPLE_CRYPT : 'none' }),
    set: async (item, setting, { signal } = {}) => {
      if (setting.algorithm !== 'none' && setting.algorithm !== TRIPLE_CRYPT) throw new BackendError('invalid-argument', `Unknown encryption ${setting.algorithm}`)
      const node = await this.#tree.node(item, signal)
      if (node.type !== 'room') throw new BackendError('unsupported', 'Only data rooms can be encrypted', { path: item.path })
      const isEncrypted = setting.algorithm === TRIPLE_CRYPT
      if (isEncrypted === (node.isEncrypted === true)) return
      await this.#http.send({ method: 'PUT', url: `/nodes/rooms/${node.id}/encrypt`, json: { isEncrypted }, ...(signal && { signal }) })
      this.#tree.forget(item.path)
    },
  }

  // ---- recycle bin

  readonly versioning: VersioningFeature = {
    deletable: true,
    versions: async (file, { signal } = {}) => {
      const deleted = await this.#tree.with({ path: dirname(file.path), type: 'directory' }, signal, parent => this.#versions(parent.id, basename(file.path), 'file', signal))
      return deleted.map(node => this.#tree.version(node))
    },
    revert: async (version, { signal } = {}) => {
      if (version.versionId === undefined) throw new BackendError('invalid-argument', 'This is the current version already', { path: version.path })
      await this.#restore(Number(version.versionId), 'overwrite', signal)
      this.#tree.forget(version.path)
    },
  }

  async #restore(id: number, resolutionStrategy: 'overwrite' | 'fail', signal?: AbortSignal): Promise<void> {
    const restored = () => this.#tree.stat({ path: '', type: 'file', versionId: String(id) }, signal).then(() => false, e => { if (isMissing(e)) return true; throw e })
    await sendOnce(this.#http, {
      method: 'POST', url: '/nodes/deleted_nodes/actions/restore', ...(signal && { signal }),
      json: { deletedNodeIds: [id], resolutionStrategy, ...(resolutionStrategy === 'overwrite' && { keepShareLinks: true }) },
    }, restored)
  }

  /** Newest first. */
  async #versions(parentId: number, name: string, type: 'folder' | 'file', signal?: AbortSignal): Promise<DeletedNode[]> {
    const out: DeletedNode[] = []
    if (parentId === 0) return out
    for await (const items of pages<DeletedNode>(this.#http, `/nodes/${parentId}/deleted_nodes/versions`, { type, name }, signal)) out.push(...items)
    return out.sort((a, b) => (parseDate(b.deletedAt) ?? 0) - (parseDate(a.deletedAt) ?? 0) || b.id - a.id)
  }

  /** Previous versions and deleted items of a folder. `current` holds the names that exist. */
  async *deleted(directory: PathRef, current: Set<string>, { signal }: OpOptions = {}): AsyncGenerator<RemoteItem[]> {
    if (isRoot(directory)) return
    const room = await this.#tree.roomOf(directory.path, signal)
    if (room.permissions?.readRecycleBin === false) return
    const folder = directory.path.toLowerCase()
    const filter = `parentPath:cn:${directory.path}/`
    try {
      for await (const items of pages<DeletedNodeSummary>(this.#http, `/nodes/${room.id}/deleted_nodes`, { filter }, signal)) {
        const own = items.filter(i => normalizePath(i.parentPath).toLowerCase() === folder)
        const versions = await mapLimit(own, 4, i => this.#versions(i.parentId, i.name, i.type, signal))
        const found = versions.flat().map(node => this.#tree.version(node, !current.has(node.name.toLowerCase())))
        if (found.length) yield found
      }
    } catch (e) {
      // Reading the recycle bin is a permission of its own, and the listing is complete without it.
      if (!(e instanceof BackendError) || e.code !== 'access-denied') throw e
    }
  }

  // ---- quota

  /** Quota of the closest data room with a limit, or that of the customer. */
  async quota({ path, signal }: OpOptions & { path?: PathRef } = {}): Promise<Quota> {
    try {
      for (let p = path?.path ?? '/'; p !== '/'; p = dirname(p)) {
        const info = await this.#tree.resolve({ path: p, type: 'directory' }, signal)
        if (info.type !== 'room') continue
        const { quota, size = 0 } = await this.#tree.get(info.id, signal)
        if (quota) return { used: size, available: Math.max(0, quota - size) }
      }
    } catch (e) { if (!isMissing(e)) throw e }
    const { spaceLimit, spaceUsed } = await this.#http.json<{ spaceLimit: number; spaceUsed: number }>({ url: '/user/account/customer', ...(signal && { signal }) })
    return { used: spaceUsed, ...(spaceLimit > 0 && { available: Math.max(0, spaceLimit - spaceUsed) }) }
  }
}