import type { Readable } from 'node:stream'
import type {
  Checksum, ChecksumAlgorithm, DeleteFeature, ItemAttributes, ListOptions, MultipartFeature, OpOptions, PathRef, Quota, ReadOptions, RemoteItem, SessionFeatures, UrlEntry, WriteOptions, WriteResult,
} from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import type { HeaderMap, HttpResponse } from '../../core/net/http.ts'
import { dirname, encodePath, isFolder, joinPath, makeItem, normalizePath } from '../../core/util/paths.ts'
import { abortable } from '../../core/util/streams.ts'
import { headerValues, parseChallenges } from '../../core/net/challenge.ts'
import { collect, dav as davName, property, propertyNumber, propertyText } from '../webdav/multistatus.ts'
import type { DavResource, PropertyName } from '../webdav/multistatus.ts'
import { metadataFeature } from '../webdav/properties.ts'
import { WebDavSession } from '../webdav/session.ts'
import { chunkedUpload } from './chunks.ts'
import { attributeHeaders, hashRequest, verifyHash } from './dav.ts'
import type { DavFiles, DavHttp } from './dav.ts'
import { davCollections, findInstallation, parseDavAddress } from './endpoint.ts'
import type { DavCollections, Flavor, ServerStatus } from './endpoint.ts'
import { indexedProperties } from './metadata.ts'
import { detectFlavor, Ocs } from './ocs.ts'
import type { Capabilities, CapabilitiesDocument, OcsUser } from './ocs.ts'
import { accountOf, BearerAuth, resolveOAuth } from './oidc.ts'
import { accessOf, fileIdOf, NC, OC, parseChecksums, unixTime } from './properties.ts'
import { shareFeature } from './share.ts'
import { loadSpaces, locate, PERSONAL, PROJECTS, SHARES } from './spaces.ts'
import type { Location, Space, Spaces } from './spaces.ts'
import { isTrashed, listTrash, restoreTrashed, trashHref } from './trash.ts'
import type { TrashOf } from './trash.ts'
import { tusUpload } from './tus.ts'
import { Versions } from './versions.ts'
import { writeInParts, writeUnsized } from './write.ts'

const DEFAULT_PART = 50 * 1024 * 1024
const CHECKSUMS: PropertyName = { ns: OC, name: 'checksums' }
const LINK: PropertyName = { ns: OC, name: 'privatelink' }
const ocName = (name: string): PropertyName => ({ ns: OC, name })

/** Server collection that contains an item. */
interface Place {
  /** Decoded server path of the collection. */
  root: string
  /** Path of the item below it. */
  rest: string
  space?: Space
}

/** Failures that tell that the server does not offer something. */
const NOT_OFFERED: BackendErrorCode[] = ['not-found', 'access-denied', 'unsupported', 'invalid-argument', 'interoperability']
/** Resolves with undefined when the server does not offer something. */
async function optional<T>(promise: Promise<T>): Promise<T | undefined> {
  try { return await promise } catch (e) {
    if (NOT_OFFERED.includes(toBackendError(e).code)) return undefined
    throw e
  }
}

/**
 * Nextcloud, ownCloud Server, ownCloud Infinite Scale and OpenCloud. `/` shows the files of the user, or the storage
 * spaces. Paths that spell out the WebDAV address, as bookmarks of subfolder installations do, lead to the same files.
 */
export class NextcloudSession extends WebDavSession {
  #installation: { base: string; status?: ServerStatus } | undefined
  #flavor: Flavor = 'nextcloud'
  #offered: Capabilities = {}
  /** Decoded server path of the user's files. */
  #files = '/remote.php/webdav'
  /** Undefined on servers that only have the old endpoint. */
  #collections: DavCollections | undefined
  #spaces: Spaces | undefined
  #versions: Versions | undefined
  readonly #http: DavHttp = { request: r => this.request(r), send: r => this.send(r) }

  // ---- login and discovery

  protected override async login(signal?: AbortSignal): Promise<void> {
    const { oauth: configured } = this.descriptor
    if (!configured) return super.login(signal)
    const { host, descriptor, context } = this
    const config = await resolveOAuth(this.#http, this.origin, configured, signal)
    const options = signal && { signal }
    const tokens = await context.oauth.authorize(host, descriptor, config, options)
    await this.start({ oauth: tokens }, new BearerAuth(tokens, t => context.oauth.refresh(host, descriptor, config, t)), signal)
    const username = accountOf(tokens)
    await context.login.succeeded(host, descriptor, { ...(username && { username }), oauth: tokens })
  }

  protected override async probe(signal?: AbortSignal): Promise<void> {
    const installation = this.#installation ?? await findInstallation(this.#http, this.#knownBase, signal)
    const { base, status } = installation
    if (status?.maintenance) throw new BackendError('retriable', 'The server is in maintenance mode')
    this.#installation = installation
    this.#collections = this.#spaces = this.#versions = undefined
    this.#files = `${base}/remote.php/webdav`
    // Every product still has this address, which does not contain the user id.
    await super.probe(signal)
    const ocs = new Ocs(this.#http, encodePath(base))
    const user = await optional(ocs.request<OcsUser>('cloud/user', { signal }))
    if (!user && !status && !await this.#exists(this.#files, signal)) {
      throw new BackendError('not-found', 'There is no Nextcloud or ownCloud at this address. For an installation in a subfolder set the path of the bookmark, e.g. to /cloud/remote.php/webdav.')
    }
    this.#offered = (await optional(ocs.request<CapabilitiesDocument>('cloud/capabilities', { signal })))?.capabilities ?? {}
    this.#flavor = detectFlavor(this.descriptor.id, status, this.#offered)
    if (user) {
      const files = `${base}/remote.php/dav/files/${user.id}`
      if (await this.#exists(files, signal)) {
        this.#files = files
        this.#collections = davCollections(base, user.id)
        if (this.#offered.files?.versioning) this.#versions = new Versions(this.#access(), this.#collections)
      }
    }
    if (this.#offered.spaces?.enabled && this.context.options.getBoolean('owncloud.spaces.enable', true)) {
      const spaces = await optional(loadSpaces(this.#http, base, signal))
      if (spaces && (spaces.personal || spaces.shares || spaces.projects.length)) this.#spaces = spaces
    }
  }

  /** Folder of the installation when bookmark or connection profile name it. */
  get #knownBase(): string | undefined {
    for (const path of [this.host.defaultPath, this.descriptor.defaultPath, this.descriptor.context]) {
      const address = path && parseDavAddress(normalizePath(path))
      if (address) return address.base
    }
    return this.descriptor.context?.replace(/\/$/, '')
  }

  async #exists(path: string, signal?: AbortSignal): Promise<boolean> {
    const response = await this.send({ method: 'PROPFIND', url: `${encodePath(path)}/`, headers: { depth: '0' }, allow: [400, 403, 404, 405, 501], ...(signal && { signal }) })
    return response.status === 207
  }

  protected override mapError(response: HttpResponse, body: Buffer): BackendError | undefined {
    const error = super.mapError(response, body)
    if (response.status === 401) {
      const schemes = parseChallenges(headerValues(response.rawHeaders, 'www-authenticate')).map(c => c.scheme)
      if (this.descriptor.oauth) return new BackendError('expired-token', 'The server rejected the login. Log in again.', { status: 401 })
      if (schemes.length && schemes.every(s => s === 'bearer')) {
        return new BackendError('unsupported', 'The server only accepts logins with OpenID Connect. Choose the ownCloud Infinite Scale or OpenCloud connection profile.', { status: 401 })
      }
      if (error?.code === 'login-failure' && this.credentials.username) return new BackendError('login-failure', `${error.message} Accounts with two-factor authentication need an app password.`, { status: 401 })
    }
    if (error && response.status === 400 && /checksum.*does not match/i.test(error.message)) return new BackendError('checksum-mismatch', error.message, { status: 400, ...(error.path && { path: error.path }) })
    return error
  }

  // ---- addresses

  protected override get startPath(): string {
    const { personal, shares, projects } = this.#spaces ?? {}
    return !this.#spaces ? '/' : personal ? `/${PERSONAL}` : shares ? `/${SHARES}` : `/${PROJECTS}/${projects![0]!.name}`
  }

  /** Path below the user's files when `path` spells out their address. Users have files called `remote.php`, too, e.g. in the backup of a server. */
  #fromAddress(path: string): string | undefined {
    const address = parseDavAddress(path)
    if (!address || address.base !== this.#installation?.base) return undefined
    // Without the last part it is only an address when the bookmark says so.
    const complete = address.rest !== '/' || /\/remote\.php\/(?:webdav|dav\/files\/[^/]+)$/.test(path)
    return complete || normalizePath(this.host.defaultPath ?? this.descriptor.defaultPath ?? '/') === path ? address.rest : undefined
  }

  /** Location below the virtual root; undefined when the server has no storage spaces. */
  #locate(path: string): Location | undefined {
    if (!this.#spaces) return undefined
    const rest = this.#fromAddress(path)
    return locate(this.#spaces, rest === undefined ? path : `/${PERSONAL}${rest === '/' ? '' : rest}`)
  }

  #place(path: string): Place {
    const location = this.#locate(path)
    if (!location) return { root: this.#files, rest: this.#fromAddress(path) ?? path }
    if (location.kind === 'space') return { root: location.space.root, rest: location.rest, space: location.space }
    if (location.kind === 'missing') throw new BackendError('not-found', undefined, { path })
    throw new BackendError('unsupported', 'The list of storage spaces cannot be changed', { path })
  }

  protected override serverPath(path: string): string {
    const { root, rest } = this.#place(path)
    return rest === '/' ? root : root + rest
  }

  protected override urlFor(ref: PathRef): URL {
    if (ref.versionId === undefined) return super.urlFor(ref)
    const trash = isTrashed(ref) ? this.#trashOf(ref) : undefined
    const path = trash ? trashHref(ref, trash) : ref.fileId && this.#versions?.href(ref.fileId, ref.versionId)
    if (!path) throw new BackendError('not-found', 'The version is not available', { path: ref.path })
    return new URL(path, this.origin)
  }

  /** The collection itself: the files of the user or a storage space. */
  #isRoot(path: string): boolean {
    const location = this.#locate(path)
    return location ? location.kind !== 'space' || location.rest === '/' : this.#place(path).rest === '/'
  }

  /** Trash with the items deleted from the folder of `ref`. */
  #trashOf(ref: PathRef): TrashOf | undefined {
    const collections = this.#collections
    if (!this.#offered.files?.undelete || !collections) return undefined
    const { rest, space } = this.#place(ref.path)
    const folder = dirname(rest)
    if (space) return space === this.#spaces?.shares ? undefined : { root: encodePath(space.root.replace(/\/spaces\/(?=[^/]+$)/, '/spaces/trash-bin/')), folder }
    if (this.#flavor !== 'nextcloud') return { root: collections.ownCloudTrash, folder }
    return { root: `${collections.trashbin}/trash`, restore: `${collections.trashbin}/restore`, folder }
  }

  #access(): DavFiles {
    return {
      ...this.#http, upload: u => this.upload(u), origin: this.origin, flavor: this.#flavor, checksums: this.#offered.checksums?.supportedTypes,
      urlFor: ref => this.urlFor(ref), heldLock: file => this.heldLock(file), stat: (ref, options) => this.stat(ref, options),
    }
  }

  // ---- items

  protected override get listProperties(): PropertyName[] {
    return [
      ...['resourcetype', 'getcontentlength', 'getlastmodified', 'creationdate', 'getetag', 'getcontenttype'].map(davName),
      ...['fileid', 'permissions', 'size'].map(ocName), CHECKSUMS, ...(this.#flavor === 'nextcloud' ? [] : [LINK]),
    ]
  }

  protected override toItem(resource: DavResource, path: string): RemoteItem {
    const item = super.toItem(resource, path)
    const { attributes } = item
    const folder = isFolder(item)
    const fileId = propertyText(resource, ocName('fileid'))
    const size = folder ? propertyNumber(resource, ocName('size')) : undefined
    const [checksum] = parseChecksums(property(resource, CHECKSUMS))
    const link = propertyText(resource, LINK) ?? (fileId && this.#flavor === 'nextcloud' ? this.#page(`f/${fileId}`) : undefined)
    // Nextcloud reports 1970 for files without a creation date.
    if (attributes.created === 0) delete attributes.created
    // Sizes that are still being calculated are negative.
    if (size !== undefined && size >= 0) attributes.size = size
    if (checksum) attributes.checksum = checksum
    if (link) attributes.link = link
    Object.assign(attributes, accessOf(propertyText(resource, ocName('permissions')), folder, this.#flavor))
    return { ...item, ...(fileId && { fileId }) }
  }

  /** Page of the web interface. */
  #page(path: string): string { return `${this.origin}${encodePath(this.#installation?.base ?? '')}/index.php/${path}` }

  #virtualItem(path: string, writable = false): RemoteItem {
    return makeItem(path, 'directory', { writable })
  }

  protected override async *list(directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    if (this.#locate(directory.path)?.kind === 'virtual') {
      // Memberships change while the session is open.
      this.#spaces = await loadSpaces(this.#http, this.#installation!.base, options.signal)
      const location = this.#locate(directory.path)
      if (location?.kind === 'virtual') yield location.children.map(({ name, space }) => this.#virtualItem(joinPath(directory.path, name), space !== undefined))
      return
    }
    yield* super.list(directory, options)
    const trash = options.versions ? this.#trashOf({ path: joinPath(directory.path, '-'), type: 'file' }) : undefined
    if (!trash) return
    try { yield* listTrash(this.#access(), directory, trash, options) } catch (e) {
      // Guests and some storages have none.
      if (!NOT_OFFERED.includes(toBackendError(e).code)) throw e
    }
  }

  protected override async stat(ref: PathRef, options: OpOptions = {}): Promise<RemoteItem> {
    if (options.signal?.aborted) throw new BackendError('canceled')
    if (this.#locate(ref.path)?.kind === 'virtual') return this.#virtualItem(ref.path)
    if (ref.versionId === undefined) return super.stat(ref, options)
    const trash = isTrashed(ref) ? this.#trashOf(ref) : undefined
    const versions = trash
      ? await collect(listTrash(this.#access(), { path: dirname(ref.path), type: 'directory' }, trash, options))
      : await this.features.versioning?.versions({ path: ref.path, type: 'file' }, options)
    const found = versions?.find(v => v.versionId === ref.versionId)
    if (!found) throw new BackendError('not-found', 'The version does not exist any more', { path: ref.path })
    return found
  }

  /** Versions are filed under the id of the file. */
  async #identified(ref: PathRef, options: OpOptions): Promise<PathRef> {
    if (ref.versionId === undefined || ref.fileId || isTrashed(ref)) return ref
    const { fileId } = await super.stat({ path: ref.path, type: 'file' }, options)
    return { ...ref, ...(fileId && { fileId }) }
  }

  protected override async read(file: PathRef, options: ReadOptions = {}): Promise<Readable> {
    return super.read(await this.#identified(file, options), options)
  }

  protected override async remove(items: PathRef[], options: Parameters<DeleteFeature['run']>[1] & object = {}): Promise<void> {
    const root = items.find(i => i.versionId === undefined && this.#isRoot(i.path))
    if (root) throw new BackendError('unsupported', 'This folder cannot be deleted', { path: root.path })
    for (const item of items) if (item.versionId !== undefined) await super.remove([await this.#identified(item, options)], options)
    await super.remove(items.filter(i => i.versionId === undefined), options)
  }

  /** Storage spaces are separate collections, between which the server does not move. */
  protected override transferable(source: PathRef, target: PathRef): boolean {
    if (source.versionId !== undefined || this.#isRoot(source.path) || this.#isRoot(target.path)) return false
    return this.#place(source.path).root === this.#place(target.path).root
  }

  // ---- uploads

  protected override uploadHeaders(file: PathRef, options: WriteOptions): HeaderMap {
    return { ...super.uploadHeaders(file, options), ...attributeHeaders(options, this.#access()), ...hashRequest(options.checksum, this.#flavor) }
  }

  protected override toWriteResult(file: PathRef, response: HttpResponse, options: WriteOptions): WriteResult {
    const { modified } = options
    verifyHash(response, options.checksum, file)
    const { ref, attributes } = super.toWriteResult(file, response, options)
    const fileId = fileIdOf(response.header('oc-fileid'))
    return {
      ref: { ...ref, ...(fileId && { fileId }) },
      attributes: { ...attributes, ...(modified !== undefined && response.header('x-oc-mtime') === 'accepted' && { modified }) },
    }
  }

  protected override async write(file: PathRef, source: Readable, given: WriteOptions): Promise<WriteResult> {
    const { lockToken, ...others } = given
    // Locks of `files_lock` belong to the user, not to who knows a token.
    const options: WriteOptions = { ...others, ...(lockToken !== undefined && this.#flavor !== 'nextcloud' && { lockToken }) }
    const { multipart, metadata: properties } = this.features
    const { size, metadata, signal } = options
    if (!multipart || (size !== undefined && size < multipart.threshold)) return super.write(file, source, options)
    // A stream of a generator that waits for its source cannot be canceled itself.
    const content = abortable(source, signal)
    for (const stream of [source, content]) stream.on('error', () => {})
    try {
      const result = size === undefined
        ? await writeUnsized(multipart, file, content, options, this.#flavor === 'ocis', (c, length) => super.write(file, c, { ...options, size: length }))
        : await writeInParts(multipart, file, content, { ...options, size })
      if (metadata && Object.keys(metadata).length && properties) await this.storeAttribute('Metadata', file, properties.set(file, metadata, { ...(signal && { signal }) }))
      return result
    } finally {
      content.destroy()
      source.destroy()
    }
  }

  #multipart(): MultipartFeature | undefined {
    const { options } = this.context
    const { dav, files } = this.#offered
    const threshold = options.getNumber('nextcloud.upload.multipart.threshold', DEFAULT_PART)
    const chunkSize = options.getNumber('nextcloud.upload.multipart.size', DEFAULT_PART)
    if (this.#flavor === 'ocis') {
      const { tus_support: tus } = files ?? {}
      if (!tus) return undefined
      return tusUpload(this.#access(), {
        threshold, chunkSize, maxChunkSize: tus.max_chunk_size, methodOverride: tus.http_method_override || undefined, extensions: (tus.extension ?? '').split(',').map(e => e.trim()),
      })
    }
    if (!this.#collections || !dav?.chunking) return undefined
    const { max_size: maxChunkSize, max_parallel_count: parallel = 2 } = files?.chunked_upload ?? {}
    return chunkedUpload(this.#access(), {
      uploads: this.#collections.uploads, threshold, chunkSize, maxChunkSize, parallel: parallel > 1, timeout: options.getNumber('connection.timeout.seconds', 30) * 1000,
    })
  }

  // ---- features

  protected override buildFeatures(): SessionFeatures {
    const { lock, timestamps: _, ...features } = super.buildFeatures()
    const { files, files_sharing: sharing, checksums } = this.#offered
    const nextcloud = this.#flavor === 'nextcloud'
    const versioning = this.#versions?.feature(nextcloud && files?.version_deletion === true)
    const checksum = async (file: PathRef, algorithm?: ChecksumAlgorithm, { signal }: OpOptions = {}): Promise<Checksum | undefined> => {
      const found = parseChecksums(property(await this.lookup(file, [CHECKSUMS], signal), CHECKSUMS))
      return algorithm ? found.find(c => c.algorithm === algorithm) : found[0]
    }
    if (this.host.readOnly) return { ...features, checksum, ...(versioning && { versioning: { deletable: false, versions: versioning.versions } }) }
    const multipart = this.#multipart()
    const run: DeleteFeature['run'] = (items, options) => this.remove(items, options)
    const preferred = (checksums?.preferredUploadType ?? 'sha1').toLowerCase()
    const access = indexedProperties({ lookup: (ref, names, signal) => this.lookup(ref, names, signal), patch: (ref, set, remove, signal) => this.proppatch(ref, set, remove, signal) })
    return {
      ...features, checksum,
      ...(['md5', 'sha1', 'sha256', 'adler32'].includes(preferred) && { checksumAlgorithm: preferred as ChecksumAlgorithm }),
      ...(features.metadata && { metadata: metadataFeature(access) }),
      // Infinite Scale only takes dates along with the content.
      ...(this.#flavor !== 'ocis' && { timestamps: { set: (item, times, options) => this.#setTimes(item, times, options) } }),
      delete: { recursive: true, run, ...(files?.undelete && { trash: run }) },
      ...(multipart && { multipart }),
      ...(versioning && {
        versioning: {
          ...versioning,
          revert: async (version, options) => {
            const trash = isTrashed(version) ? this.#trashOf(version) : undefined
            return trash ? restoreTrashed(this.#access(), version, trash, options) : versioning.revert!(version, options)
          },
        },
      }),
      ...(sharing?.api_enabled && { share: this.#share() }),
      // Without the `files_lock` app Nextcloud answers LOCK, but does not lock anything.
      ...(nextcloud ? files?.locking && { lock: { lock: (file, options) => this.#userLock('LOCK', file, options), unlock: async (file, _token, options) => { await this.#userLock('UNLOCK', file, options) } } } : lock && { lock }),
    }
  }

  #share() {
    const ocs = new Ocs(this.#http, encodePath(this.#installation!.base))
    const stat = (item: PathRef, signal?: AbortSignal) => this.stat({ path: item.path, type: item.type }, { ...(signal && { signal }) })
    return shareFeature(ocs, this.#offered, {
      shareable: item => item.versionId === undefined && !this.#isRoot(item.path),
      fields: async (item, signal): Promise<Record<string, string>> => {
        if (this.#flavor !== 'ocis') return { path: this.#place(item.path).rest }
        const fileId = item.fileId ?? (await stat(item, signal)).fileId
        if (!fileId) throw new BackendError('unsupported', 'The server does not report file identifiers', { path: item.path })
        return { space: fileId }
      },
      internalLink: async (item, signal) => (await stat(item, signal)).attributes.link ?? this.urlFor(item).href,
      publicLink: token => this.#page(`s/${token}`),
    }, this.#flavor !== 'ocis')
  }

  async #setTimes(item: PathRef, { modified, created }: { modified?: number; created?: number }, { signal }: OpOptions = {}): Promise<void> {
    const set = [
      ...(modified === undefined ? [] : [{ ...davName('lastmodified'), value: unixTime(modified) }]),
      ...(created === undefined || this.#flavor !== 'nextcloud' ? [] : [{ ns: NC, name: 'creation_time', value: unixTime(created) }]),
    ]
    if (!set.length) return
    const [refused] = await this.proppatch(item, set, [], signal)
    if (refused) throw new BackendError(refused.status === 403 ? 'access-denied' : 'unsupported', 'The server does not accept the modification date', { path: item.path, status: refused.status })
  }

  /** Locks of the `files_lock` app: the file belongs to the user until unlocked, on all devices. */
  async #userLock(method: 'LOCK' | 'UNLOCK', file: PathRef, { signal }: OpOptions = {}): Promise<string> {
    const response = await this.request({ method, url: this.urlFor(file), headers: { 'x-user-lock': '1' }, allow: method === 'UNLOCK' ? [412] : [], ...(signal && { signal }) })
    // 412: somebody has removed the lock already.
    if (!response.ok) { await response.discard(); return '' }
    const lock = await response.xml()
    return lock.children.find(p => p.name === 'lock-token')?.text || 'files_lock'
  }

  protected override async quota(options: OpOptions & { path?: PathRef } = {}): Promise<Quota> {
    const { path, ...others } = options
    // The virtual folders have none, the personal space stands in.
    return super.quota(path && this.#locate(path.path)?.kind !== 'virtual' ? options : others)
  }

  protected override urls(file: RemoteItem): UrlEntry[] {
    if (this.#locate(file.path)?.kind === 'virtual' || file.versionId !== undefined) return []
    const { link } = file.attributes
    return [...(link ? [{ kind: 'web' as const, url: link, label: 'Web Interface' }] : []), ...super.urls(file)]
  }
}
