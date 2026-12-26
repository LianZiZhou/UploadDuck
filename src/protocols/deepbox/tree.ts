import type { ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { basename, dirname, isDescendant, joinPath, makeItem } from '../../core/util/paths.ts'
import { parseDate } from '../storegate/shared.ts'
import type { DeepBoxApi } from './api.ts'
import type { Box, BoxAccessPolicy, DeepBox, Node, NodeContent, Pagination } from './types.ts'

/** Base folders of a box: name in paths, name in API addresses, and the rights to see them and to add files. */
export const AREAS = {
  Inbox: { id: 'queue', list: 'canListQueue', add: 'canAddQueue' },
  Documents: { id: 'files', list: 'canListFilesRoot', add: 'canAddFilesRoot' },
  Trash: { id: 'trash', list: 'canAccessTrash', add: undefined },
} as const satisfies Record<string, { id: string; list: keyof BoxAccessPolicy; add: keyof BoxAccessPolicy | undefined }>
export type AreaName = keyof typeof AREAS

/** How long the names in a folder are taken for granted when files are added to it. */
const LISTING_LIFETIME = 60_000
const MAX_CACHED_NODES = 20_000

/** `/<DeepBox>/<Box>/<area>/<node>/...` */
export const depthOf = (path: string): number => path === '/' ? 0 : path.split('/').length - 1
export const areaOf = (path: string): string | undefined => path.split('/')[3]
/** Names may contain slashes, which are shown as a look-alike character. */
export const toSegment = (name: string): string => name.replaceAll('/', '\u2215') || 'Untitled'

/** A base folder, or a folder below it when `nodeId` is set. */
export interface Folder { box: Box; area: AreaName; nodeId?: string }

/** Finds the nodes that belong to paths. */
export class Tree {
  readonly #api: DeepBoxApi
  #deepBoxes = new Map<string, DeepBox>()
  readonly #boxes = new Map<string, Map<string, Box>>()
  /** Folder ids by path. */
  readonly #folders = new Map<string, string>()
  readonly #listings = new Map<string, { until: number; nodes: Map<string, Node[]> }>()
  /** Number of own changes by folder: a listing that was read meanwhile may be outdated. */
  readonly #changes = new Map<string, number>()
  readonly #rootIds = new Map<string, string>()

  constructor(api: DeepBoxApi) { this.#api = api }

  // ---- DeepBoxes, boxes and base folders

  async listDeepBoxes(signal?: AbortSignal): Promise<Map<string, DeepBox>> {
    const all = await this.#api.all<DeepBox, { deepBoxes: DeepBox[]; pagination: Pagination }>('deepBoxes', 'deepBoxes', { order: 'name' }, signal)
    return this.#deepBoxes = byUniqueName(all, d => d.deepBoxNodeId)
  }

  async listBoxes(deepBoxName: string, signal?: AbortSignal): Promise<Map<string, Box>> {
    const { deepBoxNodeId } = await this.deepBox(deepBoxName, signal)
    const all = await this.#api.all<Box, { boxes: Box[]; pagination: Pagination }>(`deepBoxes/${deepBoxNodeId}/boxes`, 'boxes', { order: 'name' }, signal)
    const boxes = byUniqueName(all, b => b.boxNodeId)
    this.#boxes.set(deepBoxName, boxes)
    return boxes
  }

  async deepBox(name: string, signal?: AbortSignal): Promise<DeepBox> {
    const found = this.#deepBoxes.get(name) ?? (await this.listDeepBoxes(signal)).get(name)
    if (!found) throw new BackendError('not-found', `There is no DeepBox named ${name}`)
    return found
  }

  async box(deepBoxName: string, name: string, signal?: AbortSignal): Promise<Box> {
    const found = this.#boxes.get(deepBoxName)?.get(name) ?? (await this.listBoxes(deepBoxName, signal)).get(name)
    if (!found) throw new BackendError('not-found', `There is no box named ${name}`)
    return found
  }

  /** The box of a path if it is known without asking the server. */
  knownBox(path: string): Box | undefined {
    const [, deepBox = '', box = ''] = path.split('/')
    return this.#boxes.get(deepBox)?.get(box)
  }

  /** The base folder that a path belongs to. */
  async area(path: string, signal?: AbortSignal): Promise<{ box: Box; area: AreaName }> {
    const [, deepBoxName = '', boxName = '', area = ''] = path.split('/')
    const box = await this.box(deepBoxName, boxName, signal)
    if (!Object.hasOwn(AREAS, area) || box.boxPolicy[AREAS[area as AreaName].list] === false) throw new BackendError('not-found', undefined, { path })
    return { box, area: area as AreaName }
  }

  // ---- nodes

  /** Children of a folder. A complete listing is remembered for the next lookups. */
  async *children(ref: PathRef, signal?: AbortSignal): AsyncGenerator<Node[]> {
    const folder = await this.folder(ref, signal)
    const nodes = new Map<string, Node[]>()
    const changes = this.#changes.get(ref.path)
    let count = 0
    for await (const page of this.#api.pages<Node, NodeContent>(addressOf(folder), 'nodes', { includeHidden: true, order: 'displayName' }, signal)) {
      count += page.length
      if (count <= MAX_CACHED_NODES) for (const node of page) append(nodes, node)
      for (const node of page) if (node.type === 'folder') this.#folders.set(joinPath(ref.path, toSegment(node.displayName)), node.nodeId)
      yield page
    }
    if (count <= MAX_CACHED_NODES && changes === this.#changes.get(ref.path)) this.#listings.set(ref.path, { until: Date.now() + LISTING_LIFETIME, nodes })
  }

  /**
   * A remembered id is only taken for granted when the caller names it, too. Otherwise the server is asked whether it still belongs
   * to the path: the folder may have another name by now or be in the trash, and accepts files nevertheless.
   */
  async folder(ref: PathRef, signal?: AbortSignal): Promise<Folder> {
    const area = await this.area(ref.path, signal)
    if (depthOf(ref.path) === 3) return area
    if (ref.fileId !== undefined) return { ...area, nodeId: ref.fileId }
    const known = this.#folders.get(ref.path)
    if (known !== undefined) {
      if (await this.#current(known, ref.path, signal)) return { ...area, nodeId: known }
      // The change may concern any folder above.
      this.forget(ref.path.split('/').slice(0, 5).join('/'))
    }
    const node = (await this.matches(ref.path, signal, true)).find(n => n.type === 'folder')
    if (!node) throw new BackendError('not-found', undefined, { path: ref.path })
    this.#folders.set(ref.path, node.nodeId)
    return { ...area, nodeId: node.nodeId }
  }

  /** Nodes with the name of `path` in its folder. `fresh` does not trust a remembered listing that lacks the name. */
  async matches(path: string, signal?: AbortSignal, fresh = false): Promise<Node[]> {
    const parent = dirname(path)
    const name = basename(path)
    const listing = this.#listings.get(parent)
    const remembered = listing && listing.until > Date.now() ? listing.nodes.get(name) : undefined
    if (remembered?.length || (listing && listing.until > Date.now() && !fresh)) return remembered ?? []
    const found: Node[] = []
    for await (const page of this.children({ path: parent, type: 'directory' }, signal)) found.push(...page.filter(n => toSegment(n.displayName) === name))
    return found
  }

  /**
   * The current state of the node that `ref` stands for. A path that fits several nodes is refused unless any of them will
   * do.
   */
  async node(ref: PathRef, signal?: AbortSignal, any = false): Promise<Node> {
    const { path, fileId } = ref
    await this.area(path, signal)
    if (depthOf(path) < 4) throw new BackendError('unsupported', 'Boxes and their base folders cannot be changed here', { path })
    // The second attempt reads the folder again after a remembered node turned out to be gone.
    for (let attempt = 0; attempt < 2; attempt++) {
      const nodes = fileId === undefined ? await this.matches(path, signal, true) : []
      if (nodes.length > 1 && !any) throw new BackendError('conflict', `There are ${nodes.length} items named ${basename(path)} in this folder`, { path })
      const id = fileId ?? nodes[0]?.nodeId
      const node = id === undefined ? undefined : await this.#current(id, path, signal)
      if (node) return node
      if (id === undefined) break
      this.forget(path)
      // Another node may have the name now.
      this.#listings.delete(dirname(path))
      if (fileId !== undefined) break
    }
    throw new BackendError('not-found', undefined, { path })
  }

  /** Undefined when the node was deleted, renamed or moved. */
  async #current(nodeId: string, path: string, signal?: AbortSignal): Promise<Node | undefined> {
    try {
      const info = await this.#api.json<{ node: Node; path: NodeContent['path'] }>({ resource: `nodes/${nodeId}/info`, ...(signal && { signal }) })
      return await this.#isAt(info, path, signal) ? info.node : undefined
    } catch (e) {
      const { code } = toBackendError(e)
      if (code === 'not-found') return undefined
      if (code !== 'access-denied') throw e
      // Reading the details is a right of its own; listings contain the same data.
      this.#listings.delete(dirname(path))
      return (await this.matches(path, signal)).find(n => n.nodeId === nodeId)
    }
  }

  /** Whether the server has a node at `path`. */
  async #isAt({ node, path: { segments } }: { node: Node; path: NodeContent['path'] }, path: string, signal?: AbortSignal): Promise<boolean> {
    const area = await this.area(path, signal)
    if (toSegment(node.displayName) !== basename(path) || (node.deleted && area.area !== 'Trash')) return false
    const roots = Object.values(area.box.roots)
    const root = segments.findLastIndex(s => roots.includes(s.nodeId))
    // Without the base folder in it the path tells nothing.
    if (root < 0) return true
    const above = segments.slice(root + 1).filter(s => s.nodeId !== node.nodeId).map(s => toSegment(s.displayName))
    return above.join('/') === path.split('/').slice(4, -1).join('/') && segments[root]!.nodeId === await this.#rootId(area, signal)
  }

  /** Node id of a folder, also for base folders. */
  async folderId(ref: PathRef, signal?: AbortSignal): Promise<string> {
    const folder = await this.folder(ref, signal)
    if (folder.nodeId !== undefined) return folder.nodeId
    const id = await this.#rootId(folder, signal)
    if (id === undefined) throw new BackendError('interoperability', 'DeepBox did not report the id of the folder', { path: ref.path })
    return id
  }

  async #rootId({ box, area }: Folder, signal?: AbortSignal): Promise<string | undefined> {
    const address = addressOf({ box, area })
    let id = this.#rootIds.get(address)
    if (id === undefined) {
      const { path } = await this.#api.json<NodeContent>({ resource: address, query: { offset: 0, limit: 1 }, ...(signal && { signal }) })
      // The names of the roots are not documented, but the path of the base folder leads through its own one only.
      const roots = Object.values(box.roots)
      id = path.segments.findLast(s => roots.includes(s.nodeId))?.nodeId
      if (id !== undefined) this.#rootIds.set(address, id)
    }
    return id
  }

  /** Call after a change: `path` is now `node`. */
  remember(path: string, node: Node): void {
    this.forget(path)
    if (node.type === 'folder') this.#folders.set(path, node.nodeId)
    this.#listings.get(dirname(path))?.nodes.set(basename(path), [node])
  }

  /** Call after something at `path` was moved or deleted. */
  forget(path: string): void {
    for (const cache of [this.#folders, this.#listings]) for (const key of cache.keys()) if (key === path || isDescendant(key, path)) cache.delete(key)
    const parent = dirname(path)
    this.#changes.set(parent, (this.#changes.get(parent) ?? 0) + 1)
    const nodes = this.#listings.get(parent)?.nodes
    // Others with the same name are still there.
    if ((nodes?.get(basename(path))?.length ?? 0) > 1) this.#listings.delete(parent)
    else nodes?.delete(basename(path))
  }
}

export function addressOf({ box, area, nodeId }: Folder): string {
  // Folders in the inbox have no address of their own.
  if (area === 'Inbox' && nodeId !== undefined) return `nodes/${nodeId}`
  return `deepBoxes/${box.deepBoxNodeId}/boxes/${box.boxNodeId}/${AREAS[area].id}${nodeId === undefined ? '' : `/${nodeId}`}`
}

function append(nodes: Map<string, Node[]>, node: Node): void {
  const name = toSegment(node.displayName)
  const same = nodes.get(name)
  if (same) same.push(node)
  else nodes.set(name, [node])
}

/** Names are not unique. Those that occur several times get a part of the id. */
function byUniqueName<T extends { name: string }>(entries: T[], id: (entry: T) => string): Map<string, T> {
  const counts = new Map<string, number>()
  for (const { name } of entries) counts.set(name, (counts.get(name) ?? 0) + 1)
  return new Map(entries.map(e => [toSegment(counts.get(e.name)! > 1 ? `${e.name} [${id(e).slice(0, 8)}]` : e.name), e]))
}

export function areaItem(path: string, { boxPolicy }: Box, area: AreaName): RemoteItem {
  const { add } = AREAS[area]
  return makeItem(path, 'directory', { readable: true, writable: add !== undefined && boxPolicy[add] !== false })
}

export function nodeItem(path: string, node: Node): RemoteItem {
  const { policy, size, hidden, ownerUser, displayName } = node
  const folder = node.type === 'folder'
  const readable = folder ? policy.canListChildren : policy.canDownload || policy.canDirectDownload
  const writable = folder ? policy.canAddChildren : policy.canRevision
  const modified = parseDate(node.modified.time)
  const created = parseDate(node.created.time)
  const attributes: ItemAttributes = {
    ...(!folder && size !== undefined && { size }), ...(!folder && { contentType: node.mimeType }),
    ...(modified !== undefined && { modified }), ...(created !== undefined && { created }),
    ...(readable !== undefined && { readable }), ...(writable !== undefined && { writable }),
    ...(hidden && { hidden }), ...(ownerUser?.displayName && { owner: ownerUser.displayName }),
    ...(areaOf(path) === 'Trash' && { trashed: true }), ...(displayName !== basename(path) && { displayName }),
  }
  return makeItem(path, folder ? 'directory' : 'file', attributes, { fileId: node.nodeId })
}
