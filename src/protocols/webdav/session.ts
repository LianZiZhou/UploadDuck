import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream'
import type { Readable } from 'node:stream'
import type {
  Credentials, DeleteFeature, Host, ItemAttributes, ListOptions, LoginPrompt, MkdirOptions, OpOptions, PathRef, ProtocolDescriptor, Quota, ReadOptions,
  RemoteItem, SessionContext, SessionFeatures, TlsOptions, UrlEntry, WriteOptions, WriteResult,
} from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { createInitiator, ticketStatus } from '../../core/kerberos/index.ts'
import type { Initiator } from '../../core/kerberos/index.ts'
import { HttpClient, rangeHeader, redact } from '../../core/net/http.ts'
import type { HeaderMap, HttpRequest, HttpResponse, OutgoingRequest } from '../../core/net/http.ts'
import { child, childrenOf, escapeXml, parseXml, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { BaseSession } from '../../core/session/base.ts'
import { runOnce } from '../../core/util/async.ts'
import { basename, dirname, isDescendant, isFolder, joinPath, makeItem, normalizePath, refOf } from '../../core/util/paths.ts'
import { abortable, CountingStream, emptyStream, readAll } from '../../core/util/streams.ts'
import { HttpAuth } from './auth.ts'
import type { DavAuth } from './auth.ts'
import { changed, interrupted, OnceBody, responseStream, spool } from './body.ts'
import { certificateRequired, loadCertificate } from './certificate.ts'
import { checkMembers, davError, memberError } from './errors.ts'
import { alike, encodeHref, MemberMatcher, parseHref } from './href.ts'
import type { Member } from './href.ts'
import { collect, dav, isCollection, propertyDate, propertyNumber, propertyText, propfindBody, proppatchBody, readMultistatus } from './multistatus.ts'
import type { DavResource, PropertyName, PropertyValue } from './multistatus.ts'
import { NtlmTransport } from './ntlm-transport.ts'
import { splitDomain } from '../../core/net/ntlm.ts'
import { isStorableTime, metadataFeature, modifiedOf, TIMESTAMP_PROPERTIES, timestampFeature } from './properties.ts'
import type { PropertyAccess } from './properties.ts'

/** What the server announced in its answer to OPTIONS. */
export interface DavCapabilities {
  /** Compliance classes of the `DAV` header, lower case, e.g. `2` or `sabredav-partialupdate`. */
  classes: ReadonlySet<string>
  /** Allowed methods; empty when the server gives no credible list. */
  methods: ReadonlySet<string>
  /** `Server` header. */
  server: string
  /** IIS or SharePoint. */
  microsoft: boolean
}

export interface DavUpload {
  /** Default `PUT`. */
  method?: string
  url: URL
  headers?: HeaderMap
  source: Readable
  size?: number
  signal?: AbortSignal
}

interface HeldLock { token: string; /** Epoch ms. */ renewAt: number }

const XML_TYPE = { 'content-type': 'application/xml; charset=utf-8' }
const REDIRECTS = [301, 302, 303, 307, 308]
/** Ways to write the target of MOVE and COPY, in the order in which they are tried. */
const ADDRESSES: ((url: URL) => string)[] = [
  url => url.href,
  // Behind a proxy that ends TLS, Apache httpd takes an address with `https` for another server.
  url => url.href.replace(/^https:/, 'http:'),
  url => url.pathname,
]
/** Answers of servers that do not store parts of a file. */
const NO_RANGES = [400, 405, 415, 416, 501]
/** Uploads up to this size are kept in memory, so that they can be repeated after a challenge or a redirect. */
const REPEATABLE_SIZE = 128 * 1024
/** Questions the user has agreed to. Transfers open further sessions, which must not ask again. */
const agreed = new Set<string>()
/** Bookmarks whose user has no certificate to offer. */
const declined = new Set<string>()
/** Addresses whose encoded form cannot be derived from the decoded one, for all sessions: names in a legacy character set. */
const rawPaths = new Map<string, string>()

const withSignal = (signal?: AbortSignal): { signal?: AbortSignal } => signal ? { signal } : {}
const unquote = (etag: string): string => etag.replace(/"/g, '')
/** Stops waiting on abort; the work itself goes on. */
function detached<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const stop = () => reject(new BackendError('canceled'))
    if (signal.aborted) stop()
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/**
 * WebDAV over HTTP/1.1 (RFC 4918). Protocols built on WebDAV extend it: `protected` members without `#` are stable
 * extension points. Session paths start at `basePath` on the server; `serverPath` is the only place that translates them.
 */
export class WebDavSession extends BaseSession {
  #origin: URL
  #credentials: Credentials = {}
  #auth: DavAuth | undefined
  #client: HttpClient | undefined
  #ntlm: NtlmTransport | undefined
  #certificate: Pick<TlsOptions, 'pfx' | 'passphrase'> = {}
  #loggedIn = false
  /** The Kerberos ticket is of no use for this server. */
  #ticketRefused = false
  /** Ends the wait for a KDC during the login. */
  #loginSignal: AbortSignal | undefined
  #closed = false
  #capabilities: DavCapabilities = { classes: new Set(), methods: new Set(), server: '', microsoft: false }
  #features: SessionFeatures | undefined
  #quota = false
  /** The server chokes on lists of property names. */
  #allProperties = false
  #expectContinue: boolean
  /** Whether `Content-Range` works for uploads, once asked for. */
  #appendable: Promise<boolean> | undefined
  /** Index in `ADDRESSES` of the form the server accepts, once known. */
  #address: number | undefined
  readonly #locks = new Map<string, HeldLock>()

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    const name = host.hostname.includes(':') && !host.hostname.startsWith('[') ? `[${host.hostname}]` : host.hostname
    try { this.#origin = new URL(`${descriptor.secure ? 'https' : 'http'}://${name}:${host.port}`) } catch (e) { throw new BackendError('invalid-argument', `"${host.hostname}" is not a valid server name`, { cause: e }) }
    this.#expectContinue = context.options.getBoolean('webdav.expect-continue', true)
  }

  override get concurrent(): boolean { return true }
  get features(): SessionFeatures { return this.#features ??= this.buildFeatures() }

  // ---- extension points: addresses

  /** Scheme, host and port in use; differs from the bookmark when the server redirected the login. */
  protected get origin(): string { return this.#origin.origin }
  /** Decoded server path that corresponds to `/` of the session. */
  protected get basePath(): string { return normalizePath(this.descriptor.context ?? '/') }
  /** Session path that is probed when connecting. Only this folder is certain to speak WebDAV. */
  protected get startPath(): string { return normalizePath(this.host.defaultPath ?? this.descriptor.defaultPath ?? '/') }
  /** Translates a session path to a decoded server path. */
  protected serverPath(path: string): string {
    const base = this.basePath
    return base === '/' ? path : path === '/' ? base : base + path
  }
  /** Address of an item. Folders end with a slash. */
  protected urlFor(ref: PathRef): URL {
    return this.#urlOf(this.serverPath(ref.path), isFolder(ref))
  }

  // ---- extension points: login

  /** Credentials of the current login. */
  protected get credentials(): Credentials { return this.#credentials }
  protected get capabilities(): DavCapabilities { return this.#capabilities }
  protected get loginPrompt(): Omit<LoginPrompt, 'reason'> {
    return {
      title: `Log in to ${this.host.hostname}`,
      fields: { username: { label: 'Username' }, password: { label: 'Password', secret: true }, anonymous: this.descriptor.anonymousConfigurable, certificate: this.descriptor.certificateConfigurable, save: true },
    }
  }
  /** Obtains credentials and calls `start` with them until the server accepts. Replace it for other kinds of login. */
  protected async login(signal?: AbortSignal): Promise<void> {
    // Without a user name the server is asked first: it may not require a login at all.
    const complete = (c: Credentials) => c.anonymous === true || !c.username || c.password !== undefined
    const encoding = this.context.options.getString('http.credentials.encoding', 'UTF-8')
    if (await this.#loginWithTicket(encoding, signal)) return
    await this.authenticate(this.loginPrompt, complete, async c => {
      try {
        await this.start(c, this.createAuth(c, encoding), signal).catch((e: unknown) => {
          if (toBackendError(e).code !== 'login-failure' || !(this.#auth instanceof HttpAuth) || !this.#auth.usesTicket) throw e
          // The server has not seen the password yet.
          this.#ticketRefused = true
          return this.start(c, this.createAuth(c, encoding), signal)
        })
      } catch (e) {
        if (toBackendError(e).code !== 'login-failure' || c.anonymous || !/[^\x00-\x7f]/.test(`${c.username}${c.password}`)) throw e
        // Few servers tell which character set they expect.
        await this.start(c, this.createAuth(c, /^utf-?8$/i.test(encoding) ? 'ISO-8859-1' : 'UTF-8'), signal)
      }
    })
  }
  /** Asks the server before the user when there is a ticket but no saved password. Nothing that is saved gets lost if it fails. */
  async #loginWithTicket(encoding: string, signal?: AbortSignal): Promise<boolean> {
    const { login } = this.context
    if (!await this.#hasTicket(this.host.hostname)) return false
    const credentials = await login.stored(this.host, this.descriptor)
    if (credentials.anonymous || credentials.password !== undefined) return false
    try { await this.start(credentials, this.createAuth(credentials, encoding), signal) } catch (e) {
      if (toBackendError(e).code !== 'login-failure') throw e
      this.#ticketRefused = true
      return false
    }
    await login.succeeded(this.host, this.descriptor, credentials)
    return true
  }
  async #hasTicket(hostname: string): Promise<boolean> {
    return !this.#ticketRefused && this.context.options.getBoolean('webdav.negotiate.enable', true) && (await ticketStatus(`HTTP@${hostname}`, { log: this.context.log })).usable
  }
  async #kerberos(hostname: string): Promise<Initiator | undefined> {
    if (!await this.#hasTicket(hostname)) return undefined
    const { log, transcript } = this.context
    try {
      const initiator = await createInitiator(`HTTP@${hostname}`, { log, spnego: true, ...(!this.#loggedIn && withSignal(this.#loginSignal)) })
      if (!this.#loggedIn) transcript('info', `Trying the Kerberos ticket of ${initiator.user}`)
      return initiator
    } catch (e) {
      // Other methods may be possible for the login, but not in the middle of a session.
      if (this.#loggedIn || isCanceled(e)) throw e
      transcript('info', toBackendError(e).message)
      return undefined
    }
  }
  protected createAuth(credentials: Credentials, encoding: string): DavAuth {
    const { options } = this.context
    return new HttpAuth(credentials, {
      // A password in the clear is only sent to servers that ask for it.
      preemptive: options.getBoolean('webdav.basic.preemptive', this.#origin.protocol === 'https:'),
      encoding,
      confirmInsecure: () => this.#confirmInsecure(),
      ...(!credentials.anonymous && { kerberos: hostname => this.#kerberos(hostname) }),
    })
  }
  /** Begins a connection with the given login and verifies it with `probe`. */
  protected async start(credentials: Credentials, auth: DavAuth, signal?: AbortSignal): Promise<void> {
    this.#release()
    this.#credentials = credentials
    this.#auth = auth
    this.#loggedIn = false
    this.#loginSignal = signal
    for (;;) {
      await this.#loadCertificate(credentials)
      try { await this.probe(signal); break } catch (e) {
        const err = toBackendError(e)
        if (!certificateRequired(err) || !this.descriptor.certificateConfigurable || credentials.clientCertificate || declined.has(this.host.uuid)) throw err
        const answer = await this.context.login.prompt(this.host, this.descriptor, { title: 'Client certificate', reason: 'The server requires a certificate for authentication.', fields: { certificate: true, save: true } })
          .catch(e => { if (toBackendError(e).code !== 'login-canceled') throw e })
        if (!answer?.clientCertificate) { declined.add(this.host.uuid); throw err }
        credentials.clientCertificate = answer.clientCertificate
        if (answer.clientCertificatePassphrase !== undefined) credentials.clientCertificatePassphrase = answer.clientCertificatePassphrase
        this.#release()
      }
    }
    this.#loggedIn = true
  }
  /** Checks address and login. A missing or forbidden start folder is left to the listing. */
  protected async probe(signal?: AbortSignal): Promise<void> {
    const names = [dav('resourcetype'), dav('quota-available-bytes'), dav('quota-used-bytes')]
    let url = this.urlFor({ path: this.startPath, type: 'directory' })
    for (let hops = 0; hops < 10; hops++) {
      let response: HttpResponse
      try {
        response = await this.request({
          method: 'PROPFIND', url, headers: { ...XML_TYPE, depth: '0' }, body: propfindBody(names), redirect: 'manual', allow: [...REDIRECTS, 403, 404, 405, 501], ...withSignal(signal),
        })
      } catch (e) {
        if (toBackendError(e).status === 400) return
        throw e
      }
      const location = response.header('location')
      if (REDIRECTS.includes(response.status) && location) {
        await response.discard()
        try { url = new URL(location, url) } catch (e) { throw new BackendError('interoperability', 'The server redirects to an invalid address', { cause: e }) }
        await this.#follow(url)
        continue
      }
      if (response.status === 207) {
        const [resource] = await collect(readMultistatus(response, signal))
        this.#quota = resource !== undefined && names.slice(1).some(n => propertyNumber(resource, n) !== undefined)
        return
      }
      await response.discard()
      if (response.status === 403 || response.status === 404) return
      throw new BackendError('unsupported', `The server does not support WebDAV at ${this.startPath}. Check the path of the bookmark.`, { status: response.status })
    }
    throw new BackendError('interoperability', 'Too many redirects')
  }
  /** Adds authentication to a request. Not called for addresses outside of the server. */
  protected async authorize(request: OutgoingRequest): Promise<void> { await this.#auth?.authorize(request) }
  /** Handles a 401 answer; true repeats the request. */
  protected async onUnauthorized(response: HttpResponse): Promise<boolean> { return await this.#auth?.challenge(response) ?? false }
  /** Maps an error response. `super.mapError` understands DAV conditions and SabreDAV messages. */
  protected mapError(response: HttpResponse, body: Buffer): BackendError | undefined {
    const { pathname } = response.url
    // Some servers put tokens into the addresses of uploads.
    const path = redact(parseHref(pathname, response.url).path)
    if (response.status !== 401) return davError(response, body, { path })
    // Some servers answer 401 instead of 403 to users without permission.
    if (this.#loggedIn) return new BackendError('access-denied', 'The server denied access to this item', { path, status: 401 })
    const { username, password, anonymous } = this.#credentials
    return new BackendError('login-failure', username && password !== undefined && !anonymous ? 'The server rejected the user name or password.' : 'The server requires a user name and password.', { status: 401 })
  }

  // ---- extension points: items

  /** Properties requested for listings and `stat`. */
  protected get listProperties(): PropertyName[] {
    return [...['resourcetype', 'getcontentlength', 'creationdate', 'getetag', 'getcontenttype'].map(dav), ...TIMESTAMP_PROPERTIES]
  }
  /** Builds the item for `path` from its properties. */
  protected toItem(resource: DavResource, path: string): RemoteItem {
    const folder = isCollection(resource)
    const attributes: ItemAttributes = {}
    const size = folder ? undefined : propertyNumber(resource, dav('getcontentlength'))
    const modified = modifiedOf(resource, this.#capabilities.microsoft)
    const created = propertyDate(resource, dav('creationdate'))
    const etag = propertyText(resource, dav('getetag'))
    const contentType = folder ? undefined : propertyText(resource, dav('getcontenttype'))
    if (size !== undefined) attributes.size = size
    if (modified !== undefined) attributes.modified = modified
    if (created !== undefined) attributes.created = created
    if (etag !== undefined) attributes.etag = unquote(etag)
    if (contentType !== undefined) attributes.contentType = contentType
    return makeItem(path, folder ? 'directory' : 'file', attributes)
  }
  /** Extra headers of a PUT. */
  protected uploadHeaders(_file: PathRef, options: WriteOptions): HeaderMap {
    const { contentType, modified } = options
    const { server, methods } = this.#capabilities
    return {
      'content-type': contentType,
      // SabreDAV servers, Nextcloud and others take the date from this header, the DAV module of nginx from `Date`.
      ...(modified !== undefined && isStorableTime(modified) && { 'x-oc-mtime': Math.floor(modified / 1000) }),
      ...(modified !== undefined && /nginx/i.test(server) && methods.size > 0 && !methods.has('PROPPATCH') && { date: new Date(modified).toUTCString() }),
    }
  }
  /** Result of a PUT. `response` provides its headers. */
  protected toWriteResult(file: PathRef, response: HttpResponse, options: WriteOptions): WriteResult {
    const etag = response.header('etag')
    const dated = options.modified !== undefined && response.header('x-oc-mtime')?.toLowerCase() === 'accepted'
    return {
      ref: { ...refOf(file), type: 'file' },
      attributes: { ...(options.size !== undefined && { size: options.size }), ...(etag && { etag: unquote(etag) }), ...(dated && { modified: options.modified! }) },
    }
  }
  /** Assembled once per connection, after `detect`. Spread `super.buildFeatures()` to add, replace or remove features. */
  protected buildFeatures(): SessionFeatures {
    const { classes, methods } = this.#capabilities
    const allowed = (method: string) => methods.size === 0 || methods.has(method)
    const features: SessionFeatures = {
      home: async () => ({ path: '/', type: 'directory' }),
      list: (directory, options) => this.list(directory, options),
      stat: (ref, options) => this.stat(ref, options),
      read: (file, options) => this.read(file, options),
      urls: async file => this.urls(file),
      ...(this.#quota && { quota: options => this.quota(options) }),
    }
    if (this.host.readOnly) return features
    const access: PropertyAccess = { lookup: (ref, names, signal) => this.lookup(ref, names, signal), patch: (ref, set, remove, signal) => this.proppatch(ref, set, remove, signal) }
    return {
      ...features,
      write: (file, source, options) => this.write(file, source, options),
      mkdir: (directory, options) => this.mkdir(directory, options),
      delete: { recursive: true, run: (items, options) => this.remove(items, options) },
      ...(allowed('MOVE') && { move: { recursive: true, supported: (s, t) => this.transferable(s, t), run: (s, t, o) => this.transfer('MOVE', s, t, o) } }),
      ...(allowed('COPY') && { copy: { recursive: true, supported: (s, t) => this.transferable(s, t), run: (s, t, o) => this.transfer('COPY', s, t, o) } }),
      ...(allowed('PROPPATCH') && { timestamps: timestampFeature(access, () => this.#capabilities.microsoft), metadata: metadataFeature(access) }),
      ...(classes.has('2') && allowed('LOCK') && { lock: { lock: (file, options) => this.lock(file, options), unlock: (file, token, options) => this.unlock(file, token, options) } }),
    }
  }

  // ---- helpers for subclasses

  /** Sends a request with the login of this session. `url` is absolute or an encoded path on the server. */
  protected async request(request: HttpRequest): Promise<HttpResponse> {
    if (this.#closed) throw new BackendError('connection-lost', 'The session is closed')
    let url: URL
    try { url = new URL(request.url, this.#origin) } catch (e) { throw new BackendError('interoperability', 'Invalid address', { cause: e }) }
    const resolved = { ...request, url }
    if (!this.#ntlm) {
      this.#client ??= new HttpClient({ ...this.#clientOptions(), onUnauthorized: async r => this.#trusted(r.url) && await this.onUnauthorized(r) })
      try {
        const response = await this.#client.request(resolved)
        try { this.#auth?.verify?.(response) } catch (e) { response.body.destroy(); throw e }
        if (response.ok) this.#auth?.accepted?.(response)
        return response
      } catch (e) {
        const scheme = this.#auth instanceof HttpAuth && this.#auth.ntlm
        if (!scheme || toBackendError(e).status !== 401) throw e
        const { options } = this.context
        const { username = '', password = '' } = this.#credentials
        const environment = options.getBoolean('webdav.ntlm.environment', false) ? process.env : {}
        this.#ntlm ??= new NtlmTransport({
          ...this.#clientOptions(), scheme, trusted: u => this.#trusted(u),
          login: {
            ...splitDomain(username, options.get('webdav.ntlm.domain') || environment.USERDOMAIN || ''), password,
            workstation: options.get('webdav.ntlm.workstation') || environment.COMPUTERNAME || '',
          },
        })
      }
    }
    return this.#ntlm.request(resolved)
  }
  /** For requests whose answer has no interesting content. */
  protected async send(request: HttpRequest): Promise<HttpResponse> {
    const response = await this.request(request)
    await response.discard()
    return response
  }
  /**
   * PROPFIND on any address. Yields resources as they arrive; with depth 1 the folder itself is among them.
   * Without `properties` the server returns all it has, custom ones included.
   */
  protected async *propfind(url: URL, options: { depth: 0 | 1 | 'infinity'; properties?: PropertyName[]; headers?: HeaderMap; signal?: AbortSignal }): AsyncGenerator<DavResource[]> {
    const { depth, properties, headers, signal } = options
    const send = (names?: PropertyName[]) => this.request({
      method: 'PROPFIND', url, headers: { ...XML_TYPE, ...headers, depth: String(depth) }, body: propfindBody(names), ...withSignal(signal), ...(names && { allow: [400] }),
    })
    let response = await send(this.#allProperties ? undefined : properties)
    if (response.status === 400) {
      await response.discard()
      response = await send()
      this.#allProperties = true
    }
    yield* readMultistatus(response, signal)
  }
  /** Properties of one item, or `not-found`. */
  protected async lookup(ref: PathRef, properties: PropertyName[] | undefined, signal?: AbortSignal): Promise<DavResource> {
    let found: DavResource | undefined
    // Read to the end: stopping early would cost the connection.
    for await (const [resource] of this.propfind(this.urlFor(ref), { depth: 0, ...(properties && { properties }), ...withSignal(signal) })) found ??= resource
    if (!found) throw new BackendError('not-found', undefined, { path: ref.path })
    if (found.status !== undefined && found.status >= 400) throw memberError(found.status, ref.path, { path: ref.path })
    return found
  }
  /** Changes properties. Resolves with those the server refused; nothing is changed then. */
  protected async proppatch(ref: PathRef, set: PropertyValue[], remove: PropertyName[] = [], signal?: AbortSignal): Promise<(PropertyName & { status: number })[]> {
    const response = await this.request({ method: 'PROPPATCH', url: this.urlFor(ref), headers: { ...XML_TYPE, ...this.#itemLock(ref) }, body: proppatchBody(set, remove), ...withSignal(signal) })
    if (response.status !== 207) { await response.discard(); return [] }
    const resources = await collect(readMultistatus(response, signal))
    await checkMembers([resources], { path: ref.path })
    const failed = resources.flatMap(r => r.failed)
    const answered = resources.flatMap(r => [...r.properties, ...r.failed])
    // Apache Tomcat only stores the last property of each namespace, and only mentions that one.
    const isMissing = (p: PropertyName) => !answered.some(a => a.name === p.name && (a.ns === p.ns || a.ns === ''))
    if (!failed.length && set.length + remove.length > 1) {
      for (const p of set.filter(isMissing)) failed.push(...await this.proppatch(ref, [p], [], signal))
      for (const p of remove.filter(isMissing)) failed.push(...await this.proppatch(ref, [], [p], signal))
    }
    // 424 marks properties that were only skipped because of the others.
    return failed.sort((a, b) => Number(a.status === 424) - Number(b.status === 424))
  }
  /** Uploads a stream. The answer is complete; its headers can be inspected. */
  protected async upload({ method = 'PUT', url, headers, source, size, signal }: DavUpload): Promise<HttpResponse> {
    const content = abortable(source, signal)
    // They may fail before anybody reads them, who then still gets the error.
    for (const stream of [source, content]) stream.on('error', () => {})
    let spooled: Awaited<ReturnType<typeof spool>> | undefined
    try {
      const small = size !== undefined && size <= REPEATABLE_SIZE ? await readAll(content).catch(e => { throw toBackendError(e) }) : undefined
      if (small && small.length !== size) throw changed()
      if (!small && this.#auth?.hashesBody) spooled = await spool(content, signal)
      const length = size ?? spooled?.size
      const body = new OnceBody(content)
      const attempt = async () => {
        const sent = Date.now()
        const response = await this.send({
          // Small files are repeated anyway, and some servers ignore the header, which costs three seconds.
          method, url, ...(headers && { headers }), body: small ?? spooled?.open ?? body.open, expectContinue: !small && this.#expectContinue, retries: 0,
          ...(length !== undefined && { contentLength: length }), ...withSignal(signal),
        })
        // The client starts after three seconds without an answer. Servers that ignore the header are not asked again.
        if (body.startedAt !== undefined && body.startedAt - sent > 2500) this.#expectContinue = false
        return response
      }
      for (let retried = false; ; retried = true) {
        try { return await attempt() } catch (e) {
          if (body.exhausted) throw interrupted()
          const err = toBackendError(e)
          if (err.status === 417) this.#expectContinue = false
          // An idle connection may be closed by the server just when it is used again.
          else if (err.code !== 'connection-lost') throw err
          if (retried || body.startedAt !== undefined) throw err
        }
      }
    } finally {
      content.destroy()
      source.destroy()
      await spooled?.remove()
    }
  }
  /** Sends a change that must not simply be repeated. `check` finds out whether the server has carried it out without us getting the answer. */
  async #change(request: HttpRequest, check: () => Promise<boolean>, retries = this.context.options.getNumber('connection.retry', 1)): Promise<void> {
    const response = await runOnce<HttpResponse | 'done'>(() => this.request({ ...request, retries: 0 }), async () => await check() ? 'done' : undefined, {
      retries, ...withSignal(request.signal),
    })
    if (response === 'done') return
    // 207 lists what could not be processed.
    if (response.status === 207) await checkMembers(readMultistatus(response, request.signal), { path: parseHref(response.url.pathname, response.url).path })
    else await response.discard()
  }
  async #exists(ref: PathRef, signal?: AbortSignal): Promise<boolean> {
    try { await this.stat(ref, withSignal(signal)); return true } catch (e) {
      if (toBackendError(e).code === 'not-found') return false
      throw e
    }
  }
  /** Attributes of an item that was just created. A failure to read them must not suggest that the change was not made. */
  async #created(ref: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    return this.stat(ref, withSignal(signal)).catch(e => {
      if (isCanceled(e) || toBackendError(e).code === 'not-found') throw e
      this.context.log.info('Cannot read the attributes of a new item', { path: ref.path, reason: (e as Error).message })
      return makeItem(ref.path, ref.type)
    })
  }

  // ---- operations

  protected async *list(directory: PathRef, { signal }: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    const url = this.urlFor({ path: directory.path, type: 'directory' })
    const matcher = new MemberMatcher<DavResource>(this.serverPath(directory.path), isCollection)
    /** Encoded form of the names that can have several. */
    const forms = new Map<string, string>()
    const toItems = (members: Member<DavResource>[]) => members.flatMap(({ entry, name }): RemoteItem[] => {
      const { status = 200 } = entry
      if (name === undefined) {
        if (status >= 400) throw memberError(status, directory.path, { path: directory.path })
        if (!isCollection(entry)) throw new BackendError('not-found', 'This is not a folder', { path: directory.path })
        return []
      }
      if (status === 404 || status === 410) return []
      const item = this.toItem(entry, this.#register(directory, url, entry, name, forms))
      if (status === 401 || status === 403) item.attributes.readable = false
      return [item]
    })
    for await (const resources of this.propfind(url, { depth: 1, properties: this.listProperties, ...withSignal(signal) })) {
      const items = toItems(resources.flatMap(r => matcher.push(r)))
      if (items.length) yield items
    }
    const items = toItems(matcher.end())
    if (items.length) yield items
  }

  /** Path of a listed item. Remembers its encoded form when that cannot be derived from the path. */
  #register(directory: PathRef, url: URL, entry: DavResource, name: string, forms: Map<string, string>): string {
    const raw = entry.raw.slice(entry.raw.lastIndexOf('/') + 1)
    let { exact } = entry
    let shown = name
    if (/[^ -~]|%/.test(name)) {
      const other = forms.get(name)
      // The same name in two character sets. Each needs a path of its own.
      if (other !== undefined && other !== raw) { shown = raw; exact = false } else forms.set(name, raw)
    }
    const path = joinPath(directory.path, shown), key = this.origin + this.serverPath(path)
    if (exact) rawPaths.delete(key)
    else rawPaths.set(key, url.pathname + raw)
    return path
  }

  protected async stat(ref: PathRef, { signal }: OpOptions = {}): Promise<RemoteItem> {
    const find = async (r: PathRef) => this.toItem(await this.lookup(r, this.listProperties, signal), ref.path)
    try { return await find(ref) } catch (e) {
      // With a trailing slash some servers do not find a file.
      if (toBackendError(e).code !== 'not-found' || !isFolder(ref) || ref.path === '/') throw e
      return find({ path: ref.path, type: 'file' })
    }
  }

  protected async read(file: PathRef, { offset = 0, length, signal }: ReadOptions = {}): Promise<Readable> {
    if (length === 0) return emptyStream()
    const range = rangeHeader(offset, length)
    const response = await this.request({ url: this.urlFor(file), headers: { range }, ...(range && { allow: [416] }), ...withSignal(signal) })
    if (response.status === 416) {
      await response.discard()
      const size = Number(/\*\/(\d+)/.exec(response.header('content-range') ?? '')?.[1] ?? (await this.stat(file, withSignal(signal))).attributes.size)
      if (offset >= size) return emptyStream()
      throw new BackendError('invalid-argument', 'The server rejected the requested range', { path: file.path, status: 416 })
    }
    // Servers may ignore the range and send everything.
    if (response.status !== 206) return responseStream(response.body, offset, length, signal)
    const [, first, last, total] = /^bytes (\d+)-(\d+)\/(\d+|\*)/i.exec(response.header('content-range') ?? '') ?? []
    const wanted = length === undefined ? Infinity : offset + length - 1
    if (Number(first) !== offset || (Number(last) < wanted && total !== '*' && Number(last) + 1 !== Number(total))) {
      response.body.destroy()
      throw new BackendError('interoperability', 'The server sent another part of the file than requested', { path: file.path })
    }
    // Cutting closes the connection, so it is only done when necessary.
    return responseStream(response.body, 0, Number(last) > wanted ? length : Infinity, signal)
  }

  protected async write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { signal, modified, metadata, append, offset = 0, lockToken } = options
    const { features } = this
    const held = this.#locks.get(file.path)
    // The lock also covers the attributes that are stored after the content.
    if (lockToken !== undefined && held?.token !== lockToken) this.#locks.set(file.path, { token: lockToken, renewAt: Infinity })
    try {
      const result = append && offset > 0 ? await this.#append(file, source, options, offset) : await this.#replace(file, source, options)
      if (metadata && Object.keys(metadata).length && features.metadata) await this.storeAttribute('Metadata', file, features.metadata.set(file, metadata, withSignal(signal)))
      if (modified !== undefined && features.timestamps && result.attributes.modified !== modified
        && await this.storeAttribute('Modification date', file, features.timestamps.set(file, { modified }, withSignal(signal)))) result.attributes.modified = modified
      return result
    } finally {
      source.destroy()
      if (lockToken !== undefined && held?.token !== lockToken) { if (held) this.#locks.set(file.path, held); else this.#locks.delete(file.path) }
    }
  }
  /** The content is safe; a server that cannot store an attribute must not make the upload fail. */
  protected async storeAttribute(what: string, file: PathRef, action: Promise<void>): Promise<boolean> {
    try { await action; return true } catch (e) {
      if (isCanceled(e)) throw e
      this.context.log.info(`${what} not stored`, { path: file.path, reason: (e as Error).message })
      return false
    }
  }
  /** Stores a complete file. */
  async #replace(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { size, signal } = options
    const url = this.urlFor(file), headers = { ...this.uploadHeaders(file, options), ...this.#itemLock(file) }
    const counter = size === undefined ? new CountingStream() : undefined
    // Failures reach the request through `counter`.
    if (counter) pipeline(source, counter, () => {})
    let response: HttpResponse
    try { response = await this.upload({ url, headers, source: counter ?? source, ...(size !== undefined && { size }), ...withSignal(signal) }) } catch (e) {
      if (toBackendError(e).status !== 412 || !headers.if) throw e
      this.#locks.delete(file.path)
      throw new BackendError('locked', 'The lock on the file has expired', { path: file.path, status: 412, cause: e })
    }
    const result = this.toWriteResult(file, response, options)
    // PHP behind some web servers gets no content without a length, and a redirect may have led to a login page.
    if (counter || response.url.href !== url.href) {
      const { attributes } = await this.stat({ path: file.path, type: 'file' }, withSignal(signal))
      const sent = size ?? counter!.bytes
      if (attributes.size !== undefined && attributes.size !== sent) throw new BackendError('interoperability', `The server stored ${attributes.size} of ${sent} bytes`, { path: file.path })
      result.attributes.size = sent
    }
    return result
  }

  protected async mkdir(directory: PathRef, { signal }: MkdirOptions = {}): Promise<RemoteItem> {
    const folder: PathRef = { path: directory.path, type: 'directory' }
    const found = () => this.stat(folder, withSignal(signal))
    try {
      await this.#change({ method: 'MKCOL', url: this.urlFor(folder), ...withSignal(signal) }, async () => isFolder(await found()))
    } catch (e) {
      if (toBackendError(e).status !== 405) throw e
      const exists = await found().catch(() => undefined)
      throw new BackendError(exists ? 'conflict' : 'unsupported', exists ? 'A file or folder with this name already exists' : 'The server does not allow new folders here', { path: folder.path, status: 405 })
    }
    return this.#created(folder, signal)
  }

  /** Whether MOVE and COPY work between two items. */
  protected transferable(_source: PathRef, _target: PathRef): boolean { return true }

  protected async transfer(method: 'MOVE' | 'COPY', source: PathRef, target: PathRef, { signal, overwrite = false }: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
    const to: PathRef = { path: target.path, type: source.type }
    const from = this.serverPath(source.path), destination = this.serverPath(to.path)
    const refuse = (message: string) => new BackendError('conflict', message, { path: source.path })
    if (from === destination) throw refuse('Source and target are the same')
    // Replacing means that the target is deleted first, and the source with it when it is the same item or lies inside.
    if (isDescendant(destination, from) || (overwrite && isDescendant(from.toLowerCase(), destination.toLowerCase()))) throw refuse('A folder cannot be moved or copied into itself, nor replaced by something inside of it')
    if (!alike(from, destination) || !await this.#exists(to, signal)) await this.#relocate(method, source, to, overwrite, signal)
    else if (method === 'MOVE') await detached(this.#renameSimilar(source, to, overwrite), signal)
    else throw refuse('The server may take source and target for the same item. Choose a name that does not only differ in case.')
    return this.#created(to, signal)
  }
  async #relocate(method: 'MOVE' | 'COPY', source: PathRef, to: PathRef, overwrite: boolean, signal?: AbortSignal): Promise<void> {
    const move = method === 'MOVE', destination = this.urlFor(to)
    const send = (address: (url: URL) => string, retries?: number) => this.#change({
      method, url: this.urlFor(source), ...withSignal(signal),
      headers: {
        destination: address(destination), overwrite: overwrite ? 'T' : 'F', ...(isFolder(source) && { depth: 'infinity' }),
        ...this.#lockHeader(source, move ? [source, to] : [to], address),
      },
    }, async () => move && !await this.#exists(source, signal) && await this.#exists(to, signal), retries)
    if (this.#address !== undefined) await send(ADDRESSES[this.#address]!)
    else this.#address = await this.#findAddress(destination, send)
    if (move) this.#forget(source.path)
  }
  /** Tries the forms of an address until the server takes one for its own. */
  async #findAddress(url: URL, send: (address: (url: URL) => string, retries: number) => Promise<void>): Promise<number> {
    const refusals: BackendError[] = []
    for (const [i, address] of ADDRESSES.entries()) {
      if (i && address(url) === ADDRESSES[i - 1]!(url)) continue
      // Asking again would not change the answer to a wrong address.
      try { await send(address, 0); return i } catch (e) {
        const error = toBackendError(e)
        // 502 stands for the address of another server. A path alone can also be a bad request.
        if (error.status !== 502 && !(refusals.length && error.status === 400)) throw e
        refusals.push(error)
      }
    }
    // The proxy itself may have lost the server.
    if (refusals.every(e => e.status === 502)) throw refusals[0]!
    throw new BackendError('unsupported', 'The server does not recognise its own address. The proxy in front of it has to adapt the Destination header.', { status: 502, cause: refusals[0] })
  }
  /**
   * Renames an item to a similar name that exists. On a case-insensitive server that is the item itself: it refuses, or
   * deletes the item in order to replace it. A name in between works there as well as on other servers. Cannot be
   * canceled, because the item would keep that name.
   */
  async #renameSimilar(source: PathRef, to: PathRef, overwrite: boolean): Promise<void> {
    const between: PathRef = { path: joinPath(dirname(source.path), `~${randomUUID().slice(0, 8)}-${basename(source.path)}`), type: source.type }
    await this.#relocate('MOVE', source, between, false)
    try { await this.#relocate('MOVE', between, to, overwrite) } catch (e) {
      const { code, message } = toBackendError(e)
      await this.#relocate('MOVE', between, source, false).catch(() => { throw new BackendError(code, `${message}. The item is now called ${basename(between.path)}.`, { path: between.path, cause: e }) })
      throw e
    }
  }

  protected async remove(items: PathRef[], { signal, onDeleted }: Parameters<DeleteFeature['run']>[1] & object = {}): Promise<void> {
    const folders: string[] = []
    for (const item of items) {
      if (!folders.some(f => isDescendant(item.path, f))) {
        await this.#change({ method: 'DELETE', url: this.urlFor(item), headers: this.#lockHeader(item, [item]), ...withSignal(signal) }, async () => !await this.#exists(item, signal))
        if (item.versionId === undefined) this.#forget(item.path)
        if (isFolder(item)) folders.push(item.path)
      }
      onDeleted?.(item)
    }
  }

  /** RFC 4331. */
  protected async quota({ path, signal }: OpOptions & { path?: PathRef } = {}): Promise<Quota> {
    const names = [dav('quota-available-bytes'), dav('quota-used-bytes')] as const
    const resource = await this.lookup(path ?? { path: this.startPath, type: 'directory' }, [...names], signal)
    const [available, used] = names.map(n => propertyNumber(resource, n))
    if (available === undefined && used === undefined) throw new BackendError('unsupported', 'The server does not report a quota')
    // Negative numbers stand for unlimited or unknown.
    return { used: Math.max(0, used ?? 0), ...(available !== undefined && available >= 0 && { available }) }
  }

  protected urls(file: RemoteItem): UrlEntry[] {
    const { href, protocol } = this.urlFor(file)
    const { webUrl } = this.host
    // Without another web address the server itself is one.
    const address: UrlEntry = { kind: webUrl || !this.descriptor.webUrlConfigurable ? 'provider' : 'web', url: href, label: `${protocol.slice(0, -1).toUpperCase()} URL` }
    // The web address shows the content of the default folder.
    const root = this.startPath
    if (!webUrl || (file.path !== root && !isDescendant(file.path, root))) return [address]
    const base = /^[a-z][a-z0-9+.-]*:\/\//i.test(webUrl) ? webUrl : `http://${webUrl}`
    const path = root === '/' ? file.path : file.path.slice(root.length) || '/'
    return [{ kind: 'web', url: base.replace(/\/+$/, '') + encodeHref(path, isFolder(file)), label: 'Web URL' }, address]
  }

  /** Takes an exclusive write lock. The session presents its token with later changes to the file. */
  protected async lock(file: PathRef, { signal }: OpOptions = {}): Promise<string> {
    const owner = this.#credentials.username || 'UploadDuck'
    const response = await this.request({
      method: 'LOCK', url: this.urlFor(file), headers: { ...XML_TYPE, depth: '0', timeout: 'Infinite, Second-4100000000' }, ...withSignal(signal),
      body: `<?xml version="1.0" encoding="utf-8"?>\n<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner>${escapeXml(owner)}</D:owner></D:lockinfo>`,
    })
    const lock = activeLock(await response.buffer())
    const token = /<([^>]+)>/.exec(response.header('lock-token') ?? '')?.[1] ?? lock.token
    if (!token) throw new BackendError('interoperability', 'The server did not return a lock token', { path: file.path })
    this.#locks.set(file.path, { token, renewAt: lock.renewAt })
    return token
  }
  protected async unlock(file: PathRef, token: string, { signal }: OpOptions = {}): Promise<void> {
    this.#locks.delete(file.path)
    await this.send({ method: 'UNLOCK', url: this.urlFor(file), headers: { 'lock-token': `<${token}>` }, ...withSignal(signal) })
  }

  /** Keeps the connection and expiring locks alive. */
  async ping(signal?: AbortSignal): Promise<void> {
    if (!this.connected) throw new BackendError('connection-lost')
    await this.send({ method: 'OPTIONS', url: this.urlFor({ path: this.startPath, type: 'directory' }), allow: true, ...withSignal(signal) })
    for (const [path, held] of this.#locks) {
      if (held.renewAt > Date.now()) continue
      try {
        const response = await this.request({ method: 'LOCK', url: this.urlFor({ path, type: 'file' }), headers: { if: `(<${held.token}>)`, timeout: 'Infinite, Second-4100000000' }, ...withSignal(signal) })
        held.renewAt = activeLock(await response.buffer()).renewAt
      } catch (e) {
        const { retriable, message } = toBackendError(e)
        if (retriable || isCanceled(e)) throw e
        // The connection is fine; the lock has expired or was removed.
        this.#locks.delete(path)
        this.context.log.info('Lock lost', { path, reason: message })
      }
    }
  }

  // ---- connection

  protected async open(signal?: AbortSignal): Promise<void> {
    this.#closed = false
    this.#features = undefined
    // The user may have a new ticket by now.
    this.#ticketRefused = false
    await this.login(signal)
    await this.detect(signal)
  }
  protected async shutdown(): Promise<void> { this.#closed = true; this.#release() }

  /** Reads the capabilities. Servers without OPTIONS get the benefit of the doubt. */
  protected async detect(signal?: AbortSignal): Promise<void> {
    const url = this.urlFor({ path: this.startPath, type: 'directory' })
    const response = await this.send({ method: 'OPTIONS', url, allow: true, ...withSignal(signal) })
    const list = (name: string) => (response.header(name) ?? '').split(',').map(v => v.trim()).filter(Boolean)
    const methods = response.ok ? [...list('allow'), ...list('public')].map(m => m.toUpperCase()) : []
    const server = response.header('server') ?? ''
    this.#capabilities = {
      classes: new Set(response.ok ? list('dav').map(c => c.toLowerCase()) : []),
      // Front ends sometimes answer with their own methods.
      methods: new Set(methods.includes('PROPFIND') ? methods : []),
      server,
      microsoft: /microsoft-(iis|httpapi)/i.test(server) || response.header('microsoftsharepointteamservices') !== undefined,
    }
  }

  #clientOptions() {
    return {
      context: this.context, tls: this.#certificate, mapError: (r: HttpResponse, body: Buffer) => this.mapError(r, body),
      authorize: async (request: OutgoingRequest) => {
        if (!this.#trusted(request.url)) return
        // Without this header IIS runs scripts instead of returning their source.
        if (this.#capabilities.microsoft && this.context.options.getBoolean('webdav.microsoftiis.header.translate', true)) request.headers.translate = 'f'
        await this.authorize(request)
      },
    }
  }

  /** Credentials go to the server of the bookmark only, not to other targets of redirects. */
  #trusted(url: URL): boolean {
    const { origin, protocol, hostname } = this.#origin
    return url.origin === origin || (protocol === 'http:' && url.origin === `https://${hostname}`)
  }

  /** Continues at the address the server redirected the login to. */
  async #follow(url: URL): Promise<void> {
    const from = this.#origin
    if (url.origin === from.origin) return
    if (url.protocol !== 'https:' && (url.protocol !== 'http:' || from.protocol === 'https:')) throw new BackendError('ssl-failure', `The server redirects to an unencrypted address: ${url.origin}`)
    if (url.hostname !== from.hostname && !await this.#confirm(`redirect ${from.origin} ${url.origin}`, 'Server redirect', `${from.host} redirects to ${url.host}. Do you want to continue and log in there?`)) throw new BackendError('login-canceled')
    this.context.transcript('info', `Continue at ${url.origin}`)
    this.#origin = new URL(url.origin)
  }

  async #confirmInsecure(): Promise<boolean> {
    const { origin, protocol, host } = this.#origin
    if (protocol === 'https:' || !this.context.options.getBoolean('connection.unsecure.warning', true)) return true
    return this.#confirm(`insecure ${origin}`, 'Unsecured connection', `The password for ${host} will be sent without encryption. Do you want to continue?`, 'connection.unsecure.warning')
  }

  async #confirm(key: string, title: string, message: string, suppressKey?: string): Promise<boolean> {
    if (agreed.has(key)) return true
    const ok = await this.context.login.confirm(title, message, { ok: suppressKey ? 'Continue Unencrypted' : 'Continue', cancel: 'Cancel', ...(suppressKey && { suppressKey }) })
    if (ok) agreed.add(key)
    return ok
  }

  /** Loads the client certificate, asking for its passphrase until it can be opened. */
  async #loadCertificate(credentials: Credentials): Promise<void> {
    const path = credentials.clientCertificate ?? this.host.clientCertificate
    this.#certificate = {}
    if (!path || !this.descriptor.secure) return
    for (;;) {
      try { this.#certificate = await loadCertificate(path, credentials.clientCertificatePassphrase); return } catch (e) {
        const err = toBackendError(e)
        if (err.code !== 'login-failure') throw err
        const answer = await this.context.login.prompt(this.host, this.descriptor, { title: 'Client certificate', reason: `${err.message}.`, fields: { password: { label: 'Passphrase', secret: true }, save: true } })
        const passphrase = answer.clientCertificatePassphrase ?? answer.password
        if (passphrase === undefined) throw err
        credentials.clientCertificatePassphrase = passphrase
      }
    }
  }

  #release(): void {
    this.#client?.close()
    this.#ntlm?.close()
    this.#client = this.#ntlm = undefined
  }

  #urlOf(path: string, folder: boolean): URL {
    for (let at = path; rawPaths.size && at !== '/' && at; at = at.slice(0, at.lastIndexOf('/'))) {
      const raw = rawPaths.get(this.origin + at)
      if (raw) return new URL(raw + (at === path ? (folder ? '/' : '') : encodeHref(path.slice(at.length), folder)), this.#origin)
    }
    return new URL(encodeHref(path, folder), this.#origin)
  }

  /** `If` header with the lock this session holds on the item of the request. */
  #itemLock(ref: PathRef): { if?: string } {
    const token = this.heldLock(ref)
    return token === undefined ? {} : { if: `(<${token}>)` }
  }
  /** Token of the lock this session holds on an item. */
  protected heldLock(ref: PathRef): string | undefined { return this.#locks.get(ref.path)?.token }
  /** `If` header for a request to `item` that changes `changed` with everything in them. */
  #lockHeader(item: PathRef, changed: PathRef[], address = ADDRESSES[0]!): { if?: string } {
    const held = [...this.#locks].filter(([path]) => changed.some(r => r.path === path || isDescendant(path, r.path)))
    // More servers understand the short form.
    if (!held.length) return {}
    if (held.length === 1 && held[0]![0] === item.path) return this.#itemLock(item)
    return { if: held.map(([path, { token }]) => `<${address(this.urlFor({ path, type: 'file' }))}> (<${token}>)`).join(' ') }
  }
  /** Drops what was known about an item that is gone. */
  #forget(path: string): void {
    for (const held of this.#locks.keys()) if (held === path || isDescendant(held, path)) this.#locks.delete(held)
    const key = this.origin + this.serverPath(path)
    for (const known of rawPaths.keys()) if (known === key || known.startsWith(key + '/')) rawPaths.delete(known)
  }

  /** Continues an incomplete file, with the documented extension of SabreDAV or with `Content-Range`. */
  async #append(file: PathRef, source: Readable, options: WriteOptions, offset: number): Promise<WriteResult> {
    const { size, signal } = options
    const patch = this.#capabilities.classes.has('sabredav-partialupdate')
    const refused = (cause?: unknown) => new BackendError('unsupported', 'The server cannot resume uploads. Upload the file again.', { path: file.path, cause })
    if (size === undefined || (!patch && !await detached(this.#acceptsRanges(file), signal))) throw refused()
    const total = offset + size
    if (size > 0) {
      const headers = { ...this.#itemLock(file), ...(patch
        ? { 'content-type': 'application/x-sabredav-partialupdate', 'x-update-range': `bytes=${offset}-${total - 1}` }
        : { ...this.uploadHeaders(file, options), 'content-range': `bytes ${offset}-${total - 1}/${total}` }) }
      try {
        await this.upload({ ...(patch && { method: 'PATCH' }), url: this.urlFor(file), headers, source, size, ...withSignal(signal) })
      } catch (e) {
        throw NO_RANGES.includes(Number(toBackendError(e).status)) ? refused(e) : e
      }
    }
    const item = await this.stat({ path: file.path, type: 'file' }, withSignal(signal))
    if (item.attributes.size !== total) throw refused()
    return { ref: { ...refOf(file), type: 'file' }, attributes: item.attributes }
  }
  /**
   * Apache and a few others accept parts of a file. Most servers that do not know `Content-Range` replace the whole file with
   * the part instead of refusing it, so a small file of our own has to find out. Parallel uploads share the result.
   */
  #acceptsRanges(file: PathRef): Promise<boolean> {
    const { server, microsoft } = this.#capabilities
    if (microsoft || /nginx/i.test(server)) return Promise.resolve(false)
    return this.#appendable ??= (async () => {
      const url = this.urlFor({ path: joinPath(dirname(file.path), `~${randomUUID().slice(0, 8)}-uploadduck.tmp`), type: 'file' })
      const put = (body: string, headers: HeaderMap = {}) => this.send({ method: 'PUT', url, body, headers: { 'content-type': 'application/octet-stream', ...headers } })
      try {
        await put('ab')
        await put('cd', { 'content-range': 'bytes 2-3/4' })
        return (await (await this.request({ url })).buffer(1024)).toString() === 'abcd'
      } catch (e) {
        if (typeof toBackendError(e).status === 'number' && !toBackendError(e).retriable) return false
        this.#appendable = undefined
        throw e
      } finally {
        await this.send({ method: 'DELETE', url }).catch(e => this.context.log.info('Cannot delete a test file', { url: url.pathname, reason: (e as Error).message }))
      }
    })()
  }
}

/** Reads token and lifetime from a LOCK answer. */
function activeLock(body: Buffer): { token?: string; renewAt: number } {
  const find = (node: XmlNode | undefined, name: string): XmlNode | undefined => child(node, name) ?? node?.children.map(c => find(c, name)).find(Boolean)
  const lock = body.length ? find(parseXml(body), 'activelock') : undefined
  const token = textOf(childrenOf(lock, 'locktoken')[0], 'href')?.trim()
  const seconds = Number(/second-(\d+)/i.exec(textOf(lock, 'timeout') ?? '')?.[1] ?? NaN)
  return { ...(token && { token }), renewAt: Number.isFinite(seconds) ? Date.now() + seconds * 500 : Infinity }
}
