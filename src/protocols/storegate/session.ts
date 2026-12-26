import type { Readable } from 'node:stream'
import type { DeleteFeature, Host, LockFeature, MoveFeature, OpOptions, PathRef, ProtocolDescriptor, ReadOptions, RemoteItem, SessionContext, SessionFeatures, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { BaseSession } from '../../core/session/base.ts'
import { basename, dirname, isRoot, joinPath, makeItem, refOf, ROOT } from '../../core/util/paths.ts'
import { emptyStream } from '../../core/util/streams.ts'
import { StoregateApi } from './api.ts'
import { RootFolders, toItem, toVersion } from './items.ts'
import { rangeOf, withPath } from './shared.ts'
import { shareFeature } from './shares.ts'
import { CONFLICT, FLAG, LOCKED } from './types.ts'
import type { AccountStorage, Configuration, FileLock, FilePage, FileVersion, RootFolder, StoregateFile } from './types.ts'
import { multipartFeature, upload } from './uploads.ts'
import type { UploadTarget } from './uploads.ts'

export class StoregateSession extends BaseSession {
  readonly #api: StoregateApi
  readonly #uploads: UploadTarget
  #roots = new RootFolders([])
  #configuration: Configuration = {}

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    const api = this.#api = new StoregateApi(host, descriptor, context)
    this.#uploads = {
      api,
      parentId: (file, signal) => this.#folderId(file, signal),
      lockId: async (file, signal) => {
        const id = encodeURIComponent(await this.#id(file, signal))
        return (await api.json<FileLock | undefined>({ resource: `filelocks/${id}`, ...(signal && { signal }) }))?.lockId ?? ''
      },
      result: async (file, stored, signal) => {
        const item = stored?.id ? toItem(file.path, stored) : await this.#stat(file.path, signal)
        return { ref: refOf(item), attributes: item.attributes }
      },
    }
  }

  override get concurrent(): boolean { return true }

  protected async open(signal?: AbortSignal): Promise<void> {
    const api = this.#api
    await api.login(signal)
    this.#roots = new RootFolders(await api.json<RootFolder[]>({ resource: 'settings/rootfolders', ...(signal && { signal }) }))
    // Decides which features are offered; those are left out when the user may not read it.
    this.#configuration = await api.json<Configuration>({ resource: 'settings/configuration', ...(signal && { signal }) })
      .catch((e: unknown) => { if (toBackendError(e).code === 'access-denied') return {}; throw e })
  }

  protected async shutdown(): Promise<void> { this.#api.close() }

  async ping(signal?: AbortSignal): Promise<void> { await this.#api.userInfo(signal) }

  // ---- addressing

  /** The API finds files by path or by id. The path is asked for because ids of moved files stay valid. */
  async #lookup(path: string, signal?: AbortSignal): Promise<StoregateFile> {
    try {
      return await this.#api.json<StoregateFile>({ resource: 'files', query: { path: this.#roots.toServer(path) }, ...(signal && { signal }) })
    } catch (e) { throw withPath(e, path) }
  }

  async #stat(path: string, signal?: AbortSignal): Promise<RemoteItem> {
    if (signal?.aborted) throw new BackendError('canceled')
    return isRoot(path) ? makeItem('/', 'directory') : toItem(path, await this.#lookup(path, signal))
  }

  async #id(ref: PathRef, signal?: AbortSignal): Promise<string> {
    return ref.fileId ?? String((await this.#lookup(ref.path, signal)).id)
  }

  readonly #file = (ref: PathRef, signal?: AbortSignal): Promise<StoregateFile> => ref.fileId === undefined ? this.#lookup(ref.path, signal)
    : this.#api.json<StoregateFile>({ resource: `files/${encodeURIComponent(ref.fileId)}`, ...(signal && { signal }) })

  /** Id of the folder that contains, or will contain, `ref`. */
  async #folderId(ref: PathRef, signal?: AbortSignal): Promise<string> {
    const path = dirname(ref.path)
    if (isRoot(path)) throw new BackendError('unsupported', 'Files and folders have to be stored in one of the root folders', { path: ref.path })
    const folder = await this.#lookup(path, signal)
    if (((folder.flags ?? 0) & FLAG.folder) === 0) throw new BackendError('conflict', 'The parent is not a folder', { path })
    return String(folder.id)
  }

  async *#pages(resource: string, query: Record<string, string>, signal?: AbortSignal): AsyncGenerator<FilePage> {
    const pageSize = this.context.options.getNumber('storegate.listing.chunksize', 500)
    for (let pageIndex = 0, seen = 0; ; pageIndex++) {
      const page = await this.#api.json<FilePage>({
        resource, query: { ...query, pageIndex, pageSize, sortExpression: 'Name ASC', filter: 0, includeHidden: true }, ...(signal && { signal }),
      })
      yield page
      seen += page.files.length
      if (!page.files.length || seen >= page.totalRowCount) return
    }
  }

  async *#list(directory: PathRef, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
    if (isRoot(directory)) {
      yield await Promise.all(this.#roots.names.map(name => this.#stat(joinPath('/', name), signal)))
      return
    }
    try {
      for await (const page of this.#pages('files/contents', { path: this.#roots.toServer(directory.path), includeParent: 'true' }, signal)) {
        yield page.files.map(f => toItem(joinPath(directory.path, f.name), f))
      }
    } catch (e) { throw withPath(e, directory.path) }
  }

  async *#search(directory: PathRef, text: string, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
    const folders = isRoot(directory) ? this.#roots.names.map(name => joinPath('/', name)) : [directory.path]
    for (const folder of folders) {
      const query = { searchCriteria: `*${text}*`, searchRoot: this.#roots.toServer(folder), fromDate: '', toDate: '', userId: '' }
      for await (const page of this.#pages('files/search', query, signal)) {
        yield page.files.flatMap(f => {
          const path = f.path === undefined ? undefined : this.#roots.toLocal(f.path)
          return path === undefined ? [] : [toItem(path, f)]
        })
      }
    }
  }

  // ---- modification

  async #transfer(operation: 'move' | 'copy', source: PathRef, target: PathRef, options?: OpOptions & { overwrite?: boolean }): Promise<RemoteItem> {
    const signal = options?.signal
    try {
      if (isRoot(dirname(source.path))) throw new BackendError('unsupported', operation === 'move' ? 'Root folders cannot be moved or renamed' : 'Root folders cannot be copied')
      const parentId = await this.#folderId(target, signal)
      await this.#api.send({
        method: 'POST', resource: `files/${encodeURIComponent(await this.#id(source, signal))}/${operation}`, ...(signal && { signal }),
        json: { parentId, name: basename(target.path), mode: options?.overwrite ? CONFLICT.overwrite : CONFLICT.fail },
      })
    } catch (e) { throw withPath(e, source.path) }
    return this.#stat(target.path, signal)
  }

  #transferFeature(operation: 'move' | 'copy'): MoveFeature {
    return {
      recursive: true,
      supported: (source, target) => [source, target].every(ref => !isRoot(ref) && !isRoot(dirname(ref.path))),
      run: (source, target, options) => this.#transfer(operation, source, target, options),
    }
  }

  async #mkdir(directory: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    const { path } = directory
    try {
      const response = await this.#api.request({
        method: 'POST', resource: 'files', json: { parentId: await this.#folderId(directory, signal), name: basename(path) }, ...(signal && { signal }),
      })
      const folder = await response.json<StoregateFile>()
      // Only a new folder is reported as created (201).
      if (response.status === 200) throw new BackendError('conflict', 'The folder exists already')
      return toItem(path, folder)
    } catch (e) { throw withPath(e, path) }
  }

  readonly #remove: DeleteFeature['run'] = async (items, options) => {
    const signal = options?.signal
    for (const item of items) {
      try {
        if (isRoot(dirname(item.path))) throw new BackendError('unsupported', 'Root folders cannot be deleted')
        const file = `files/${encodeURIComponent(await this.#id(item, signal))}`
        await this.#api.send({ method: 'DELETE', resource: item.versionId === undefined ? file : `${file}/versions/${encodeURIComponent(item.versionId)}`, ...(signal && { signal }) })
      } catch (e) { throw withPath(e, item.path) }
      options?.onDeleted?.(item)
    }
  }

  readonly #lock: LockFeature = {
    lock: async (file, options) => {
      const id = await this.#id(file, options?.signal)
      const hours = this.context.options.getNumber('storegate.lock.hours', 24)
      const lock = await this.#api.json<FileLock | undefined>({
        method: 'POST', resource: `filelocks/${encodeURIComponent(id)}`, ...(options?.signal && { signal: options.signal }),
        json: { owner: 'checkout', expire: new Date(Date.now() + hours * 3_600_000).toISOString() },
      })
      return lock?.lockId ?? LOCKED
    },
    unlock: async (file, _token, options) => {
      await this.#api.send({ method: 'DELETE', resource: `filelocks/${encodeURIComponent(await this.#id(file, options?.signal))}`, ...(options?.signal && { signal: options.signal }) })
    },
  }

  async #versions(file: PathRef, signal?: AbortSignal): Promise<RemoteItem[]> {
    const id = await this.#id(file, signal)
    const versions = await this.#api.json<FileVersion[]>({ resource: `files/${encodeURIComponent(id)}/versions`, ...(signal && { signal }) })
    return versions.filter(v => v.version !== 0)
      .sort((a, b) => (b.uploaded ?? '').localeCompare(a.uploaded ?? ''))
      .map(v => toVersion(file.path, id, v))
  }

  async #read(file: PathRef, { offset = 0, length, signal }: ReadOptions = {}): Promise<Readable> {
    if (length === 0) return emptyStream()
    try {
      const id = encodeURIComponent(await this.#id(file, signal))
      const ticket = await this.#api.json<unknown>({ method: 'POST', resource: `download/files/${id}`, query: { stream: false, version: file.versionId ?? 0 }, ...(signal && { signal }) })
      if (typeof ticket !== 'string' || !ticket) throw new BackendError('interoperability', 'Storegate did not return a download address')
      const range = rangeHeader(offset, length)
      const response = await this.#api.request({ resource: `download/${ticket}`, noAuth: true, headers: { accept: '*/*', ...(range && { range }) }, allow: [416], ...(signal && { signal }) })
      return await rangeOf(response, offset, length, signal)
    } catch (e) { throw withPath(e, file.path) }
  }

  readonly #versioning: VersioningFeature = {
    deletable: true,
    versions: (file, options) => this.#versions(file, options?.signal),
    // There is no request for this, so the old content is uploaded again and becomes the newest version.
    revert: async (version, options) => {
      const signal = options?.signal
      const { path, fileId, versionId } = version
      const known = (await this.#versions({ path, type: 'file', ...(fileId !== undefined && { fileId }) }, signal)).find(v => v.versionId === versionId)
      if (!known) throw new BackendError('not-found', 'This version does not exist any more', { path })
      const { size, modified } = known.attributes
      await upload(this.#uploads, { path, type: 'file' }, await this.#read(known, options), { ...options, ...(size !== undefined && { size }), ...(modified !== undefined && { modified }) })
    },
  }

  // ---- features

  get features(): SessionFeatures {
    const api = this.#api
    const { hasRecycleBin, hasVersioning, allowShare, isShareProtectionRequired } = this.#configuration
    return {
      home: async () => ROOT,
      list: (directory, options) => this.#list(directory, options?.signal),
      stat: (path, options) => this.#stat(path.path, options?.signal),
      read: (file, options) => this.#read(file, options),
      write: (file, source, options) => upload(this.#uploads, file, source, options),
      multipart: multipartFeature(this.#uploads),
      mkdir: (directory, options) => this.#mkdir(directory, options?.signal),
      move: this.#transferFeature('move'),
      copy: this.#transferFeature('copy'),
      // One call for both: the server moves files to the recycle bin if the account has one.
      delete: { recursive: true, run: this.#remove, ...(hasRecycleBin && { trash: this.#remove }) },
      search: (directory, query, options) => this.#search(directory, query, options?.signal),
      quota: async options => {
        const { available, usedMyFiles = 0, usedVersions = 0, usedBackup = 0, usedRecyclebin = 0 } = await api.json<AccountStorage>({ resource: 'account/storage', ...(options?.signal && { signal: options.signal }) })
        return { used: usedMyFiles + usedVersions + usedBackup + usedRecyclebin, available }
      },
      lock: this.#lock,
      ...(hasVersioning && { versioning: this.#versioning }),
      ...(allowShare && { share: shareFeature(api, this.#file, isShareProtectionRequired === true) }),
      urls: async file => {
        const { webOrigin } = api
        return webOrigin && file.fileId ? [{ kind: 'web', url: `${webOrigin}/files/info/${encodeURIComponent(file.fileId)}`, label: 'Storegate Web' }] : []
      },
    }
  }
}
