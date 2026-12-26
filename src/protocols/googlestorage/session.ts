import type { Credentials, MkdirOptions, PathRef, RemoteItem, SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { ROOT, normalizePath, volumeOf } from '../../core/util/paths.ts'
import { aclFeature } from './acl.ts'
import { BUCKETS, StorageApi, bucketUrl, isBucket, locateObject, withSignal } from './api.ts'
import { createTokenSource, hasInlineKey } from './auth.ts'
import { createBucket, lifecycleFeature, locationFeature, loggingFeature, websiteFeature } from './buckets.ts'
import { copyFeature, moveFeature } from './copy.ts'
import { deleteFeature } from './delete.ts'
import { lacksScope } from './errors.ts'
import { FOLDER_TYPE, objectItem } from './items.ts'
import { list, search, stat } from './list.ts'
import { multipartFeature } from './multipart.ts'
import { checksum, metadataFeature, storageClassFeature, timestampFeature, versioningFeature } from './properties.ts'
import { read } from './read.ts'
import { insertObject, uploadSettings, write } from './upload.ts'
import { shareFeature, urls } from './urls.ts'

export class GoogleStorageSession extends BaseSession {
  #api: StorageApi | undefined
  #features: SessionFeatures | undefined

  /** Requests are independent of each other. */
  override get concurrent(): boolean { return true }

  protected async open(signal?: AbortSignal): Promise<void> {
    // Users without permission to list buckets open one bucket directly, and may not know the project.
    const bucket = this.host.defaultPath ? volumeOf(normalizePath(this.host.defaultPath)) : undefined
    await this.authenticate({
      title: 'Google Cloud Storage', reason: 'Enter the ID of your project, or choose the JSON key file of a service account.',
      fields: { username: { label: 'Project ID' }, identity: true },
    }, c => Boolean(c.username || c.identityFile || hasInlineKey(c) || bucket), c => this.#login(c, bucket, signal))
  }

  async #login(credentials: Credentials, bucket: string | undefined, signal?: AbortSignal): Promise<void> {
    await this.#api?.close()
    this.#features = undefined
    const { host, descriptor, context } = this
    const tokens = await createTokenSource(context, host, descriptor, credentials, signal)
    const project = credentials.username || tokens.account?.project
    const url = new URL(`${descriptor.secure ? 'https' : 'http'}://${host.hostname || descriptor.defaultHostname}:${host.port || descriptor.defaultPort}`)
    const api = this.#api = new StorageApi({ context, tokens, origin: url.origin, ...(project && { project }) })
    if (!project && !bucket) throw new BackendError('login-failure', 'The project ID is required')
    const check = () => api.send(bucket
      ? { url: `${bucketUrl(bucket)}/o`, query: { maxResults: 1, fields: 'kind' }, buckets: [bucket], ...withSignal(signal) }
      : { url: BUCKETS, query: { project, maxResults: 1, fields: 'kind' }, ...withSignal(signal) })
    try {
      await check().catch(async (e: unknown) => {
        if (!lacksScope(toBackendError(e)) || !(await tokens.consent())) throw e
        return check()
      })
    } catch (e) {
      const error = toBackendError(e)
      if (!bucket && (error.status === 400 || error.status === 404)) throw new BackendError('login-failure', error.message, { status: error.status, cause: e })
      // The login is fine. What is not allowed is reported when it is used.
      if (error.code !== 'access-denied' && error.code !== 'not-found') throw error
    }
  }

  protected async shutdown(): Promise<void> { await this.#api?.close() }

  get features(): SessionFeatures {
    if (!this.#api) throw new BackendError('connection-lost', 'Not connected')
    return this.#features ??= this.#createFeatures(this.#api)
  }

  #createFeatures(api: StorageApi): SessionFeatures {
    return {
      home: async () => ROOT,
      list: (directory, options) => list(api, directory, options),
      stat: (path, options) => stat(api, path, options),
      read: (file, options) => read(api, file, options),
      write: (file, source, options) => write(api, file, source, options),
      mkdir: (directory, options) => this.#mkdir(api, directory, options),
      copy: copyFeature(api), move: moveFeature(api), delete: deleteFeature(api), multipart: multipartFeature(api),
      acl: aclFeature(api), metadata: metadataFeature(api), timestamps: timestampFeature(api), storageClass: storageClassFeature(api),
      checksum: (file, algorithm, options) => checksum(api, file, algorithm, options), checksumAlgorithm: 'md5',
      location: locationFeature(api, this.descriptor.regions, this.host.region), versioning: versioningFeature(api), lifecycle: lifecycleFeature(api),
      logging: loggingFeature(api), cdn: websiteFeature(api),
      search: (directory, query, options) => search(api, directory, query, options),
      share: shareFeature(api), urls: (item, options) => urls(api, item, options),
    }
  }

  async #mkdir(api: StorageApi, directory: PathRef, options: MkdirOptions = {}): Promise<RemoteItem> {
    if (isBucket(directory)) return createBucket(api, directory, options, this.host.region)
    const target = locateObject({ ...directory, type: 'directory' })
    const settings = uploadSettings(api, directory, { contentType: FOLDER_TYPE, ...(options.storageClass && { storageClass: options.storageClass }) })
    return objectItem(target.bucket, await insertObject(api, target, Buffer.alloc(0), { ...settings, create: true, ...withSignal(options.signal) }))
  }
}
