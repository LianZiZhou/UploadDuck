import type { Readable } from 'node:stream'
import type { CopyFeature, DeleteFeature, Host, MoveFeature, OpOptions, PathRef, ProtocolDescriptor, RemoteItem, SessionContext, SessionFeatures, ShareFeature, UrlEntry, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, isFolder, joinPath, makeItem, refOf, ROOT, volumeOf } from '../../core/util/paths.ts'
import { abortable, emptyStream } from '../../core/util/streams.ts'
import { parseDate, withPath } from '../storegate/shared.ts'
import { DeepBoxApi } from './api.ts'
import { fileForm } from './form.ts'
import { addressOf, areaItem, areaOf, AREAS, depthOf, nodeItem, toSegment, Tree } from './tree.ts'
import type { AreaName } from './tree.ts'
import type { Address, FolderAdded, Node, NodePolicy } from './types.ts'

/** Documented limit of the service. */
const MAX_FILE_SIZE = 2 * 1024 ** 3
const DOWNLOAD_URL_LIFETIME = 30 * 60_000
const PRODUCTION = 'api.deepbox.swiss'
const WEB = 'https://app.deepbox.swiss'

type TransferOptions = OpOptions & { overwrite?: boolean }

export class DeepBoxSession extends BaseSession {
  readonly #api: DeepBoxApi
  readonly #tree: Tree

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    this.#api = new DeepBoxApi(host, descriptor, context)
    this.#tree = new Tree(this.#api)
  }

  override get concurrent(): boolean { return true }

  protected async open(signal?: AbortSignal): Promise<void> {
    await this.#api.login(signal)
    await this.#tree.listDeepBoxes(signal)
  }

  protected async shutdown(): Promise<void> { this.#api.close() }

  // ---- reading

  async *#list(directory: PathRef, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
    const { path } = directory
    const [, deepBoxName = '', boxName = ''] = path.split('/')
    try {
      switch (depthOf(path)) {
        case 0:
          yield [...await this.#tree.listDeepBoxes(signal)].map(([name, d]) => makeItem(joinPath('/', name), 'volume', { writable: false }, { fileId: d.deepBoxNodeId }))
          return
        case 1:
          yield [...await this.#tree.listBoxes(deepBoxName, signal)].map(([name, b]) => makeItem(joinPath(path, name), 'directory', { writable: false }, { fileId: b.boxNodeId }))
          return
        case 2: {
          const box = await this.#tree.box(deepBoxName, boxName, signal)
          yield (Object.keys(AREAS) as AreaName[]).filter(a => box.boxPolicy[AREAS[a].list] !== false).map(a => areaItem(joinPath(path, a), box, a))
          return
        }
        default:
          for await (const nodes of this.#tree.children(directory, signal)) yield nodes.map(n => nodeItem(joinPath(path, toSegment(n.displayName)), n))
      }
    } catch (e) { throw withPath(e, path) }
  }

  async #stat(ref: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    throwIfAborted(signal)
    const { path } = ref
    const [, deepBoxName = '', boxName = ''] = path.split('/')
    try {
      switch (depthOf(path)) {
        case 0: return makeItem('/', 'directory', { writable: false })
        case 1: return makeItem(path, 'volume', { writable: false }, { fileId: (await this.#tree.deepBox(deepBoxName, signal)).deepBoxNodeId })
        case 2: return makeItem(path, 'directory', { writable: false }, { fileId: (await this.#tree.box(deepBoxName, boxName, signal)).boxNodeId })
        case 3: { const { box, area } = await this.#tree.area(path, signal); return areaItem(path, box, area) }
        default: return nodeItem(path, await this.#tree.node(ref, signal, true))
      }
    } catch (e) { throw withPath(e, path) }
  }

  /** Id for reading. The first one is as good as any other when several files have the same name. */
  async #fileId(ref: PathRef, signal?: AbortSignal): Promise<string> {
    if (depthOf(ref.path) < 4) throw new BackendError('not-found', undefined, { path: ref.path })
    if (ref.fileId !== undefined) return ref.fileId
    const file = (await this.#tree.matches(ref.path, signal, true)).find(n => n.type === 'file')
    if (!file) throw new BackendError('not-found', undefined, { path: ref.path })
    return file.nodeId
  }

  // ---- writing

  /**
   * The node that will be replaced by something new at `path`. Its state is checked, because writing to an id also works
   * after somebody has moved the file to the trash.
   */
  async #occupant(ref: PathRef, signal?: AbortSignal, fresh = false): Promise<Node | undefined> {
    try {
      if (ref.fileId !== undefined) return await this.#tree.node(ref, signal)
    } catch (e) { if (toBackendError(e).code !== 'not-found') throw e }
    const { path, type } = ref
    if (!(await this.#tree.matches(path, signal, fresh)).length) return undefined
    return this.#tree.node({ path, type }, signal).catch((e: unknown) => { if (toBackendError(e).code === 'not-found') return undefined; throw e })
  }

  async #write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { signal, size, contentType, modified, created } = options
    const { path } = file
    try {
      requireNode(path)
      if (areaOf(path) === 'Trash') throw new BackendError('unsupported', 'Files cannot be uploaded into the trash')
      if (size !== undefined && size > MAX_FILE_SIZE) throw new BackendError('invalid-argument', 'DeepBox does not accept files that are larger than 2 GB')
      // First, because this notices when the folder is another one now.
      const folder = await this.#tree.folder(parentOf(path), signal)
      const existing = await this.#occupant(file, signal, options.exists)
      if (existing?.type === 'folder') throw new BackendError('conflict', 'There is a folder with this name')
      demand(existing?.policy, 'canRevision', 'You are not allowed to replace the content of this file')
      const form = (field: string) => fileForm(field, basename(path), abortable(source, signal), { ...(size !== undefined && { size }), ...(contentType !== undefined && { contentType }) })
      const request = { ...(signal && { signal }) }
      const stored = existing
        ? await this.#api.json<Node>({ ...request, ...form('file'), method: 'PUT', resource: `nodes/${existing.nodeId}/revisions` })
        : (await this.#api.json<Node[]>({ ...request, ...form('files'), method: 'POST', resource: addressOf(folder) }))[0]
      if (!stored) throw new BackendError('interoperability', 'DeepBox did not report the uploaded file')
      if (size !== undefined && stored.size !== undefined && stored.size !== size) throw new BackendError('interoperability', `DeepBox stored ${stored.size} of ${size} bytes`)
      // Upload forms cannot represent every name.
      const rename = toSegment(stored.displayName) !== basename(path)
      const dated = stored.policy.canWriteSystemMetadata === true
      const changes = {
        ...(rename && { name: basename(path) }),
        ...(dated && modified !== undefined && { modifiedTime: iso(modified) }), ...(dated && created !== undefined && { createdTime: iso(created) }),
      }
      if (Object.keys(changes).length) await this.#update(stored, changes, signal)
      const node: Node = {
        ...stored, ...(rename && { displayName: basename(path) }),
        ...(changes.modifiedTime && { modified: { time: changes.modifiedTime } }), ...(changes.createdTime && { created: { time: changes.createdTime } }),
      }
      this.#tree.remember(path, node)
      const item = nodeItem(path, node)
      return { ref: refOf(item), attributes: item.attributes }
    } catch (e) {
      source.destroy()
      throw signal?.aborted ? new BackendError('canceled') : withPath(e, path)
    }
  }

  async #update(node: Node, changes: { name?: string; modifiedTime?: string; createdTime?: string }, signal?: AbortSignal): Promise<void> {
    await this.#api.send({ method: 'PUT', resource: `nodes/${node.nodeId}`, json: changes, ...(signal && { signal }) })
  }

  async #mkdir({ path }: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    try {
      requireNode(path)
      if (areaOf(path) !== 'Documents') throw new BackendError('unsupported', 'Folders can only be created in Documents')
      if ((await this.#tree.matches(path, signal, true)).length) throw new BackendError('conflict', 'There is an item with this name already')
      const address = addressOf(await this.#tree.folder(parentOf(path), signal))
      const [added] = await this.#api.json<FolderAdded[]>({ method: 'POST', resource: `${address}/path`, json: [{ name: basename(path) }], ...(signal && { signal }) })
      if (!added) throw new BackendError('interoperability', 'DeepBox did not report the new folder')
      this.#tree.remember(path, added.node)
      return nodeItem(path, added.node)
    } catch (e) { throw withPath(e, path) }
  }

  /**
   * Runs `change` after moving an existing target into the trash. It comes back when the change fails, so that nothing is
   * lost either way.
   */
  async #replacing<T>({ path: target, type }: PathRef, source: Node, { overwrite, signal }: TransferOptions, change: () => Promise<T>): Promise<T> {
    const existing = await this.#occupant({ path: target, type }, signal, true)
    if (!existing || existing.nodeId === source.nodeId) return change()
    if (!overwrite) throw new BackendError('conflict', undefined, { path: target })
    demand(existing.policy, 'canDelete', 'You are not allowed to replace the existing item')
    try {
      await this.#api.send({ method: 'DELETE', resource: `nodes/${existing.nodeId}`, query: { purge: false }, ...(signal && { signal }) })
      this.#tree.forget(target)
      return await change()
    } catch (e) {
      // Also when the answer to the deletion got lost. Independent of `signal`, which may be the reason for getting here.
      await this.#api.send({ method: 'POST', resource: `nodes/${existing.nodeId}/revert`, signal: AbortSignal.timeout(10_000) }).catch((r: unknown) => this.context.log.warn('Cannot restore the replaced item', { error: r }))
      throw e
    }
  }

  async #move(source: PathRef, target: PathRef, options: TransferOptions = {}): Promise<RemoteItem> {
    const { signal } = options
    try {
      requireNode(source.path)
      requireNode(target.path)
      const node = await this.#tree.node(source, signal)
      const name = basename(target.path)
      const rename = name !== toSegment(node.displayName)
      const relocate = dirname(source.path) !== dirname(target.path)
      if (rename) demand(node.policy, 'canRename', 'You are not allowed to rename this item')
      if (relocate && areaOf(target.path) === 'Trash') demand(node.policy, 'canDelete', 'You are not allowed to delete this item')
      else if (relocate && areaOf(source.path) === 'Trash') demand(node.policy, 'canRevert', 'You are not allowed to restore this item')
      else if (relocate) demand(node.policy, sameBox(source.path, target.path) ? 'canMoveWithinBox' : 'canMoveOutOfBox', 'You are not allowed to move this item')
      await this.#replacing(target, node, options, async () => {
        if (relocate) {
          const targetParentNodeId = await this.#tree.folderId(parentOf(target.path), signal)
          await this.#api.send({ method: 'POST', resource: `nodes/${node.nodeId}/move`, json: { targetParentNodeId }, ...(signal && { signal }) })
        }
        this.#tree.forget(source.path)
        if (rename) await this.#update(node, { name }, signal)
      })
      this.#tree.remember(target.path, { ...node, ...(rename && { displayName: name }) })
      return await this.#stat({ path: target.path, type: source.type, fileId: node.nodeId }, signal)
    } catch (e) { throw withPath(e, source.path) }
  }

  async #copy(source: PathRef, target: PathRef, options: TransferOptions = {}): Promise<RemoteItem> {
    const { signal } = options
    try {
      requireNode(source.path)
      requireNode(target.path)
      const node = await this.#tree.node(source, signal)
      if (node.type !== 'file') throw new BackendError('unsupported', 'DeepBox can only copy files')
      if (dirname(source.path) === dirname(target.path) && basename(target.path) === toSegment(node.displayName)) throw new BackendError('conflict', 'A file cannot be copied to itself')
      const copy = await this.#replacing(target, node, options, async () => {
        const targetParentNodeId = await this.#tree.folderId(parentOf(target.path), signal)
        const created = await this.#api.json<Node>({ method: 'POST', resource: `nodes/${node.nodeId}/copy`, json: { targetParentNodeId }, ...(signal && { signal }) })
        if (toSegment(created.displayName) !== basename(target.path)) await this.#update(created, { name: basename(target.path) }, signal)
        return { ...created, displayName: basename(target.path) }
      })
      this.#tree.remember(target.path, copy)
      return nodeItem(target.path, copy)
    } catch (e) { throw withPath(e, source.path) }
  }

  /** Items in the trash can only be deleted for good. */
  #remover(permanently: boolean): DeleteFeature['run'] {
    return async (items, options) => {
      const signal = options?.signal
      for (const item of items) {
        try {
          requireNode(item.path)
          const purge = permanently || areaOf(item.path) === 'Trash'
          const node = await this.#tree.node(item, signal)
          demand(node.policy, purge ? 'canPurge' : 'canDelete', purge ? 'You are not allowed to delete this item permanently' : 'You are not allowed to delete this item')
          await this.#api.send({ method: 'DELETE', resource: `nodes/${node.nodeId}`, query: { purge }, ...(signal && { signal }) })
          this.#tree.forget(item.path)
        } catch (e) { throw withPath(e, item.path) }
        options?.onDeleted?.(item)
      }
    }
  }

  // ---- links

  readonly #share: ShareFeature = {
    password: false,
    maxDays: { download: 0 },
    download: {
      supported: item => item.type === 'file' && depthOf(item.path) > 3,
      create: async (item, options) => {
        try {
          const url = await this.#api.downloadUrl(await this.#fileId(item, options?.signal), options?.signal)
          return { kind: 'signed', url, label: 'Pre-Signed URL (expires in 30 minutes)', expires: Date.now() + DOWNLOAD_URL_LIFETIME }
        } catch (e) { throw withPath(e, item.path) }
      },
    },
    upload: {
      supported: item => isFolder(item) && (areaOf(item.path) === 'Documents' ? depthOf(item.path) > 3 : areaOf(item.path) === 'Inbox'),
      create: async (item, options) => {
        const { signal, expires } = options ?? {}
        try {
          const address = await this.#api.json<Address>({
            method: 'POST', resource: `nodes/${await this.#tree.folderId(item, signal)}/addresses`, ...(signal && { signal }),
            json: { emailAvailable: false, frontendAvailable: true, apiAvailable: false, ...(expires !== undefined && { validUntil: iso(expires) }) },
          })
          if (!address.addressFrontendUrl) throw new BackendError('interoperability', 'DeepBox did not return an upload link')
          const until = parseDate(address.validUntil)
          return { kind: 'share', url: address.addressFrontendUrl, label: 'Upload Link', ...(until !== undefined && { expires: until }) }
        } catch (e) { throw withPath(e, item.path) }
      },
    },
  }

  #urls({ path, type, fileId }: RemoteItem): UrlEntry[] {
    if (this.host.hostname !== PRODUCTION) return []
    const depth = depthOf(path)
    const entry = (address: string): UrlEntry[] => [{ kind: 'web', url: `${WEB}/${address}`, label: 'DeepBox Web' }]
    if (depth > 3 && type === 'file') return fileId ? entry(`node/${fileId}/preview`) : []
    const box = this.#tree.knownBox(path)
    const area = { Inbox: 'inbox', Documents: 'files', Trash: 'trash' }[areaOf(path) ?? '']
    if (!box || (depth > 3 && (!fileId || area === 'inbox'))) return []
    return entry(['types', box.deepBoxNodeId, 'boxes', box.boxNodeId, ...(area ? [area] : []), ...(depth > 3 ? [fileId!] : [])].join('/'))
  }

  // ---- features

  readonly #moveFeature: MoveFeature = {
    recursive: true,
    supported: (source, target) => depthOf(source.path) > 3 && depthOf(target.path) > 3
      // Folders cannot leave their DeepBox.
      && (!isFolder(source) || volumeOf(source.path) === volumeOf(target.path)),
    run: (source, target, options) => this.#move(source, target, options),
  }
  readonly #copyFeature: CopyFeature = {
    recursive: false,
    supported: (source, target) => source.type === 'file' && depthOf(source.path) > 3 && depthOf(target.path) > 3,
    run: (source, target, options) => this.#copy(source, target, options),
  }
  readonly #deleteFeature: DeleteFeature = { recursive: true, run: this.#remover(true), trash: this.#remover(false) }

  get features(): SessionFeatures {
    return {
      home: async () => ROOT,
      list: (directory, options) => this.#list(directory, options?.signal),
      stat: (ref, options) => this.#stat(ref, options?.signal),
      read: async (file, { offset = 0, length, signal } = {}) => {
        if (length === 0) return emptyStream()
        try { return await this.#api.download(await this.#fileId(file, signal), offset, length, signal) } catch (e) { throw withPath(e, file.path) }
      },
      write: (file, source, options) => this.#write(file, source, options),
      mkdir: (directory, options) => this.#mkdir(directory, options?.signal),
      move: this.#moveFeature,
      copy: this.#copyFeature,
      delete: this.#deleteFeature,
      timestamps: {
        set: async (item, { modified, created }, options) => {
          try {
            requireNode(item.path)
            const node = await this.#tree.node(item, options?.signal)
            demand(node.policy, 'canWriteSystemMetadata', 'You are not allowed to change the dates of this item')
            await this.#update(node, { ...(modified !== undefined && { modifiedTime: iso(modified) }), ...(created !== undefined && { createdTime: iso(created) }) }, options?.signal)
          } catch (e) { throw withPath(e, item.path) }
        },
      },
      share: this.#share,
      urls: async file => this.#urls(file),
    }
  }
}

const iso = (time: number): string => new Date(time).toISOString()
const parentOf = (path: string): PathRef => ({ path: dirname(path), type: 'directory' })
const sameBox = (a: string, b: string): boolean => a.split('/').slice(0, 3).join('/') === b.split('/').slice(0, 3).join('/')

/** Everything above the content of a base folder is managed in the administration of DeepBox. */
function requireNode(path: string): void {
  if (depthOf(path) < 4) throw new BackendError('unsupported', 'DeepBoxes, boxes and their base folders cannot be changed here', { path })
}

/** Refuses early, and with a better explanation than the server, what the policy of the node does not allow. */
function demand(policy: NodePolicy | undefined, right: keyof NodePolicy, message: string): void {
  if (policy?.[right] === false) throw new BackendError('access-denied', message)
}
