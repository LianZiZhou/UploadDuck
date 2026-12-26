import { pipeline } from 'node:stream'
import type { Readable } from 'node:stream'
import type { SessionContext } from '../../core/contracts/context.ts'
import type { Host, ProtocolDescriptor } from '../../core/contracts/host.ts'
import type { PathRef, RemoteItem } from '../../core/contracts/item.ts'
import type { Choice, ListOptions, OpOptions, Quota, ReadOptions, SessionFeatures, ShareOptions, UrlEntry } from '../../core/contracts/session.ts'
import { BackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { BaseSession } from '../../core/session/base.ts'
import { mapLimit, sleep, throwIfAborted } from '../../core/util/async.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { basename, dirname, isRoot, joinPath, makeItem, ROOT } from '../../core/util/paths.ts'
import { abortable, emptyStream, SliceStream } from '../../core/util/streams.ts'
import { BoxClient, LONG_TIMEOUT } from './client.ts'
import { IdResolver } from './ids.ts'
import type { Known } from './ids.ts'
import { checkName, fieldsOf, formatTime, RESOURCE, toItem, toVersion } from './items.ts'
import { getMetadata, setMetadata } from './metadata.ts'
import { ITEM_FIELDS } from './types.ts'
import type { BoxItem, BoxVersion } from './types.ts'
import { BoxUploads } from './upload.ts'

/** A file uploaded a moment ago may not be ready for download. */
const READY_ATTEMPTS = 10
/** Locks end on their own in case the client never gets to release them. */
const LOCK_DURATION = 24 * 3_600_000
/** Reported as available space by accounts without a limit. */
const UNLIMITED = 999_999_999_999_999
const PARALLEL = 4
const VERSION_FIELDS = 'type,id,name,sha1,size,created_at,modified_at,trashed_at,version_number'
const ACCESS_LEVELS: Record<string, string> = { open: 'Everyone with the link', company: 'People in your company', collaborators: 'Invited people only' }

export class BoxSession extends BaseSession {
  readonly features: SessionFeatures
  readonly #client: BoxClient
  readonly #ids: IdResolver
  /** Web application; companies have their own subdomain. */
  #webUrl = 'https://app.box.com'

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    this.#client = new BoxClient(host, descriptor, context)
    this.#ids = new IdResolver(this.#client)
    this.features = this.#createFeatures()
  }

  override get concurrent(): boolean { return true }

  protected async open(signal?: AbortSignal): Promise<void> {
    await this.#client.login(signal)
    const user = await this.#client.http.json<{ hostname?: string }>({ url: '/users/me', query: { fields: 'id,hostname' }, ...(signal && { signal }) })
    if (user.hostname) this.#webUrl = user.hostname.replace(/\/+$/, '')
  }

  protected async shutdown(): Promise<void> { this.#client.close() }

  async ping(signal?: AbortSignal): Promise<void> { await this.#client.http.send({ url: '/users/me', query: { fields: 'id' }, ...(signal && { signal }) }) }

  #createFeatures(): SessionFeatures {
    const client = this.#client
    const ids = this.#ids
    const uploads = new BoxUploads(client, ids)
    return {
      home: async () => ROOT,
      list: (directory, options) => this.#list(directory, options),
      stat: (path, options) => this.#stat(path, options?.signal),
      read: (file, options) => this.#read(file, options),
      write: (file, source, options) => uploads.write(file, source, options),
      multipart: uploads.multipart,
      mkdir: (directory, options) => this.#mkdir(directory, options?.signal),
      move: {
        recursive: true,
        supported: (source, target) => !isRoot(source) && !isRoot(target),
        run: (source, target, options) => this.#transfer(source, target, false, options),
      },
      copy: {
        recursive: true,
        supported: (source, target) => !isRoot(source) && !isRoot(target) && source.type !== 'symlink',
        run: (source, target, options) => this.#transfer(source, target, true, options),
      },
      delete: {
        recursive: true,
        run: (items, options) => this.#delete(items, true, options),
        trash: (items, options) => this.#delete(items, false, options),
      },
      metadata: {
        get: async (item, options) => getMetadata(client, await ids.locate(item, options?.signal), options?.signal),
        set: async (item, metadata, options) => setMetadata(client, await ids.locate(item, options?.signal), metadata, options?.signal),
      },
      checksumAlgorithm: 'sha1',
      checksum: async (file, algorithm = 'sha1', options) => algorithm === 'sha1' ? (await this.#stat(file, options?.signal)).attributes.checksum : undefined,
      versioning: {
        deletable: true,
        versions: async (file, options) => this.#versions(file.path, (await ids.locate(file, options?.signal)).id, options?.signal),
        revert: (version, options) => this.#revert(version, options?.signal),
      },
      search: (directory, query, options) => this.#search(directory, query, options?.signal),
      quota: options => this.#quota(options?.signal),
      lock: {
        lock: (file, options) => this.#lock(file, options?.signal),
        unlock: async (file, _token, options) => { await this.#update(file, 'lock', null, options?.signal) },
      },
      share: {
        password: true,
        download: { supported: item => !isRoot(item), create: (item, options) => this.#share(item, options) },
        recipients: (item, options) => this.#recipients(item, options?.signal),
      },
      urls: async item => this.#urls(item),
    }
  }

  async *#list(directory: PathRef, { signal, versions }: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    throwIfAborted(signal)
    const { path } = directory
    const { id, result } = await this.#ids.inFolder(directory, folder => this.#client.page(folder, undefined, signal), signal)
    if (!isRoot(path)) this.#ids.remember(path, { id, type: 'folder' })
    const names = new Set<string>()
    for await (const entries of this.#client.pages(id, result, signal)) {
      for (const item of entries) { names.add(item.name.toLowerCase()); this.#ids.remember(joinPath(path, item.name), item) }
      yield entries.map(item => toItem(path, item))
      if (versions) yield (await mapLimit(entries.filter(i => i.type === 'file' && Number(i.version_number) > 1), PARALLEL, i => this.#versions(joinPath(path, i.name), i.id, signal))).flat()
    }
    this.#ids.prune(path, names)
    if (!versions) return
    for await (const entries of this.#client.pages('trash', undefined, signal)) {
      yield entries.filter(i => i.parent?.id === id).map(i => toItem(path, i)).map(item => ({ ...item, attributes: { ...item.attributes, trashed: true } }))
    }
  }

  async #stat(ref: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    throwIfAborted(signal)
    if (isRoot(ref)) return makeItem('/', 'directory', {}, { fileId: '0' })
    if (ref.versionId !== undefined) {
      const { id } = await this.#ids.locate(ref, signal)
      return toVersion(ref.path, id, await this.#client.http.json<BoxVersion>({ url: `/files/${id}/versions/${ref.versionId}`, query: { fields: VERSION_FIELDS }, ...(signal && { signal }) }))
    }
    const item = await this.#ids.item(ref, signal)
    const directory = dirname(ref.path)
    this.#ids.remember(joinPath(directory, item.name), item)
    return toItem(directory, item)
  }

  async #read(file: PathRef, { offset = 0, length, signal }: ReadOptions = {}): Promise<Readable> {
    throwIfAborted(signal)
    const { id, type } = await this.#ids.locate(file, signal)
    if (type !== 'file') throw new BackendError('unsupported', 'Only files can be downloaded', { path: file.path })
    if (length === 0) return emptyStream()
    const range = rangeHeader(offset, length)
    for (let attempt = 1; ; attempt++) {
      const response = await this.#client.http.request({ url: `/files/${id}/content`, query: { version: file.versionId }, headers: { range }, allow: [416], ...(signal && { signal }) })
      if (response.status === 202) {
        await response.discard()
        if (attempt === READY_ATTEMPTS) throw new BackendError('retriable', 'The file is not ready for download yet', { path: file.path })
        await sleep((Number(response.header('retry-after')) || 1) * 1000, signal)
        continue
      }
      if (response.status === 416) {
        // The range starts at or behind the end of the file.
        await response.discard()
        return emptyStream()
      }
      if (!range || response.status === 206) return abortable(response.body, signal)
      const slice = new SliceStream(offset, length)
      pipeline(response.body, slice, () => { /* surfaced by `slice` */ })
      return abortable(slice, signal)
    }
  }

  async #mkdir(directory: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    const { path } = directory
    checkName(basename(path), path)
    const { result } = await this.#ids.inFolder({ path: dirname(path), type: 'directory' }, parent => this.#client.http.json<BoxItem>({
      method: 'POST', url: '/folders', query: { fields: ITEM_FIELDS }, json: { name: basename(path), parent: { id: parent } }, ...(signal && { signal }),
    }), signal)
    this.#ids.remember(path, result)
    return toItem(dirname(path), result)
  }

  async #transfer(source: PathRef, target: PathRef, copy: boolean, { signal, overwrite }: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
    const directory = dirname(target.path)
    const name = basename(target.path)
    checkName(name, target.path)
    const { id, type } = await this.#ids.locate(source, signal)
    const send = async () => (await this.#ids.inFolder({ path: directory, type: 'directory' }, parent => this.#client.http.json<BoxItem>({
      method: copy ? 'POST' : 'PUT', url: `/${RESOURCE[type]}/${id}${copy ? '/copy' : ''}`, query: fieldsOf(type), timeout: LONG_TIMEOUT,
      json: { name, parent: { id: parent }, ...(copy && source.versionId !== undefined && { version: source.versionId }) }, ...(signal && { signal }),
    }), signal)).result
    const item = await send().catch(async e => {
      if (!overwrite || !(e instanceof BackendError) || e.code !== 'conflict') throw e
      const existing = await this.#ids.find(target.path, signal).catch(() => undefined)
      if (!existing || existing.id === id) throw e
      // Box has no replacing move or copy. The old file stays in the trash in case the second attempt fails.
      await this.#remove(existing, false, target.path, signal)
      this.#ids.forget(target.path)
      return send()
    })
    if (!copy) this.#ids.forget(source.path)
    this.#ids.remember(target.path, item)
    return toItem(directory, item)
  }

  async #delete(items: PathRef[], permanent: boolean, { signal, onDeleted }: OpOptions & { onDeleted?: (item: PathRef) => void } = {}): Promise<void> {
    await mapLimit(items, PARALLEL, async item => {
      throwIfAborted(signal)
      if (isRoot(item)) throw new BackendError('access-denied', 'The root folder cannot be deleted', { path: item.path })
      const known = await this.#ids.locate(item, signal)
      if (item.versionId !== undefined) {
        await this.#client.http.send({ method: 'DELETE', url: `/files/${known.id}/versions/${item.versionId}`, ...(signal && { signal }) })
      } else {
        await this.#remove(known, permanent, item.path, signal)
        this.#ids.forget(item.path)
      }
      onDeleted?.(item)
    })
  }

  async #remove({ id, type }: Known, permanent: boolean, path: string, signal?: AbortSignal): Promise<void> {
    const request = { method: 'DELETE', timeout: LONG_TIMEOUT, ...(signal && { signal }) }
    const url = `/${RESOURCE[type]}/${id}`
    const deleted = await this.#client.http.send({ ...request, url, query: { recursive: type === 'folder' ? true : undefined }, allow: [404] })
    // The settings of the company decide whether that was final. Otherwise the item has to be purged from the trash,
    // where it may have been from the beginning, unless the user lacks the permission to do so.
    const purged = permanent && (await this.#client.http.send({ ...request, url: `${url}/trash`, allow: [403, 404] })).ok
    if (!deleted.ok && !purged) throw new BackendError('not-found', undefined, { path })
  }

  async #versions(path: string, id: string, signal?: AbortSignal): Promise<RemoteItem[]> {
    const versions: BoxVersion[] = []
    for await (const page of this.#client.offsets<BoxVersion>(`/files/${id}/versions`, { fields: VERSION_FIELDS }, 1000, signal)) versions.push(...page)
    // Deleted versions stay in the list until they are purged.
    return versions.filter(v => !v.trashed_at).sort((a, b) => Number(b.version_number ?? 0) - Number(a.version_number ?? 0)).map(v => toVersion(path, id, v))
  }

  /** Promotes an old version, or restores an item from the trash. */
  async #revert(version: PathRef, signal?: AbortSignal): Promise<void> {
    const { id, type } = await this.#ids.locate(version, signal)
    const request = version.versionId === undefined ? { url: `/${RESOURCE[type]}/${id}`, json: {} } : { url: `/files/${id}/versions/current`, json: { type: 'file_version', id: version.versionId } }
    await this.#client.http.send({ method: 'POST', ...request, ...(signal && { signal }) })
  }

  async *#search(directory: PathRef, query: string, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
    throwIfAborted(signal)
    // Box finds words and their beginnings but knows no wildcards.
    const words = query.replace(/[*?]+/g, ' ').trim()
    if (!words) return
    const pattern = words === query.trim() ? undefined : globToRegExp(query.trim())
    const { id } = await this.#ids.locate(directory, signal)
    const filter = { query: words, content_types: 'name', ancestor_folder_ids: isRoot(directory) ? undefined : id, fields: `${ITEM_FIELDS},path_collection` }
    for await (const entries of this.#client.offsets<BoxItem>('/search', filter, 200, signal)) {
      yield entries.filter(item => !pattern || pattern.test(item.name)).flatMap(item => {
        const folders = item.path_collection?.entries ?? []
        const start = folders.findIndex(f => f.id === id)
        // Folders above a shared item are not visible; below the root it appears at the top level.
        if (start < 0 && !isRoot(directory)) return []
        return [toItem(folders.slice(start + 1).reduce((path, f) => joinPath(path, f.name!), directory.path), item)]
      })
    }
  }

  async #quota(signal?: AbortSignal): Promise<Quota> {
    const user = await this.#client.http.json<{ space_amount: number; space_used: number }>({ url: '/users/me', query: { fields: 'space_amount,space_used' }, ...(signal && { signal }) })
    const limited = user.space_amount >= 0 && user.space_amount < UNLIMITED
    return { used: user.space_used, ...(limited && { available: Math.max(0, user.space_amount - user.space_used) }) }
  }

  /** Changes one attribute and returns the item with its new value. */
  async #update(ref: PathRef, field: 'lock' | 'shared_link', value: unknown, signal?: AbortSignal): Promise<BoxItem> {
    const { id, type } = await this.#ids.locate(ref, signal)
    return this.#client.http.json<BoxItem>({ method: 'PUT', url: `/${RESOURCE[type]}/${id}`, query: { fields: field }, json: { [field]: value }, ...(signal && { signal }) })
  }

  async #lock(file: PathRef, signal?: AbortSignal): Promise<string> {
    // The reference calls the field `access` but requires `type`, as earlier versions of the API did.
    const { lock } = await this.#update(file, 'lock', { type: 'lock', access: 'lock', expires_at: formatTime(Date.now() + LOCK_DURATION), is_download_prevented: false }, signal)
    if (!lock) throw new BackendError('unsupported', 'Files cannot be locked with this account', { path: file.path })
    return lock.id
  }

  async #share(item: PathRef, { password, expires, recipient: access = 'open', signal }: ShareOptions = {}): Promise<UrlEntry> {
    if (password && access !== 'open') throw new BackendError('invalid-argument', 'Box supports passwords only for links that everyone can open', { path: item.path })
    let { shared_link: link } = await this.#update(item, 'shared_link', {
      access,
      ...(access !== 'collaborators' && { permissions: { can_download: true } }),
      ...(password && { password }),
      ...(expires !== undefined && { unshared_at: formatTime(expires) }),
    }, signal)
    // An item has only one link, and the password of an existing one stays unless it is removed.
    if (link?.is_password_enabled && !password) ({ shared_link: link } = await this.#update(item, 'shared_link', { access, password: null }, signal))
    if (!link) throw new BackendError('interoperability', 'Box did not return a shared link', { path: item.path })
    return {
      kind: 'share', url: link.url, label: ACCESS_LEVELS[link.effective_access ?? access] ?? 'Shared Link',
      ...(link.unshared_at && { expires: Date.parse(link.unshared_at) }),
    }
  }

  async #recipients(item: PathRef, signal?: AbortSignal): Promise<Choice[]> {
    const { id, type } = await this.#ids.locate(item, signal)
    const field = 'allowed_shared_link_access_levels'
    const { [field]: allowed } = await this.#client.http.json<{ [field]?: string[] }>({ url: `/${RESOURCE[type]}/${id}`, query: { fields: type === 'web_link' ? undefined : field }, ...(signal && { signal }) })
    return ['company', 'collaborators'].filter(level => allowed?.includes(level) ?? true).map(level => ({ id: level, label: ACCESS_LEVELS[level]! }))
  }

  #urls(item: RemoteItem): UrlEntry[] {
    const { custom } = item.attributes
    const id = isRoot(item) ? '0' : item.fileId
    return [
      ...(item.type === 'symlink' ? item.linkTarget ? [{ kind: 'web' as const, url: item.linkTarget, label: 'Web Link' }] : []
        : id === undefined ? [] : [{ kind: 'web' as const, url: `${this.#webUrl}/${item.type === 'file' ? 'file' : 'folder'}/${id}`, label: 'Box Web App' }]),
      ...(custom?.['box.sharedLink'] ? [{ kind: 'share' as const, url: custom['box.sharedLink'], label: 'Shared Link' }] : []),
      ...(custom?.['box.downloadLink'] ? [{ kind: 'share' as const, url: custom['box.downloadLink'], label: 'Shared Link (Download)' }] : []),
    ]
  }
}
