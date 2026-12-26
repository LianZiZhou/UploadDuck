import type { Readable } from 'node:stream'
import type { DeleteFeature, OpOptions, PathRef, ReadOptions, RemoteItem, SessionFeatures, ShareOptions, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError, httpStatusToCode, toBackendError } from '../../core/errors.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { isDescendant, isFolder, isRoot, makeItem } from '../../core/util/paths.ts'
import type { DavAuth } from '../webdav/auth.ts'
import { encodeHref, parseHref } from '../webdav/href.ts'
import { dav, property } from '../webdav/multistatus.ts'
import type { DavResource, PropertyName } from '../webdav/multistatus.ts'
import { WebDavSession } from '../webdav/session.ts'
import { decodeValue, encodeValue, textAt } from './values.ts'
import type { PortalValue } from './values.ts'
import { readSnapshots, readVersions } from './versions.ts'
import type { PortalVersion } from './versions.ts'

const API = '/ServicesPortal/api'
const REDIRECTS = [301, 302, 303, 307, 308]
/** The portal ends a session after 30 minutes without a request. */
const IDLE = 25 * 60_000
const PRIVILEGES = dav('current-user-privilege-set')

const withSignal = (signal?: AbortSignal): { signal?: AbortSignal } => signal ? { signal } : {}

/**
 * CTERA Portal: WebDAV with the session cookie of a form login, and the portal's API for versions and public links.
 * Sources: CTERA Portal API Developer Guide and the CTERA SDK for Python.
 */
export class CteraSession extends WebDavSession {
  readonly #cookies = new Map<string, string>()
  /** Issued by newer portals together with the session. */
  #token: string | undefined
  #usedAt = 0
  /** Counts logins, to tell whether a request was sent with the present one. */
  #logins = 0
  #renewal: Promise<void> | undefined

  // ---- login

  protected override async login(signal?: AbortSignal): Promise<void> {
    await this.authenticate(this.loginPrompt, c => Boolean(c.username) && c.password !== undefined, c => this.start(c, this.createAuth(), signal))
  }
  protected override createAuth(): DavAuth {
    return {
      authorize: request => { Object.assign(request.headers, this.#sessionHeaders()) },
      // The portal answers 401 to users without permission; an expired session leads to the login page instead.
      challenge: async () => false,
      accepted: response => this.#keepCookies(response),
    }
  }
  protected override async probe(signal?: AbortSignal): Promise<void> {
    await this.#signIn(signal)
    await super.probe(signal)
  }
  protected override async shutdown(): Promise<void> {
    if (this.#cookies.size) {
      await super.request({ method: 'POST', url: `${API}/logout`, headers: this.#sessionHeaders(), noAuth: true, retries: 0, signal: AbortSignal.timeout(3000) })
        .then(r => r.discard()).catch(e => this.context.log.debug('Logout failed', { reason: toBackendError(e).message }))
      this.#cookies.clear()
    }
    await super.shutdown()
  }

  async #signIn(signal?: AbortSignal): Promise<void> {
    this.#cookies.clear()
    this.#token = undefined
    const { username = '', password = '' } = this.credentials
    const login = await super.request({
      method: 'POST', url: `${API}/login`, body: new URLSearchParams({ j_username: username, j_password: password }), noAuth: true, redirect: 'manual', allow: [401, 403, ...REDIRECTS], ...withSignal(signal),
    })
    await login.discard()
    const location = REDIRECTS.includes(login.status) && login.header('location')
    if (location && URL.canParse(location, login.url)) {
      const { host } = new URL(location, login.url)
      throw new BackendError('unsupported', `The portal redirects the login to ${host}. Enter this address if it is the portal. Single sign-on is not supported.`, { status: login.status })
    }
    if (!login.ok) throw new BackendError('login-failure', 'The portal rejected the user name or password. Accounts with single sign-on cannot log in with a password.', { status: login.status })
    this.#keepCookies(login)
    if (!this.#cookies.size) throw new BackendError('interoperability', 'The portal accepted the login but did not open a session')
    const session = await super.request({ url: `${API}/currentSession`, headers: this.#sessionHeaders(), noAuth: true, redirect: 'manual', allow: [404], ...withSignal(signal) })
    await session.discard()
    this.#token = session.header('x-ctera-token')
    this.#usedAt = Date.now()
    this.#logins++
  }
  /** Logs in again. Requests that fail at the same time share one attempt. */
  async #renew(signal?: AbortSignal): Promise<void> {
    this.#renewal ??= this.#signIn().finally(() => { this.#renewal = undefined })
    let cancel: (() => void) | undefined
    const canceled = new Promise<never>((_, reject) => {
      cancel = () => reject(new BackendError('canceled'))
      if (signal?.aborted) cancel()
      signal?.addEventListener('abort', cancel)
    })
    try { await Promise.race([this.#renewal, canceled]) } finally { signal?.removeEventListener('abort', cancel!) }
  }
  #sessionHeaders(): Record<string, string> {
    return { cookie: [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; '), ...(this.#token && { 'x-ctera-token': this.#token }) }
  }
  #keepCookies(response: HttpResponse): void {
    for (const line of response.headers['set-cookie'] ?? []) {
      const [, name, value] = /^\s*([^=;\s]+)=([^;]*)/.exec(line) ?? []
      if (!name || value === undefined) continue
      if (value === '' || /;\s*max-age=0\b/i.test(line)) this.#cookies.delete(name)
      else this.#cookies.set(name, value.trim())
    }
  }

  // ---- requests

  protected override async request(request: HttpRequest): Promise<HttpResponse> {
    const { allow, signal } = request
    const send = () => super.request({ ...request, redirect: 'manual', allow: allow === true || [...allow ?? [], ...REDIRECTS] })
    if (Date.now() - this.#usedAt > IDLE) await this.#renew(signal)
    const login = this.#logins
    let response = await send()
    if (this.#isLoginPage(response)) {
      await response.discard()
      if (login === this.#logins) await this.#renew(signal)
      response = await send()
      if (this.#isLoginPage(response)) {
        await response.discard()
        throw new BackendError('expired-token', 'The portal ended the session')
      }
    }
    this.#usedAt = Date.now()
    if (request.redirect === 'manual' || !REDIRECTS.includes(response.status)) return response
    await response.discard()
    return super.request(request)
  }
  /** Expired sessions are redirected to the portal's login page or to an identity provider. */
  #isLoginPage(response: HttpResponse): boolean {
    const location = REDIRECTS.includes(response.status) && response.header('location')
    if (!location || !URL.canParse(location, response.url)) return false
    const target = new URL(location, response.url)
    return target.pathname.endsWith('/login.html') || target.hostname !== response.url.hostname
  }
  protected override mapError(response: HttpResponse, body: Buffer): BackendError | undefined {
    const { status, statusText, url } = response
    if (status === 401) return new BackendError('access-denied', 'The portal denied access to this item', { path: parseHref(url.pathname, url).path, status })
    if (url.pathname !== API) return super.mapError(response, body)
    let message: string | undefined
    try { message = textAt(decodeValue(body.toString('utf8')), 'msg') } catch { /* an HTML page of a proxy */ }
    return new BackendError(message === 'Resource does not exist' ? 'not-found' : httpStatusToCode(status), message ?? `${statusText} (${status})`.trim(), { status })
  }
  /** Calls a method of the portal's API. */
  async #execute(name: string, param: PortalValue, signal?: AbortSignal): Promise<PortalValue> {
    const response = await this.request({
      method: 'POST', url: API, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: encodeValue({ type: 'user-defined', name, param }), retries: 0, ...withSignal(signal),
    })
    return decodeValue(await response.text())
  }
  /** Path of an item in API parameters. */
  #apiPath(ref: PathRef): string { return encodeHref(this.serverPath(ref.path), false) }

  // ---- items

  protected override get listProperties(): PropertyName[] { return [...super.listProperties, PRIVILEGES] }
  protected override toItem(resource: DavResource, path: string): RemoteItem {
    const item = super.toItem(resource, path)
    // RFC 3744 lists aggregate privileges together with the ones they contain.
    const granted = property(resource, PRIVILEGES)?.children.flatMap(p => p.children.map(c => c.name))
    if (granted) {
      item.attributes.readable = ['read', 'all'].some(p => granted.includes(p))
      item.attributes.writable = [isFolder(item) ? 'bind' : 'write-content', 'write', 'all'].some(p => granted.includes(p))
    }
    return item
  }
  protected override buildFeatures(): SessionFeatures {
    const features = super.buildFeatures()
    const versions = (file: PathRef, options?: OpOptions) => this.#versions(file, options)
    if (this.host.readOnly) return { ...features, versioning: { deletable: false, versions } }
    return {
      ...features,
      versioning: { deletable: false, versions, revert: (version, options) => this.#revert(version, options) },
      share: {
        password: false,
        download: { supported: item => !isRoot(item), create: (item, options) => this.#publicLink(item, 'ReadOnly', options) },
        upload: { supported: item => isFolder(item) && !isRoot(item), create: (item, options) => this.#publicLink(item, 'UploadOnly', options) },
      },
    }
  }

  // ---- versions

  /** `versionId` is the session path under which the portal offers the content of a version. */
  protected override read(file: PathRef, options?: ReadOptions): Promise<Readable> {
    return super.read(file.versionId === undefined ? file : { path: file.versionId, type: 'file' }, options)
  }
  protected override async stat(ref: PathRef, options?: OpOptions): Promise<RemoteItem> {
    if (ref.versionId === undefined) return super.stat(ref, options)
    const { attributes } = await super.stat({ path: ref.versionId, type: 'file' }, options)
    return makeItem(ref.path, 'file', { ...attributes, previousVersion: true }, { versionId: ref.versionId })
  }
  protected override async remove(items: PathRef[], options?: Parameters<DeleteFeature['run']>[1]): Promise<void> {
    const version = items.find(i => i.versionId !== undefined)
    if (version) throw new BackendError('unsupported', 'The portal does not delete single versions', { path: version.path })
    return super.remove(items, options)
  }
  async #versions(file: PathRef, { signal }: OpOptions = {}): Promise<RemoteItem[]> {
    const base = this.serverPath('/')
    return (await this.#history(this.#apiPath(file), signal)).filter(v => !v.current && !v.deleted).flatMap(({ href, size, modified }) => {
      const { path } = parseHref(href, new URL(this.origin))
      if (!isDescendant(path, base)) return []
      return [makeItem(file.path, 'file', { previousVersion: true, ...(size !== undefined && { size }), ...(modified !== undefined && { modified }) }, { versionId: path.slice(base.length) })]
    }).sort((a, b) => (b.attributes.modified ?? 0) - (a.attributes.modified ?? 0))
  }
  /** The API guide and the current SDK name different methods. The older one reports more and is asked first. */
  async #history(path: string, signal?: AbortSignal): Promise<PortalVersion[]> {
    try {
      return readVersions(await this.#execute('listVersions', path, signal))
    } catch (e) {
      if (typeof toBackendError(e).status !== 'number') throw e
      return readSnapshots(await this.#execute('listSnapshots', path, signal))
    }
  }
  /** Uploads the old content again, so that the present one becomes a version itself. */
  async #revert(version: PathRef, { signal }: OpOptions = {}): Promise<void> {
    if (version.versionId === undefined) throw new BackendError('invalid-argument', 'This is not a previous version', { path: version.path })
    const response = await this.request({ url: this.urlFor({ path: version.versionId, type: 'file' }), ...withSignal(signal) })
    const length = response.header('content-length')
    await this.upload({ url: this.urlFor({ path: version.path, type: 'file' }), source: response.body, ...(length !== undefined && { size: Number(length) }), ...withSignal(signal) })
  }

  // ---- public links

  async #publicLink(item: PathRef, accessMode: 'ReadOnly' | 'UploadOnly', { password, expires, signal }: ShareOptions = {}): Promise<UrlEntry> {
    if (password) throw new BackendError('unsupported', 'The portal does not protect public links with a password', { path: item.path })
    const answer = await this.#execute('createShare', {
      $class: 'CreateShareParam', url: this.#apiPath(item),
      share: {
        $class: 'ShareConfig', accessMode, protectionLevel: 'publicLink',
        ...(expires !== undefined && { expiration: new Date(expires).toISOString().slice(0, 10) }),
        invitee: { $class: 'Collaborator', type: 'external' },
      },
    }, signal)
    const url = textAt(answer, 'publicLink')
    if (!url) throw new BackendError('interoperability', 'The portal did not return a link', { path: item.path })
    return { kind: 'share', url, label: accessMode === 'ReadOnly' ? 'Public link' : 'Public upload link', ...(expires !== undefined && { expires }) }
  }
}
