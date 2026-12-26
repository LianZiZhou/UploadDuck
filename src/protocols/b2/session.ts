import type { OpOptions, PathRef, SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { ROOT, isFolder } from '../../core/util/paths.ts'
import { Buckets } from './buckets.ts'
import { B2Client } from './client.ts'
import { copyFeature, metadataFeature, moveFeature } from './copy.ts'
import { read } from './download.ts'
import { Files } from './files.ts'
import { multipartFeature } from './large.ts'
import { deleteFeature } from './remove.ts'
import type { B2Services } from './services.ts'
import { aclFeature, encryptionFeature, lifecycleFeature, versioningFeature } from './settings.ts'
import { mkdir, write } from './upload.ts'
import { Uploader } from './uploader.ts'
import { shareFeature, urls } from './urls.ts'

export class B2Session extends BaseSession {
  #client: B2Client | undefined
  #features: SessionFeatures | undefined

  override get concurrent(): boolean { return true }

  get features(): SessionFeatures {
    if (!this.#features) throw new BackendError('connection-lost', 'Not connected')
    return this.#features
  }

  protected async open(signal?: AbortSignal): Promise<void> {
    const { hostname, port } = this.host
    const client = this.#client = new B2Client(this.context, `${this.descriptor.secure ? 'https' : 'http'}://${hostname}:${port}`)
    await this.authenticate({
      title: 'Backblaze B2', fields: { username: { label: 'Application Key ID' }, password: { label: 'Application Key', secret: true }, save: true },
    }, c => Boolean(c.username && c.password), c => client.authorize(c.username ?? '', c.password ?? '', signal))
    const { options, login } = this.context
    const buckets = new Buckets(client)
    const files = new Files(client, buckets, Math.min(options.getNumber('b2.listing.chunksize', 1000), 10_000))
    this.#features = createFeatures({ client, buckets, files, uploader: new Uploader(client), options, confirm: login.confirm }, this.host.readOnly === true)
  }

  protected async shutdown(): Promise<void> { await this.#client?.close() }
}

/** Offers what the capabilities of the application key allow. */
function createFeatures(b2: B2Services, readOnly: boolean): SessionFeatures {
  const { client, buckets, files } = b2
  const can = (...capabilities: string[]) => capabilities.every(c => client.can(c))
  const change = (...capabilities: string[]) => !readOnly && can(...capabilities)
  const { region } = buckets
  return {
    home: async ({ signal }: OpOptions = {}) => { throwIfAborted(signal); return home(b2) },
    list: (directory, options) => files.list(directory, options),
    stat: (path, options) => files.stat(path, options),
    read: (file, options) => read(client, files, file, options),
    search: (directory, query, options) => files.search(directory, query, options),
    checksum: async (file, algorithm, options) => {
      if (isFolder(file) || (algorithm !== undefined && algorithm !== 'sha1')) return undefined
      return (await files.stat(file, options)).attributes.checksum
    },
    urls: (file, options) => urls(b2, file, options),
    metadata: metadataFeature(b2, change('writeFiles', 'readFiles')),
    versioning: versioningFeature(b2, { revert: change('writeFiles', 'readFiles'), delete: change('deleteFiles'), configure: change('listBuckets', 'writeBuckets') }),
    ...(can('shareFiles') && { share: shareFeature(b2) }),
    ...(can('listBuckets') && { acl: aclFeature(b2, change('writeBuckets')) }),
    ...(region && { location: { options: () => [], get: async () => region } }),
    ...((change('writeFiles') || change('writeBuckets')) && { mkdir: (directory, options) => mkdir(b2, directory, options) }),
    ...(change('writeFiles') && {
      checksumAlgorithm: 'sha1' as const,
      write: (file, source, options) => write(b2, file, source, options),
      multipart: multipartFeature(b2),
    }),
    ...(change('writeFiles', 'readFiles') && { copy: copyFeature(b2), move: moveFeature(b2) }),
    ...((change('writeFiles') || change('deleteFiles')) && { delete: deleteFeature(b2) }),
    ...(change('listBuckets', 'writeBuckets') && { lifecycle: lifecycleFeature(b2) }),
    ...(can('readBucketEncryption') && change('writeBucketEncryption') && { encryption: encryptionFeature(b2) }),
  } satisfies SessionFeatures
}

/** Keys for a single bucket start there. */
function home({ client }: B2Services): PathRef {
  const { buckets } = client.authorization
  const name = buckets?.length === 1 ? buckets[0]!.name : undefined
  return name === undefined ? ROOT : { path: '/' + name, type: 'volume' }
}
