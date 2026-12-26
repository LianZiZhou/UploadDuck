import type { Credentials, Host, OpOptions, PathRef, ProtocolDescriptor, RemoteItem, SessionFeatures, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import { BaseSession } from '../../core/session/base.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { cloudFilesCdn } from '../cdn/rackspace.ts'
import type { CdnProvider } from '../cdn/types.ts'
import { list, read, stat } from './browse.ts'
import { readCapabilities } from './capabilities.ts'
import { identityError, storageError } from './errors.ts'
import { mkdir } from './folders.ts'
import { contentMd5 } from './headers.ts'
import { discoverIdentity, identityFor, login } from './identity.ts'
import type { Access, Endpoint, Identity, Project } from './identity.ts'
import { remove, transfer, transferSupported } from './modify.ts'
import { createAcl, createLocation, createMetadata, createStorageClass, quota } from './settings.ts'
import { signedUrls } from './signed.ts'
import { SwiftStore } from './store.ts'
import { createMultipart, write } from './upload.ts'
import { createVersioning } from './versions.ts'

/** Tokens are renewed this long before they expire. */
const RENEW_BEFORE = 60_000
/** Tokens younger than this are not renewed ahead of time, whatever a wrong clock or a cached token suggests. */
const MIN_AGE = 5 * 60_000

/** Users who agreed to send the password without encryption, by server. One answer serves all connections of a transfer. */
const consents = new Map<string, Promise<boolean>>()

export class SwiftSession extends BaseSession {
  #identity: HttpClient | undefined
  #storage: HttpClient | undefined
  #store: SwiftStore | undefined
  #cdn: CdnProvider | undefined
  #features: SessionFeatures | undefined
  #access: Access | undefined
  /** Logs in again with the credentials of this session. */
  #login: (() => Promise<Access>) | undefined
  #renewal: Promise<void> | undefined
  #issuedAt = 0
  /** The server has rejected the current token. */
  #expired = false
  /** Token that a request was sent with. */
  readonly #sent = new WeakMap<URL, string>()
  /** Servers that may see the token. */
  readonly #trusted = new Set<string>()

  override get concurrent(): boolean { return true }
  get features(): SessionFeatures {
    if (!this.#features) throw new BackendError('connection-lost', 'Not connected')
    return this.#features
  }

  protected async open(signal?: AbortSignal): Promise<void> {
    const { host, descriptor, context } = this
    const name = host.hostname.includes(':') && !host.hostname.startsWith('[') ? `[${host.hostname}]` : host.hostname
    const address = new URL(`${descriptor.secure ? 'https' : 'http'}://${name}:${host.port}`)
    const http = this.#identity = new HttpClient({ context, baseUrl: address.origin, mapError: identityError })
    const rackspace = isRackspace(host, descriptor)
    const identity = descriptor.context ? identityFor(descriptor.context, rackspace) : await discoverIdentity(http, rackspace, signal)
    await this.#authenticate(http, identity, address, signal)
    const storage = this.#storage = new HttpClient({
      context, mapError: storageError,
      authorize: async request => {
        if (!this.#trusted.has(request.url.origin)) return
        const token = await this.#token()
        request.headers['x-auth-token'] = token
        this.#sent.set(request.url, token)
      },
      onUnauthorized: async response => {
        const sent = this.#sent.get(response.url)
        if (sent === undefined) return false
        if (sent === this.#access?.token) this.#expired = true
        await this.#token()
        return true
      },
    })
    const endpoints = await this.#endpoints()
    for (const url of endpoints.flatMap(e => [e.storageUrl, e.cdnUrl ?? e.storageUrl])) this.#trusted.add(new URL(url).origin)
    const regions = await Promise.all(endpoints.map(async e => ({ ...e, capabilities: await readCapabilities(storage, e.storageUrl, signal) })))
    this.#store = new SwiftStore(storage, regions)
    this.#features = this.#createFeatures(this.#store)
  }

  protected async shutdown(): Promise<void> {
    this.#cdn?.close()
    this.#storage?.close()
    this.#identity?.close()
    this.#login = this.#access = undefined
  }

  async ping(signal?: AbortSignal): Promise<void> {
    if (!this.#store) throw new BackendError('connection-lost', 'Not connected')
    // Users with access to single containers must not look at the account; any answer proves the connection.
    await this.#store.send({ region: this.#store.regions[0]! }, { method: 'HEAD', allow: [403, 404], ...(signal && { signal }) })
  }

  // ---- login

  async #authenticate(http: HttpClient, identity: Identity, address: URL, signal?: AbortSignal): Promise<void> {
    const { host, descriptor, context } = this
    const title = `Log in to ${host.hostname}`
    await this.authenticate({
      title,
      fields: {
        username: { label: descriptor.usernamePlaceholder ?? 'Username' }, password: { label: descriptor.passwordPlaceholder ?? 'Password', secret: true }, save: true,
      },
    }, c => !!c.username && !!c.password, async credentials => {
      await this.#requireConsent(address, signal)
      let asked = false
      const choose = async (projects: Project[]) => {
        const answer = await context.login.prompt(host, descriptor, {
          title: 'Provide additional login credentials', reason: 'Choose the project (tenant) to connect to.',
          fields: { username: { label: 'Project', choices: projects.map(p => ({ id: p.id, label: p.name })) } },
        })
        asked = true
        return answer.username ?? ''
      }
      const { access, username } = await login(http, identity, credentials, choose, signal)
      this.#accept(access)
      const again: Credentials = { username, ...(credentials.password !== undefined && { password: credentials.password }) }
      this.#login = async () => (await login(http, identity, again, async () => { throw new BackendError('login-failure', 'The project is no longer available') })).access
      // Saved with the project, so that the question is asked only once.
      if (asked) credentials.username = username
    })
  }

  /** Nothing before this question contains the password. */
  async #requireConsent({ protocol, origin, host }: URL, signal?: AbortSignal): Promise<void> {
    if (protocol === 'https:' || !this.context.options.getBoolean('connection.unsecure.warning', true)) return
    let consent = consents.get(origin)
    if (!consent) {
      const refused = () => { consents.delete(origin) }
      consent = this.context.login.confirm('Unsecured connection', `The password for ${host} will be sent without encryption. Do you want to continue?`, { ok: 'Continue Unencrypted', cancel: 'Disconnect', suppressKey: `connection.unsecure.${this.host.hostname}` })
        .then(agreed => { if (!agreed) refused(); return agreed }, e => { refused(); throw e })
      consents.set(origin, consent)
    }
    if (!await untilAborted(consent, signal)) throw new BackendError('login-canceled')
  }

  #accept(access: Access): void {
    this.#access = access
    this.#issuedAt = Date.now()
    this.#expired = false
  }

  /** Current token; concurrent requests share one renewal. */
  async #token(): Promise<string> {
    if (!this.#access || !this.#login) throw new BackendError('connection-lost', 'Not connected')
    const { expiresAt = Infinity } = this.#access
    const now = Date.now()
    if (this.#expired || expiresAt - RENEW_BEFORE < now && now - this.#issuedAt > MIN_AGE) {
      this.#renewal ??= this.#login().then(access => this.#accept(access)).finally(() => { this.#renewal = undefined })
      await this.#renewal
    }
    return this.#access.token
  }

  /** Endpoints of the bookmark's region, or all of the service catalog. */
  async #endpoints(): Promise<Endpoint[]> {
    const { endpoints } = this.#access!
    const wanted = this.host.region || this.descriptor.region
    const found = wanted ? endpoints.filter(e => e.region === undefined || e.region.toLowerCase() === wanted.toLowerCase()) : endpoints
    if (!found.length) throw new BackendError('invalid-argument', `There is no object storage in the region ${wanted}. Available: ${endpoints.map(e => e.region).join(', ')}`)
    if (!this.descriptor.secure) return found
    const secured = found.map(e => ({ ...e, storageUrl: this.#upgrade(e.storageUrl), ...(e.cdnUrl && { cdnUrl: this.#upgrade(e.cdnUrl) }) }))
    const plain = secured.flatMap(e => [e.storageUrl, e.cdnUrl ?? '']).find(url => url.startsWith('http:'))
    if (plain && !await this.context.login.confirm('Unsecured connection', `The identity service is secure, but files are transferred without encryption to ${new URL(plain).host}.`, { ok: 'Continue Unencrypted', cancel: 'Disconnect', suppressKey: `connection.unsecure.${this.host.hostname}/storage` })) throw new BackendError('login-canceled')
    return secured
  }

  /** Services behind a TLS proxy often report the address without TLS that they see themselves. */
  #upgrade(address: string): string {
    const url = new URL(address)
    if (url.protocol !== 'http:' || url.hostname !== this.host.hostname) return address
    return `https://${url.hostname}:${this.host.port}${url.pathname.replace(/\/+$/, '')}`
  }

  // ---- features

  #createFeatures(store: SwiftStore): SessionFeatures {
    const multipart = createMultipart(store)
    const optional = { multipart, storageClass: createStorageClass(store), location: createLocation(store, this.descriptor.regions), versioning: createVersioning(store), cdn: this.#createCdn(store) }
    const supported = (source: PathRef, target: PathRef) => transferSupported(store, source, target)
    return {
      home: async () => ({ path: '/', type: 'directory' }),
      list: (directory, options) => list(store, directory, options),
      stat: (path, options) => stat(store, path, options),
      read: (file, options) => read(store, file, options),
      write: (file, source, options) => write(store, multipart, file, source, options),
      mkdir: (directory, options) => mkdir(store, directory, options),
      move: { recursive: true, supported, run: (source, target, options) => transfer(store, source, target, true, options) },
      copy: { recursive: true, supported, run: (source, target, options) => transfer(store, source, target, false, options) },
      delete: { recursive: true, run: (items, options) => remove(store, items, options) },
      checksumAlgorithm: 'md5',
      async checksum(file, algorithm = 'md5', { signal } = {}) {
        const response = algorithm === 'md5' ? await store.head(await store.locate(file, signal), signal) : undefined
        const hash = response && contentMd5(response)
        return hash ? { algorithm: 'md5', hash } : undefined
      },
      metadata: createMetadata(store), acl: createAcl(store),
      quota: options => quota(store, options),
      urls: (file, options) => this.#urls(store, file, options),
      ...Object.fromEntries(Object.entries(optional).filter(([, feature]) => feature)),
    }
  }

  #createCdn(store: SwiftStore): CdnProvider | undefined {
    if (!store.regions.some(r => r.cdnUrl)) return undefined
    return this.#cdn = cloudFilesCdn({
      client: store.http,
      async managementUrl(volume, signal) {
        const { region } = await store.locate(volume, signal)
        if (!region.cdnUrl) throw new BackendError('unsupported', `There is no content delivery network in the region ${region.region ?? ''}`.trim(), { path: volume.path })
        return region.cdnUrl
      },
      storageUrl: async volume => (await store.locate(volume)).region.storageUrl,
    })
  }

  async #urls(store: SwiftStore, file: RemoteItem, { signal }: OpOptions = {}): Promise<UrlEntry[]> {
    if (file.path === '/') return []
    const place = await store.locate(file, signal)
    const url = store.url(place)
    const urls: UrlEntry[] = [{ kind: 'provider', url: url + (place.version === undefined ? '' : `?version-id=${encodeURIComponent(place.version)}`), label: url.startsWith('https:') ? 'HTTPS URL' : 'HTTP URL' }]
    if (file.type !== 'file' || file.versionId !== undefined) return urls
    return [...urls, ...this.#cdn?.urls(file) ?? [], ...await signedUrls(store, place, signal)]
  }
}

function isRackspace(host: Host, descriptor: ProtocolDescriptor): boolean {
  return descriptor.vendor?.startsWith('rackspace') === true || /\.api\.rackspacecloud\.com$/i.test(host.hostname)
}
