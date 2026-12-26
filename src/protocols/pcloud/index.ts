import type { CopyFeature, DeleteFeature, MoveFeature, PathRef, ProtocolModule, SessionFeatures, TimestampFeature, WriteOptions } from '../../core/contracts/index.ts'
import type { Readable } from 'node:stream'
import { BackendError, isCanceled } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { isRoot, ROOT } from '../../core/util/paths.ts'
import { PCloudApi } from './api.ts'
import type { Params } from './api.ts'
import { descriptors, REGIONS } from './descriptor.ts'
import { checksum, copy, deletion, list, mkdir, move, read, search, setTimes, stat, versioning } from './files.ts'
import type { Account } from './login.ts'
import { logIn, readAccount, useAccessToken } from './login.ts'
import { share } from './share.ts'
import { multipart, write } from './upload.ts'

class PCloudSession extends BaseSession {
  #api = this.#createApi()
  #features = this.#createFeatures(false, false)

  override get concurrent(): boolean { return true }
  get features(): SessionFeatures { return this.#features }

  #createApi(): PCloudApi { return new PCloudApi(this.context, this.host.hostname || REGIONS[0]!) }

  protected async open(signal?: AbortSignal): Promise<void> {
    this.#api = this.#createApi() // a closed client cannot be used again
    const stored = await this.context.login.stored(this.host, this.descriptor)
    if (stored.password || (stored.username && !stored.oauth)) {
      await this.#passwordLogin(signal)
      this.#features = this.#createFeatures(true, true)
    } else {
      await this.#browserLogin(signal)
      this.#features = this.#createFeatures(...await Promise.all([this.#allowed('trash_list', { nofiles: 1 }, signal), this.#allowed('listrevisions', {}, signal)]))
    }
  }

  async #passwordLogin(signal?: AbortSignal): Promise<void> {
    const { host, descriptor, context } = this
    await this.authenticate({
      title: 'Log in to pCloud', reason: 'Enter the password, or remove the user name from the bookmark to log in with the browser.',
      fields: { username: { label: 'E-mail address' }, password: { label: 'Password', secret: true }, save: true },
    }, c => Boolean(c.username && c.password), async c => { await logIn(this.#api, host, descriptor, context, c, signal) })
  }

  /** OAuth tokens of pCloud neither expire nor can they be renewed, only revoked. */
  async #browserLogin(signal?: AbortSignal): Promise<void> {
    const { host, descriptor } = this, { oauth, login } = this.context, config = descriptor.oauth!
    let tokens = await oauth.authorize(host, descriptor, config, { ...(signal && { signal }) })
    let account: Account
    try { account = await useAccessToken(this.#api, host, tokens.accessToken, signal) } catch (e) {
      if (!(e instanceof BackendError) || (e.code !== 'expired-token' && e.code !== 'login-failure')) throw e
      tokens = await oauth.refresh(host, descriptor, config, tokens, signal)
      account = await useAccessToken(this.#api, host, tokens.accessToken, signal)
    }
    await login.succeeded(host, descriptor, { ...(account.email && { username: account.email }), oauth: tokens })
  }

  /** Whether an application may use a method. A complaint about missing parameters means yes. */
  async #allowed(method: string, params: Params, signal?: AbortSignal): Promise<boolean> {
    try { await this.#api.call(method, params, { signal, retries: 0 }); return true } catch (e) {
      if (isCanceled(e)) throw e
      return (e as BackendError).code === 'invalid-argument'
    }
  }

  /** Session tokens are revoked. OAuth tokens stay valid for the next connection. */
  protected async shutdown(): Promise<void> {
    const api = this.#api
    try { if (api.token?.kind === 'session') await api.call('logout', {}, { retries: 0, timeout: 3000 }) } finally {
      api.token = undefined
      api.http.close()
    }
  }

  async ping(signal?: AbortSignal): Promise<void> { await readAccount(this.#api, signal) }

  #createFeatures(trash: boolean, revisions: boolean): SessionFeatures {
    const api = this.#api
    const movable = (source: PathRef, target: PathRef) => !isRoot(source) && !isRoot(target)
    return {
      home: async () => ROOT,
      list: (directory, options) => list(api, directory, options),
      stat: (ref, options) => stat(api, ref, options),
      read: (file, options) => read(api, file, options),
      checksum: (file, algorithm, options) => checksum(api, file, algorithm, options),
      search: (directory, query, options) => search(api, directory, query, options),
      quota: async options => {
        const { quota, usedquota } = await readAccount(api, options?.signal)
        return { used: usedquota, available: Math.max(0, quota - usedquota) }
      },
      ...(!this.host.readOnly && {
        write: (file: PathRef, source: Readable, options: WriteOptions) => write(api, file, source, options),
        mkdir: (directory, options) => mkdir(api, directory, options),
        move: { supported: (s, t) => movable(s, t) && s.versionId === undefined, recursive: true, run: (s, t, o) => move(api, s, t, o) } satisfies MoveFeature,
        copy: { supported: movable, recursive: true, run: (s, t, o) => copy(api, s, t, o) } satisfies CopyFeature,
        delete: deletion(api, trash) satisfies DeleteFeature,
        timestamps: { set: (item, times, options) => setTimes(api, item, times, options) } satisfies TimestampFeature,
        multipart: multipart(api),
        share: share(api),
      } satisfies Partial<SessionFeatures>),
      ...(revisions && { versioning: versioning(api, this.host.readOnly) }),
    }
  }
}

export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: false,
  createSession: (host, descriptor, context) => new PCloudSession(host, descriptor, context),
}
