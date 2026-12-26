import type { ListOptions, PathRef, ProtocolModule, RemoteItem, SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpClient } from '../../core/net/http.ts'
import { BaseSession } from '../../core/session/base.ts'
import { ROOT } from '../../core/util/paths.ts'
import { createClient } from './api.ts'
import type { Account } from './api.ts'
import { browserLogin, oauthConfig, passwordLogin } from './auth.ts'
import type { Authorization } from './auth.ts'
import { descriptors } from './descriptor.ts'
import { KeyRing } from './keys.ts'
import { NodeManager } from './manage.ts'
import { NodeTree } from './nodes.ts'
import { shareFeature } from './shares.ts'
import { Transfers } from './transfer.ts'

/** Release that introduced dates of the original file. */
const TIMESTAMPS = [4, 22]

export class DracoonSession extends BaseSession {
  #http: HttpClient | undefined
  #authorization: Authorization | undefined
  #renewing: Promise<string> | undefined
  #closing = new AbortController()
  #keys: KeyRing | undefined
  #features: SessionFeatures | undefined

  override get concurrent(): boolean { return true }
  get features(): SessionFeatures {
    if (!this.#features) throw new BackendError('connection-lost', 'Not connected')
    return this.#features
  }

  protected async open(signal?: AbortSignal): Promise<void> {
    const { host, descriptor } = this
    this.#closing = new AbortController()
    const scheme = descriptor.secure ? 'https' : 'http'
    const origin = new URL(`${scheme}://${host.hostname.includes(':') ? `[${host.hostname}]` : host.hostname}:${host.port}`).origin
    const http = this.#http = createClient(this.context, {
      baseUrl: `${origin}${descriptor.context ?? ''}/api/v4`,
      headers: { accept: 'application/json, */*', 'x-sds-date-format': 'UTC' },
      authorize: request => { if (this.#authorization) request.headers.authorization = `Bearer ${this.#authorization.token}` },
      onUnauthorized: () => this.#renew(),
    })
    const get = <T>(url: string) => http.json<T>({ url, ...(signal && { signal }) })
    const version = await this.#version(http, signal)

    let account: Account | undefined
    const config = oauthConfig(descriptor, this.context, origin)
    if (descriptor.oauth) {
      const { login } = this.context
      // A known password saves the browser, e.g. on the command line.
      const stored = await login.stored(host, descriptor)
      const byPassword = stored.username && stored.password ? await passwordLogin(http, config, stored, signal).catch(e => {
        if (e instanceof BackendError && (e.code === 'login-failure' || e.code === 'access-denied')) return undefined
        throw e
      }) : undefined
      this.#authorization = byPassword ?? await browserLogin(host, descriptor, this.context, config, signal)
      account = await get<Account>('/user/account')
      await login.succeeded(host, descriptor, byPassword ? stored : { username: account.userName })
    } else {
      const fields = { username: { label: descriptor.usernamePlaceholder ?? 'User name' }, password: { label: 'Password', secret: true }, save: true }
      await this.authenticate({ title: 'Login', fields }, c => Boolean(c.username && c.password), async credentials => {
        this.#authorization = undefined
        this.#authorization = await passwordLogin(http, config, credentials, signal)
        account = await get<Account>('/user/account')
      })
    }
    const user = account!
    const settings = await get<{ useS3Storage?: boolean; cryptoEnabled?: boolean }>('/config/info/general')
    this.context.log.info('Connected to DRACOON', { version: version.join('.'), s3: settings.useS3Storage === true, encryption: settings.cryptoEnabled === true })

    const tree = new NodeTree(http, () => ({ id: user.id, name: user.userName }))
    const keys = this.#keys = new KeyRing(http, host, descriptor, origin, user.userName)
    const transfers = new Transfers(http, tree, keys, { direct: settings.useS3Storage === true, secure: descriptor.secure })
    const manager = new NodeManager(http, tree, keys, user.id)
    this.#features = {
      home: async () => ROOT,
      list: (directory, options) => list(tree, manager, directory, options),
      stat: (path, options) => tree.stat(path, options?.signal),
      read: (file, options) => transfers.read(file, options),
      ranges: async (file, options) => !(await tree.resolve(file, options?.signal)).encrypted,
      write: (file, source, options) => transfers.write(file, source, options),
      multipart: transfers.multipart,
      mkdir: (directory, options) => manager.mkdir(directory, options),
      move: { recursive: true, supported: (source, target) => manager.movable(source, target), run: (source, target, options) => manager.move(source, target, options) },
      copy: { recursive: true, supported: (source, target) => manager.copyable(source, target), run: (source, target, options) => manager.copy(source, target, options) },
      delete: manager.delete,
      ...((version[0]! - TIMESTAMPS[0]! || version[1]! - TIMESTAMPS[1]!) >= 0 && { timestamps: manager.timestamps }),
      metadata: manager.metadata,
      ...(settings.cryptoEnabled && { encryption: manager.encryption }),
      checksum: async (file, algorithm = 'md5', options) => {
        const { checksum } = (await tree.stat(file, options?.signal)).attributes
        return checksum?.algorithm === algorithm ? checksum : undefined
      },
      versioning: manager.versioning,
      search: (directory, query, options) => tree.search(directory, query, options),
      quota: options => manager.quota(options),
      share: shareFeature(http, tree, keys, user, origin),
      urls: async item => item.fileId === undefined || item.versionId !== undefined ? [] : [{ kind: 'web', url: `${origin}/node/${item.fileId}`, label: 'DRACOON Web App' }],
    }
  }

  protected async shutdown(): Promise<void> {
    const keys = this.#keys, http = this.#http
    this.#closing.abort()
    this.#features = undefined
    this.#authorization = undefined
    this.#keys = undefined
    this.#http = undefined
    await keys?.close()
    http?.close()
  }

  async ping(signal?: AbortSignal): Promise<void> {
    if (!this.#http) throw new BackendError('connection-lost', 'Not connected')
    await this.#http.send({ url: '/user/ping', ...(signal && { signal }) })
  }

  /** Also finds out whether there is a DRACOON server at all, before the user has to log in. */
  async #version(http: HttpClient, signal?: AbortSignal): Promise<[number, number]> {
    try {
      const { restApiVersion } = await http.json<{ restApiVersion: string }>({ url: '/public/software/version', noAuth: true, ...(signal && { signal }) })
      const [, major, minor] = /^(\d+)\.(\d+)/.exec(restApiVersion) ?? []
      if (major !== undefined) return [Number(major), Number(minor)]
    } catch (e) {
      if (e instanceof BackendError && !['not-found', 'access-denied', 'login-failure', 'unsupported', 'interoperability'].includes(e.code)) throw e
    }
    throw new BackendError('interoperability', `${this.host.hostname} is not a DRACOON server`)
  }

  /** Requests that fail at the same time share the new token. */
  async #renew(): Promise<boolean> {
    const authorization = this.#authorization
    if (!authorization) return false
    await (this.#renewing ??= authorization.renew(this.#closing.signal).finally(() => { this.#renewing = undefined }))
    return true
  }
}

async function* list(tree: NodeTree, manager: NodeManager, directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const names = new Set<string>()
  for await (const items of tree.list(directory, options)) {
    if (options.versions) for (const item of items) names.add(item.name.toLowerCase())
    yield items
  }
  if (options.versions) yield* manager.deleted(directory, names, options)
}

export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: false,
  createSession: (host, descriptor, context) => new DracoonSession(host, descriptor, context),
}