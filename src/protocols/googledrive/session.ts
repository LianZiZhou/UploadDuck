import type { SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { ROOT } from '../../core/util/paths.ts'
import { DriveApi, FILES, needsConsent } from './api.ts'
import { list, search, stat } from './browse.ts'
import { acquireCache, releaseCache } from './cache.ts'
import { copying, deletion, mkdir, moving } from './change.ts'
import { checksum, metadata, quota, share, timestamps, urls } from './extras.ts'
import { DriveReader } from './read.ts'
import { DriveTree } from './tree.ts'
import { FILE_FIELDS } from './types.ts'
import type { About, DriveFile } from './types.ts'
import { multipart, write } from './upload.ts'
import { versioning } from './versions.ts'

export class GoogleDriveSession extends BaseSession {
  #api: DriveApi | undefined
  #features: SessionFeatures | undefined
  /** Id of My Drive, by which the shared cache is known. */
  #account: string | undefined

  override get concurrent(): boolean { return true }
  get features(): SessionFeatures {
    if (!this.#features) throw new BackendError('connection-lost', 'Not connected to Google Drive')
    return this.#features
  }

  protected async open(signal?: AbortSignal): Promise<void> {
    const api = this.#api = new DriveApi(this.host, this.descriptor, this.context)
    const enter = () => Promise.all([
      api.json<DriveFile>({ url: `${FILES}/root`, query: { fields: FILE_FIELDS, supportsAllDrives: true }, ...(signal && { signal }) }),
      this.#user(api, signal),
    ])
    await api.login(signal)
    const [root, user] = await enter().catch(async (e: unknown) => {
      // The saved token was revoked, or the user has not granted access to Drive with it.
      if (!needsConsent(toBackendError(e))) throw e
      await api.login(signal, true)
      return enter()
    })
    this.#account = root.id
    const cache = acquireCache(root.id)
    api.resourceKeys = cache.resourceKeys
    cache.keep(root)
    this.#features = this.#build(new DriveTree(api, cache, this.context.options, root))
    await this.context.login.succeeded(this.host, this.descriptor, { ...(user && { username: user }), ...(api.tokens && { oauth: api.tokens }) })
  }

  protected async shutdown(): Promise<void> {
    this.#api?.close()
    if (this.#account !== undefined) releaseCache(this.#account)
    this.#account = undefined
  }

  async ping(signal?: AbortSignal): Promise<void> { if (this.#api) await this.#user(this.#api, signal) }

  async #user(api: DriveApi, signal?: AbortSignal): Promise<string | undefined> {
    return (await api.json<About>({ url: '/drive/v3/about', query: { fields: 'user(emailAddress)' }, ...(signal && { signal }) })).user?.emailAddress
  }

  #build(tree: DriveTree): SessionFeatures {
    const reader = new DriveReader(tree, this.context.login, this.host, this.descriptor)
    return {
      home: async () => ROOT,
      list: (directory, options) => list(tree, directory, options),
      stat: (path, options) => stat(tree, path, options),
      read: (file, options) => reader.read(file, options),
      checksum: (file, algorithm, options) => checksum(tree, file, algorithm, options),
      versioning: versioning(tree),
      search: (directory, query, options) => search(tree, directory, query, options),
      quota: options => quota(tree, options),
      urls,
      ...(!this.host.readOnly && {
        write: (file, source, options) => write(tree, file, source, options),
        multipart: multipart(tree),
        mkdir: (directory, options) => mkdir(tree, directory, options),
        move: moving(tree),
        copy: copying(tree),
        delete: deletion(tree),
        timestamps: timestamps(tree),
        metadata: metadata(tree),
        share: share(tree),
      } satisfies Partial<SessionFeatures>),
    }
  }
}
