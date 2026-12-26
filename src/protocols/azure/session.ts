import type { Credentials, OpOptions, SessionFeatures } from '../../core/contracts/index.ts'
import type { ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/item.ts'
import { BackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { isFolder, isRoot, makeItem, normalizePath, ROOT, volumeOf } from '../../core/util/paths.ts'
import { accountOf, AzureClient, blobName, createdSince, resolveEndpoint } from './client.ts'
import type { BlobName, Endpoint } from './client.ts'
import { copyBlob, listVersions, moveBlob, revertVersion } from './copy.ts'
import { createDirectory, isHierarchical, permissionFeature, renamePath } from './datalake.ts'
import { isCode } from './errors.ts'
import { findFolder, hasChildren, listBlobs, listContainers, listFolder, listsPermissions } from './list.ts'
import { credentialAuthorization, resolveOAuth, TokenSource } from './login.ts'
import { multipartFeature } from './multipart.ts'
import { folderAttributes, FOLDER_MARKER, isFolderMarker, parseDefaultMetadata, responseAttributes, responseMetadata } from './properties.ts'
import { deleteFeature } from './remove.ts'
import { aclFeature, loggingFeature, metadataFeature, restoreFeature, storageClassFeature, timestampFeature } from './settings.ts'
import { readBlob } from './transfer.ts'
import { UrlBuilder } from './urls.ts'
import { blobHeaders, createBlob, parseBlobType, writeBlob } from './write.ts'
import type { UploadSettings } from './write.ts'

/** Rules for names of new containers. */
const CONTAINER_NAME = /^(?:\$root|\$web|(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9])$/

export class AzureSession extends BaseSession {
  #client: AzureClient | undefined
  #tokens: TokenSource | undefined
  #hierarchical = false
  #features: SessionFeatures | undefined

  override get concurrent(): boolean { return true }

  get features(): SessionFeatures { return this.#features ??= this.#createFeatures() }

  protected async open(signal?: AbortSignal): Promise<void> {
    const { host, descriptor, context } = this
    if (descriptor.oauth) {
      const endpoint = resolveEndpoint(host, descriptor, host.username)
      const tokens = new TokenSource(context, host, descriptor, await resolveOAuth(context, descriptor.oauth, endpoint.blob, signal))
      this.#tokens = tokens
      await tokens.authorize(signal)
      const client = new AzureClient(context, endpoint, { kind: 'token', account: endpoint.account, token: () => tokens.token(), refresh: () => tokens.refresh() })
      await this.#use(client, signal)
      await context.login.succeeded(host, descriptor, { username: endpoint.account, ...(tokens.tokens && { oauth: tokens.tokens }) })
      return
    }
    const attempt = async (credentials: Credentials) => {
      const anonymous = credentials.anonymous ?? host.anonymous
      const endpoint: Endpoint = resolveEndpoint(host, descriptor, credentials.username ?? host.username)
      const client = new AzureClient(context, endpoint, credentialAuthorization({ ...credentials, ...(anonymous && { anonymous }) }, endpoint.account))
      try { await this.#use(client, signal) } catch (e) { client.close(); throw e }
    }
    await this.authenticate({
      title: 'Login to Azure Blob Storage',
      fields: {
        ...(descriptor.usernameConfigurable && { username: { label: 'Storage Account Name', ...(host.username && { value: host.username }) } }),
        password: { label: descriptor.passwordPlaceholder ?? 'Access Key', secret: true }, anonymous: descriptor.anonymousConfigurable, save: true,
      },
    }, c => Boolean(c.username || host.username || accountOf(host.hostname) || !descriptor.usernameConfigurable) && Boolean((c.anonymous ?? host.anonymous) || c.password), attempt)
  }

  protected async shutdown(): Promise<void> {
    this.#tokens?.close()
    this.#client?.close()
    this.#client = undefined
    this.#features = undefined
  }

  /** Container of the bookmark's path, the only one that a restricted login may know about. */
  get #defaultPath(): string | undefined {
    const path = normalizePath(this.host.defaultPath ?? '/')
    return path === '/' ? undefined : path
  }

  /** Checks the login and finds out about the hierarchical namespace. */
  async #use(client: AzureClient, signal?: AbortSignal): Promise<void> {
    const { authorization } = client
    const container = this.#defaultPath && volumeOf(this.#defaultPath)
    this.#hierarchical = false
    if (authorization.kind === 'anonymous') {
      await this.#probeAnonymous(client, container, signal)
    } else {
      // A signature for a container or blob is only valid together with its address.
      const scope = authorization.kind === 'sas' && authorization.sas.resourceTypes === undefined && this.#defaultPath ? blobName({ path: this.#defaultPath, type: 'file' }) : undefined
      const target = scope && (authorization.kind === 'sas' && authorization.sas.resource === 'c' ? { container: scope.container } : scope)
      try {
        const info = await client.send({ ...target, query: { restype: 'account', comp: 'properties' }, ...(signal && { signal }) })
        this.#hierarchical = info.header('x-ms-is-hns-enabled') === 'true'
      } catch (e) {
        // The permission to read account information is not part of the usual data roles, and it is unclear whether signatures for
        // a container or blob cover it. What they do cover shows whether they are valid.
        const service = authorization.kind === 'sas' && authorization.sas.resourceTypes === undefined
        if (!isCode(e, 'access-denied') && !(isCode(e, 'login-failure') && service)) throw e
        if (isCode(e, 'login-failure') && scope) await this.#probeSignature(client, scope, signal)
        this.#hierarchical = await this.#probeNamespace(client, container, signal)
      }
    }
    this.#client = client
  }

  /** Rejects when the server does not accept the signature. That something else is refused proves that it does. */
  async #probeSignature(client: AzureClient, scope: BlobName, signal?: AbortSignal): Promise<void> {
    const single = client.authorization.kind === 'sas' && client.authorization.sas.resource === 'b'
    try {
      if (single) await client.head(scope, signal)
      else await listBlobs(client, scope.container, { prefix: scope.key, maxresults: 1, ...(signal && { signal }) }).next()
    } catch (e) { if (!isCode(e, 'access-denied', 'not-found')) throw e }
  }

  /** Public containers may permit reading files without permitting anything else, so only the connection is certain. */
  async #probeAnonymous(client: AzureClient, container: string | undefined, signal?: AbortSignal): Promise<void> {
    const query = container ? { restype: 'container', comp: 'list', maxresults: 1 } : { comp: 'list', maxresults: 1 }
    await client.send({ ...(container && { container }), query, allow: true, ...(signal && { signal }) })
  }

  async #probeNamespace(client: AzureClient, container: string | undefined, signal?: AbortSignal): Promise<boolean> {
    const { authorization } = client
    // Only such accounts have signatures for a directory.
    if (authorization.kind === 'sas' && authorization.sas.resource === 'd') return true
    try {
      for await (const found of container ? [[makeItem(`/${container}`, 'volume')]] : listContainers(client, signal ? { signal } : {})) {
        const candidate = found.find(c => !c.attributes.hidden)
        // Signatures for a container do not cover its properties, but they may permit the list.
        if (candidate) return await isHierarchical(client, candidate.name, signal).catch(e => { if (isCode(e, 'access-denied', 'login-failure')) return listsPermissions(client, candidate.name, signal); throw e })
      }
    } catch (e) {
      throwIfAborted(signal)
      this.context.log.info('Hierarchical namespace could not be detected', { reason: (e as Error).message })
    }
    return false
  }

  /** Folder operations with single files work in every account, so an undetected namespace only costs speed. */
  #createFeatures(): SessionFeatures {
    const client = this.#client
    if (!client) throw new BackendError('connection-lost', 'The session is not connected')
    const hierarchical = this.#hierarchical, { options } = this.context, { authorization } = client
    const urls = new UrlBuilder(client)
    const settings: UploadSettings = {
      type: parseBlobType(options.getString('azure.upload.blobtype', 'BLOCK_BLOB')),
      defaults: parseDefaultMetadata(options.getString('azure.metadata.default', '')), hierarchical,
    }
    const stat = (path: PathRef, o?: OpOptions) => this.#stat(client, path, o?.signal)
    const versions = { deletable: true, versions: (file: PathRef, o?: OpOptions) => listVersions(client, file, hierarchical, o?.signal) }
    const readable: SessionFeatures = {
      home: async () => ROOT,
      list: (directory, o) => isRoot(directory) ? this.#containers(client, o) : listFolder(client, directory, { ...o, hierarchical }),
      stat,
      read: (file, o) => readBlob(client, blobName(file), o),
      checksum: async (file, algorithm, o) => {
        const { checksum } = (await stat({ ...file, type: 'file' }, o)).attributes
        return algorithm === undefined || algorithm === checksum?.algorithm ? checksum : undefined
      },
      urls: (file, o) => urls.urls(file, o?.signal),
      versioning: versions,
    }
    if (authorization.kind === 'anonymous') return readable
    const granted = authorization.kind === 'sas' ? authorization.sas.permissions : undefined
    const may = (letters: RegExp) => granted === undefined || letters.test(granted)
    // Service and user delegation signatures never cover containers and account settings.
    const account = authorization.kind !== 'sas' || authorization.sas.resourceTypes !== undefined
    const files = (source: PathRef, target: PathRef) => [source, target].every(ref => !isRoot(ref) && !blobName(ref).root && !isFolder(ref))
    const writable: Partial<SessionFeatures> = {
      checksumAlgorithm: 'md5',
      write: (file, source, o) => writeBlob(client, file, source, o, settings),
      // Blocks are invisible until they are committed. The other types show what has arrived.
      marksIncomplete: settings.type === 'BlockBlob',
      touch: async (file, o = {}) => {
        const { ref, attributes } = await createBlob(client, file, o, settings)
        return makeItem(ref.path, 'file', attributes)
      },
      mkdir: (directory, o) => this.#mkdir(client, directory, o?.signal),
      copy: {
        recursive: false, supported: files,
        run: async (source, target, o = {}) => {
          await copyBlob(client, blobName(source), blobName({ path: target.path, type: 'file' }), o)
          return stat({ path: target.path, type: 'file' }, o)
        },
      },
      ...(settings.type === 'BlockBlob' && {
        multipart: multipartFeature(client, {
          threshold: options.getNumber('azure.upload.multipart.threshold', 100 * 1024 * 1024),
          partSize: options.getNumber('azure.upload.multipart.size', 10 * 1024 * 1024),
          headers: (path, o) => blobHeaders(path, o, settings.defaults), hierarchical,
        }),
      }),
      metadata: metadataFeature(client, hierarchical),
      timestamps: timestampFeature(client, hierarchical),
      storageClass: storageClassFeature(client),
      restore: restoreFeature(client),
      versioning: { ...versions, revert: (version, o) => revertVersion(client, version, o?.signal) },
    }
    return {
      ...readable,
      ...(may(/[cw]/) && writable),
      ...(may(/d/) && { delete: deleteFeature(client, hierarchical) }),
      ...(!hierarchical && may(/[cw]/) && may(/d/) && {
        move: {
          recursive: false, supported: (source, target) => files(source, target) && source.versionId === undefined,
          run: async (source, target, o = {}) => {
            await moveBlob(client, blobName(source), blobName({ path: target.path, type: 'file' }), o)
            return stat({ path: target.path, type: 'file' }, o)
          },
        },
      }),
      ...((account || hierarchical) && { acl: aclFeature(client, hierarchical) }),
      ...(account && { logging: loggingFeature(client) }),
      ...(hierarchical && may(/[cwm]/) && {
        move: {
          recursive: true,
          supported: (source, target) => [source, target].every(ref => !isRoot(ref) && !blobName(ref).root) && source.versionId === undefined,
          run: async (source, target, o = {}) => {
            await renamePath(client, blobName(source), blobName({ path: target.path, type: 'file' }), { ...o, folder: isFolder(source) })
            return stat({ path: target.path, type: source.type }, o)
          },
        },
        permissions: permissionFeature(client),
      }),
    }
  }

  async *#containers(client: AzureClient, o: { versions?: boolean; signal?: AbortSignal } = {}): AsyncGenerator<RemoteItem[]> {
    try {
      yield* listContainers(client, o)
    } catch (e) {
      if (!isCode(e, 'access-denied', 'login-failure')) throw e
      // Restricted logins only reach their own container.
      const container = this.#defaultPath && volumeOf(this.#defaultPath)
      if (!container) throw new BackendError('access-denied', 'This login may not list containers. Enter the name of the container as path of the bookmark.', { cause: e })
      yield [makeItem(`/${container}`, 'volume')]
    }
  }

  async #stat(client: AzureClient, path: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    throwIfAborted(signal)
    if (isRoot(path)) return makeItem('/', 'directory')
    const name = blobName(path), options = signal && { signal }
    if (name.root) {
      return makeItem(path.path, 'volume', await this.#containerAttributes(client, name.container, signal))
    }
    if (isFolder(path)) {
      const marker = await findFolder(client, name, this.#hierarchical, signal)
      if (!marker && !await hasChildren(client, name, signal)) throw new BackendError('not-found', undefined, { path: path.path })
      return makeItem(path.path, 'directory', folderAttributes(marker?.attributes ?? {}))
    }
    const response = await client.head(name, signal)
    const attributes = responseAttributes(response)
    if (isFolderMarker(responseMetadata(response))) return makeItem(path.path, 'directory', folderAttributes(attributes))
    // References returned by uploads name the current version.
    const previous = name.versionId !== undefined && response.header('x-ms-is-current-version') !== 'true'
    return makeItem(path.path, 'file', { ...attributes, ...(previous && { previousVersion: true }) }, previous ? { versionId: name.versionId! } : {})
  }

  async #containerAttributes(client: AzureClient, container: string, signal?: AbortSignal): Promise<ItemAttributes> {
    try {
      return responseAttributes(await client.send({ method: 'HEAD', container, query: { restype: 'container' }, ...(signal && { signal }) }))
    } catch (e) {
      if (!isCode(e, 'access-denied') || client.authorization.kind !== 'sas') throw e
      // Signatures for a container do not cover its properties. The list shows as well that it exists, if it is permitted.
      try { await listBlobs(client, container, { maxresults: 1, ...(signal && { signal }) }).next() } catch (inner) { if (!isCode(inner, 'access-denied')) throw inner }
      return {}
    }
  }

  async #mkdir(client: AzureClient, directory: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    const name = blobName(directory), options = signal && { signal }
    if (name.root) {
      if (!CONTAINER_NAME.test(name.container)) {
        throw new BackendError('invalid-filename', 'Container names have 3 to 63 characters and consist of lower-case letters, digits and single hyphens', { path: directory.path })
      }
      const query = { restype: 'container' }
      await client.once({ method: 'PUT', container: name.container, query, ...options }, async started => {
        const found = await client.send({ method: 'HEAD', container: name.container, query, ...options })
        return createdSince(started, found) ? found : undefined
      })
      return this.#stat(client, { path: directory.path, type: 'volume' }, signal)
    }
    if (this.#hierarchical) await createDirectory(client, name, signal)
    else {
      await client.once({
        method: 'PUT', container: name.container, key: name.key, ...options,
        headers: { 'x-ms-blob-type': 'BlockBlob', 'if-none-match': '*', [`x-ms-meta-${FOLDER_MARKER}`]: 'true' },
      }, async started => {
        const found = await client.head(name, signal)
        return createdSince(started, found) && isFolderMarker(responseMetadata(found)) ? found : undefined
      })
    }
    return this.#stat(client, { path: directory.path, type: 'directory' }, signal)
  }
}
