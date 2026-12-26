/**
 * Stateful OpenStack mock written from the Object Storage API reference and the Swift middleware documentation:
 * https://docs.openstack.org/api-ref/object-store/, https://docs.openstack.org/swift/latest/middleware.html,
 * https://docs.openstack.org/swift/latest/overview_large_objects.html, https://docs.openstack.org/api-ref/identity/v3/
 * and the Rackspace Cloud Files guide. Requests the documents do not allow are answered with an error and recorded.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface Entry { path: string; container: string; key: string; etag: string; bytes: number; range?: string }
export interface StoredObject {
  data: Buffer; etag: string; type: string; meta: Record<string, string>; system: Record<string, string>; time: number
  slo?: Entry[]; dlo?: string; symlink?: string; versionId?: string; marker?: boolean
}
interface Container {
  meta: Record<string, string>; read: string; write: string; policy: string; created: number
  objects: Map<string, StoredObject>; versions: Map<string, StoredObject[]>
  versionsEnabled?: boolean; versionsLocation?: string; historyLocation?: string
}
export interface MockRegion { name: string; url: string; cdnUrl: string; containers: Map<string, Container>; meta: Record<string, string>; info: Record<string, any>; /** The provider does not answer `/info`. */ hidden: boolean; cdn: Map<string, Record<string, string>>; purged: string[] }
interface User { name: string; id: string; password: string; domain: { id: string; name: string }; projects: { id: string; name: string; domain: string }[]; defaultProject?: string }
interface Request { method: string; path: string; query: URLSearchParams; headers: http.IncomingHttpHeaders; body: Buffer }

/** Port numbers in the addresses of servers that listen on a pipe. */
let nextPort = 1024

class Failure extends Error {
  readonly status: number
  readonly headers: Record<string, string>
  constructor(status: number, message = '', headers: Record<string, string> = {}) { super(message); this.status = status; this.headers = headers }
}

const md5 = (data: string | Buffer) => createHash('md5').update(data).digest('hex')
const bytewise = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const SYSTEM = ['content-disposition', 'content-encoding', 'content-language', 'cache-control', 'expires', 'x-robots-tag', 'x-delete-at']
const QUERY: Record<string, string[]> = {
  account: ['format', 'limit', 'marker', 'end_marker', 'prefix', 'delimiter', 'reverse', 'bulk-delete'],
  container: ['format', 'limit', 'marker', 'end_marker', 'prefix', 'delimiter', 'reverse', 'path', 'versions', 'version_marker'],
  object: ['multipart-manifest', 'heartbeat', 'symlink', 'version-id', 'part-number', 'temp_url_sig', 'temp_url_expires', 'temp_url_prefix', 'filename', 'inline', 'async', 'format'],
}
const REASON: Record<number, string> = { 200: 'OK', 201: 'Created', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 413: 'Request Entity Too Large', 422: 'Unprocessable Entity' }

export class SwiftMock {
  readonly users: User[] = [{
    name: 'alice', id: 'a11ce000000000000000000000000001', password: 'secret', domain: { id: 'default', name: 'Default' },
    projects: [{ id: 'b0b00000000000000000000000000001', name: 'demo', domain: 'default' }, { id: 'b0b00000000000000000000000000002', name: 'other', domain: 'default' }],
  }, {
    name: 'carol', id: 'ca401000000000000000000000000001', password: 'pässword', domain: { id: 'd0100000000000000000000000000001', name: 'corp' },
    projects: [{ id: 'b0b00000000000000000000000000003', name: 'web', domain: 'd0100000000000000000000000000001' }],
  }]
  readonly applicationCredentials = [{ id: 'c4ed0000000000000000000000000001', name: 'ci', secret: 's3cr3t', user: 'alice', project: 'b0b00000000000000000000000000001' }]
  readonly regions = new Map<string, MockRegion>()
  readonly tokens = new Map<string, { expires: number; project?: string; user: string }>()
  /** Runs before a storage request is carried out. */
  before: ((r: { method: string; path: string; headers: http.IncomingHttpHeaders }) => void | Promise<void>) | undefined
  /** Methods, paths and statuses of all storage requests. */
  readonly log: { method: string; path: string; query: string; status: number; headers: http.IncomingHttpHeaders }[] = []
  readonly identityLog: { path: string; body: any }[] = []
  /** Requests outside of the documented API. */
  readonly violations: string[] = []
  readonly #servers: http.Server[] = []
  /** Pipe or socket file by the port number that stands for it. Tests in parallel would use up the TCP ports of the machine. */
  readonly pipes = new Map<number, string>()
  readonly #tcp: boolean
  identityUrl = ''
  tokenLifetime = 3600_000
  /** Damages the next stored object, as a broken disk or proxy would. */
  corrupt = false
  /** Outcome of the next bulk request that fails as a whole. */
  bulkStatus: string | undefined
  /** Fails the next matching request with this status. */
  fail: ((r: Request, region: MockRegion) => number | undefined) | undefined
  /** Drops the connection after the next matching request has been carried out. */
  lose: ((r: Request) => boolean) | undefined
  /** Objects that nobody can delete. */
  refuse: ((path: string) => boolean) | undefined
  /** Sends another range than asked for. */
  shiftRange = 0
  /** Sends the next storage request elsewhere. */
  redirect: string | undefined
  /** Reported instead of the real storage address. */
  storageAddress: ((url: string) => string) | undefined
  identityVersions = ['v3', 'v2.0']
  versionDocument: ((id: string) => object) | undefined
  /** Of the Rackspace account. */
  defaultRegion: string | undefined
  #clock = 0

  constructor(tcp = false) { this.#tcp = tcp }

  static async start(regions: string[] = ['RegionOne'], tcp = false): Promise<SwiftMock> {
    const mock = new SwiftMock(tcp)
    mock.identityUrl = await mock.listen((req, res) => mock.#identity(req, res))
    for (const name of regions) {
      const region: MockRegion = { name, url: '', cdnUrl: '', containers: new Map(), meta: {}, cdn: new Map(), purged: [], hidden: false, info: {
        swift: { version: '2.33.0', max_file_size: 5368709122, container_listing_limit: 10000, account_listing_limit: 10000, policies: [{ name: 'gold', default: true, aliases: 'gold' }, { name: 'silver', aliases: 'silver' }] },
        slo: { max_manifest_segments: 1000, min_segment_size: 1 }, bulk_delete: { max_deletes_per_request: 10000, max_failed_deletes: 1000 },
        tempurl: { allowed_digests: ['sha1', 'sha256', 'sha512'] }, versioned_writes: { allowed_flags: ['x-versions-location', 'x-history-location'] }, object_versioning: {}, symlink: { symloop_max: 2 },
      } }
      region.url = await mock.listen((req, res) => mock.#storage(region, req, res)) + '/v1/AUTH_test'
      region.cdnUrl = await mock.listen((req, res) => mock.#cdn(region, req, res)) + '/v1/AUTH_test'
      mock.regions.set(name, region)
    }
    return mock
  }
  async listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<string> {
    const server = http.createServer((req, res) => {
      // Node may hand out a pipe again before its last write has completed, which then breaks the next request.
      if (!this.#tcp) res.setHeader('connection', 'close')
      void handler(req, res).catch(e => { this.violations.push(String(e?.stack ?? e)); res.destroy() })
    })
    // Large uploads are only accepted with a valid token.
    server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
      if (this.#valid(req.headers['x-auth-token'] as string | undefined)) res.writeContinue()
      server.emit('request', req, res)
    })
    this.#servers.push(server)
    if (this.#tcp) {
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    }
    const port = nextPort++, name = `uploadduck-${randomUUID()}`
    this.pipes.set(port, process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), name))
    await new Promise<void>(r => server.listen(this.pipes.get(port), r))
    return `http://127.0.0.1:${port}`
  }
  async stop(): Promise<void> { for (const s of this.#servers) { s.closeAllConnections(); await new Promise(r => s.close(r)) } }

  region(name = 'RegionOne'): MockRegion { return this.regions.get(name)! }
  container(name: string, region = 'RegionOne'): Container { return this.region(region).containers.get(name)! }
  addContainer(name: string, region = 'RegionOne'): Container {
    const c: Container = { meta: {}, read: '', write: '', policy: 'gold', created: this.#now(), objects: new Map(), versions: new Map() }
    this.region(region).containers.set(name, c)
    return c
  }
  addObject(container: string, key: string, data: string | Buffer = '', extra: Partial<StoredObject> = {}, region = 'RegionOne'): StoredObject {
    const b = Buffer.from(data as string)
    const o: StoredObject = { data: b, etag: md5(b), type: 'application/octet-stream', meta: {}, system: {}, time: this.#now(), ...extra }
    this.container(container, region).objects.set(key, o)
    return o
  }
  keys(container: string, region = 'RegionOne'): string[] { return [...this.regions.get(region)!.containers.get(container)?.objects.keys() ?? []].sort(bytewise) }
  expireTokens(): void { this.tokens.clear() }
  /** Strictly increasing, in ms with a fraction. */
  #now(): number { return this.#clock = Math.max(Date.now(), this.#clock + 0.01) }
  /** Decides instead of the mock's own identity service. */
  acceptToken: ((token: string) => boolean) | undefined
  #valid(token: string | undefined): boolean { return token !== undefined && (this.acceptToken?.(token) ?? (this.tokens.get(token)?.expires ?? 0) > Date.now()) }
  #issue(user: string, project?: string): { id: string; expires: string } {
    const id = 'gAAAA' + randomUUID().replaceAll('-', '')
    const expires = Date.now() + this.tokenLifetime
    this.tokens.set(id, { expires, user, ...(project && { project }) })
    return { id, expires: new Date(expires).toISOString() }
  }
  async #read(req: IncomingMessage): Promise<Request> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const [path = '', query = ''] = req.url!.split('?')
    return { method: req.method!, path, query: new URLSearchParams(query), headers: req.headers, body: Buffer.concat(chunks) }
  }

  // ---- identity

  async #identity(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const r = await this.#read(req)
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers }).end(body === undefined ? undefined : JSON.stringify(body))
    }
    const deny = (status = 401, message = 'The request you have made requires authentication.') => send(status, { error: { code: status, message, title: REASON[status] } })
    const json = r.body.length ? JSON.parse(r.body.toString()) : undefined
    this.identityLog.push({ path: `${r.method} ${r.path}`, body: json })
    const regions = [...this.regions.values()]
    const address = (url: string) => this.storageAddress?.(url) ?? url

    if (r.path === '/auth/v1.0' && r.method === 'GET') {
      const user = Buffer.from(String(r.headers['x-auth-user'] ?? ''), 'latin1').toString(), key = Buffer.from(String(r.headers['x-auth-key'] ?? ''), 'latin1').toString()
      if (user !== 'test:tester' || key !== 'testing') return void res.writeHead(401, { 'content-type': 'text/html', 'www-authenticate': 'Swift realm="test"' }).end('<html><h1>Unauthorized</h1><p>This server could not verify that you are authorized to access the document you requested.</p></html>')
      const token = this.#issue(user, 'test')
      return send(200, undefined, { 'x-storage-url': address(regions[0]!.url), 'x-auth-token': token.id, 'x-storage-token': token.id, 'x-auth-token-expires': String(Math.floor(this.tokenLifetime / 1000)) })
    }
    const version = /^\/(v3|v2\.0)\/?$/.exec(r.path)?.[1]
    if (version && r.method === 'GET' && this.identityVersions.includes(version)) return send(200, this.versionDocument?.(version === 'v3' ? 'v3.6' : 'v2.0') ?? { version: { id: version === 'v3' ? 'v3.14' : 'v2.0', status: 'stable', links: [{ rel: 'self', href: this.identityUrl + r.path }] } })
    if (r.path.startsWith('/v3') && this.identityVersions.includes('v3')) return this.#identityV3(r, json, send, deny)
    if (r.path.startsWith('/v2.0') && this.identityVersions.includes('v2.0')) {
      const catalog = [{ type: 'compute', name: 'nova', endpoints: [{ publicURL: 'http://nova.invalid/v2', region: 'RegionOne' }] }, { type: 'object-store', name: 'swift', endpoints: regions.map(x => ({ publicURL: address(x.url), internalURL: 'http://internal.invalid', region: x.name, tenantId: 'x' })) }]
      if (r.path === '/v2.0/tenants' && r.method === 'GET') {
        const token = this.tokens.get(String(r.headers['x-auth-token']))
        return token ? send(200, { tenants: this.users.find(u => u.name === token.user)!.projects.map(p => ({ id: p.id, name: p.name, enabled: true })), tenants_links: [] }) : deny()
      }
      if (r.path !== '/v2.0/tokens' || r.method !== 'POST') return deny(404, 'Not found')
      const { auth } = json
      const rax = auth?.['RAX-KSKEY:apiKeyCredentials']
      if (rax) {
        if (rax.username !== 'racker' || rax.apiKey !== 'a00f6f6e4b1c4b0f8a7f0c1d2e3f4a5b') return send(401, { unauthorized: { code: 401, message: 'Unable to authenticate user with credentials provided.' } })
        const token = this.#issue('racker', 'rax')
        catalog[1]!.name = 'cloudFiles'
        catalog.push({ type: 'rax:object-cdn', name: 'cloudFilesCDN', endpoints: regions.map(x => ({ publicURL: x.cdnUrl, region: x.name, tenantId: 'x' })) } as never)
        return send(200, { access: { token: { id: token.id, expires: token.expires, tenant: { id: '110011', name: '110011' }, 'RAX-AUTH:authenticatedBy': ['APIKEY'] }, serviceCatalog: catalog, user: { id: '1', name: 'racker', roles: [], 'RAX-AUTH:defaultRegion': this.defaultRegion ?? regions[0]!.name } } })
      }
      if (auth?.tenantId && auth?.tenantName) return deny(400, 'Expecting either tenantId or tenantName')
      const user = auth?.passwordCredentials ? this.users.find(u => u.name === auth.passwordCredentials.username && u.password === auth.passwordCredentials.password)
        : auth?.token ? this.users.find(u => u.name === this.tokens.get(auth.token.id)?.user) : undefined
      const scope = auth?.tenantId ?? auth?.tenantName
      const project = user?.projects.find(p => auth.tenantId ? p.id === auth.tenantId : p.name === auth.tenantName)
      if (!user || scope && !project) return deny()
      const token = this.#issue(user.name, project?.id)
      return send(200, { access: { token: { id: token.id, expires: token.expires, ...(project && { tenant: { id: project.id, name: project.name } }) }, serviceCatalog: project ? catalog : [], user: { id: user.id, name: user.name, roles: [] } } })
    }
    return deny(404, 'Not found')
  }

  #identityV3(r: Request, json: any, send: (status: number, body?: unknown, headers?: Record<string, string>) => void, deny: (status?: number, message?: string) => void): void {
    if (r.path === '/v3/auth/projects' && r.method === 'GET') {
      const token = this.tokens.get(String(r.headers['x-auth-token']))
      return token ? send(200, { projects: this.users.find(u => u.name === token.user)!.projects.map(p => ({ id: p.id, name: p.name, domain_id: p.domain, enabled: true })), links: {} }) : deny()
    }
    if (r.path !== '/v3/auth/tokens' || r.method !== 'POST') return deny(404, 'Not found')
    const { identity, scope } = json?.auth ?? {}
    if (!Array.isArray(identity?.methods) || identity.methods.some((m: string) => !identity[m])) return deny(400, 'Expecting to find identity in auth.')
    const [method] = identity.methods as string[]
    const inDomain = (user: User, domain: any) => domain?.id === user.domain.id || domain?.name === user.domain.name
    let user: User | undefined, project: User['projects'][number] | undefined
    if (method === 'password') {
      const u = identity.password.user
      if (!u.id && !(u.name && (u.domain?.id || u.domain?.name))) return deny(400, 'Expecting to find domain in user.')
      user = this.users.find(x => (u.id ? x.id === u.id : x.name === u.name && inDomain(x, u.domain)) && x.password === u.password)
    } else if (method === 'token') user = this.users.find(x => x.name === this.tokens.get(identity.token.id)?.user)
    else if (method === 'application_credential') {
      if (scope) return deny(401, 'Application credentials cannot request a scope.')
      const c = identity.application_credential
      if (!c.id && !(c.name && c.user)) return deny(400, 'Expecting to find id or name and user')
      const found = this.applicationCredentials.find(x => (c.id ? x.id === c.id : x.name === c.name && c.user.name === x.user && c.user.domain?.id === 'default') && x.secret === c.secret)
      user = this.users.find(x => x.name === found?.user)
      project = user?.projects.find(p => p.id === found!.project)
    } else return deny(401, 'Attempted to authenticate with an unsupported method.')
    if (!user) return deny()
    if (scope) {
      const p = scope.project
      if (!p || !p.id && !(p.name && (p.domain?.id || p.domain?.name))) return deny(400, 'Expecting to find domain in project.')
      project = user.projects.find(x => p.id ? x.id === p.id : x.name === p.name && inDomain(user!, p.domain))
      if (!project) return deny()
    } else if (method === 'password') project = user.projects.find(p => p.id === user!.defaultProject)
    const token = this.#issue(user.name, project?.id)
    const catalog = [{ type: 'object-store', id: '1', name: 'swift', endpoints: [...this.regions.values()].flatMap(x => ['admin', 'internal', 'public'].map(i => ({ id: i, interface: i, region: x.name, region_id: x.name, url: i === 'public' ? this.storageAddress?.(x.url) ?? x.url : `http://${i}.invalid/v1` }))) }]
    send(201, { token: { methods: [method], expires_at: token.expires, issued_at: new Date().toISOString(), user: { id: user.id, name: user.name, domain: user.domain }, ...(project && { project: { id: project.id, name: project.name, domain: { id: project.domain } }, catalog }) } }, { 'x-subject-token': token.id })
  }

  // ---- CDN management

  async #cdn(region: MockRegion, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const r = await this.#read(req)
    if (!this.#valid(r.headers['x-auth-token'] as string)) return void res.writeHead(401).end()
    const [, , , container = '', ...rest] = r.path.split('/').map(decodeURIComponent)
    const known = region.cdn.get(container)
    if (r.method === 'DELETE' && rest.length) { region.purged.push(`${container}/${rest.join('/')}`); return void res.writeHead(204).end() }
    if (r.method === 'PUT' || r.method === 'POST' && known) {
      if (!region.containers.has(container)) return void res.writeHead(404).end()
      const h = known ?? { 'x-ttl': '259200', 'x-log-retention': 'False' }
      for (const k of ['x-cdn-enabled', 'x-ttl', 'x-log-retention']) if (r.headers[k]) h[k] = String(r.headers[k])
      region.cdn.set(container, h)
      return void res.writeHead(known ? 202 : 201, this.#cdnUris(container)).end()
    }
    if (r.method === 'HEAD' && known) return void res.writeHead(204, { ...known, ...this.#cdnUris(container) }).end()
    res.writeHead(404).end()
  }
  #cdnUris(container: string): Record<string, string> { const id = md5(container).slice(0, 8); return { 'x-cdn-uri': `http://${id}.r1.cf1.rackcdn.com`, 'x-cdn-ssl-uri': `https://${id}.ssl.cf1.rackcdn.com` } }

  // ---- storage

  async #storage(region: MockRegion, req: IncomingMessage, res: ServerResponse): Promise<void> {
    let r: Request
    try { r = await this.#read(req) } catch { return }
    await this.before?.(r)
    let status = 500
    const send = (code: number, headers: Record<string, string | number> = {}, body: string | Buffer = '') => {
      status = code
      if (this.lose?.(r)) { this.lose = undefined; return void res.destroy() }
      const b = Buffer.from(body as string)
      res.writeHead(code, { ...(!('content-length' in headers) && { 'content-length': b.length }), 'x-trans-id': 'tx0', ...headers })
      res.end(r.method === 'HEAD' ? undefined : b)
    }
    try {
      if (r.path === '/info') return !region.hidden ? send(200, { 'content-type': 'application/json; charset=UTF-8' }, JSON.stringify(region.info)) : send(404)
      if (this.redirect) { send(302, { location: this.redirect }); this.redirect = undefined; return }
      this.#dispatch(region, r, send)
    } catch (e) {
      if (!(e instanceof Failure)) throw e
      if (e.status === 400) this.violations.push(`${r.method} ${r.path}?${r.query}: ${e.message}`)
      send(e.status, { 'content-type': 'text/html; charset=UTF-8', ...e.headers }, `<html><h1>${REASON[e.status] ?? 'Error'}</h1><p>${e.message}</p></html>`)
    } finally { this.log.push({ method: r.method, path: r.path, query: r.query.toString(), status, headers: r.headers }) }
  }

  #dispatch(region: MockRegion, r: Request, send: (code: number, headers?: Record<string, string | number>, body?: string | Buffer) => void): void {
    const match = /^\/v1\/AUTH_test(?:\/([^/]+)(?:\/(.+))?)?$/s.exec(r.path)
    if (!match) throw new Failure(412, 'Bad URL')
    if (/[^\x21-\x7e]/.test(r.path)) throw new Failure(400, 'Path is not URL encoded')
    const container = match[1] === undefined ? undefined : decodeURIComponent(match[1]), key = match[2] === undefined ? undefined : decodeURIComponent(match[2])
    const allowed = QUERY[key !== undefined ? 'object' : container !== undefined ? 'container' : 'account']!
    for (const name of r.query.keys()) if (!allowed.includes(name)) throw new Failure(400, `Undocumented parameter ${name}`)
    if (['PUT', 'POST'].includes(r.method) && r.headers['content-length'] === undefined && r.headers['transfer-encoding'] !== 'chunked') throw new Failure(411, 'Missing Content-Length')
    for (const [name, value] of Object.entries(r.headers)) {
      if (!/^x-(object|container|account)-meta-/.test(name)) continue
      if (name.length > 128 + 17 || String(value).length > 256) throw new Failure(400, 'Metadata too long')
      if (/[^\x20-\x7e]/.test(String(value))) throw new Failure(400, 'Metadata must be URL encoded')
    }
    this.#authorize(region, r, container, key)
    const failure = this.fail?.(r, region)
    if (failure) { this.fail = undefined; throw new Failure(failure, 'Injected failure') }
    if (container === undefined) return this.#account(region, r, send)
    if (key === undefined) return this.#container(region, r, container, send)
    return this.#object(region, r, container, key, send)
  }

  #authorize(region: MockRegion, r: Request, container?: string, key?: string): void {
    if (r.query.has('temp_url_sig')) return this.#tempUrl(region, r, container!)
    if (this.#valid(r.headers['x-auth-token'] as string | undefined)) return
    const acl = region.containers.get(container ?? '')?.read.split(',') ?? []
    if (['GET', 'HEAD'].includes(r.method) && acl.includes('.r:*') && (key !== undefined || acl.includes('.rlistings'))) return
    throw new Failure(401, 'This server could not verify that you are authorized to access the document you requested.')
  }

  #tempUrl(region: MockRegion, r: Request, container: string): void {
    const signature = r.query.get('temp_url_sig')!, expires = Number(r.query.get('temp_url_expires'))
    const keys = [region.meta['temp-url-key'], region.meta['temp-url-key-2'], region.containers.get(container)?.meta['temp-url-key'], region.containers.get(container)?.meta['temp-url-key-2']].filter(k => k !== undefined)
    const digests: string[] = region.info.tempurl?.allowed_digests ?? []
    const encoded = /^(sha\d+):(.*)$/.exec(signature)
    const digest = encoded ? encoded[1]! : ({ 40: 'sha1', 64: 'sha256' } as Record<number, string>)[signature.length]
    const methods = r.method === 'HEAD' ? ['HEAD', 'GET', 'PUT', 'POST'] : [r.method]
    const ok = digest && digests.includes(digest) && expires > Date.now() / 1000 && keys.some(k => methods.some(m => {
      const hmac = createHmac(digest, Buffer.from(k!)).update(`${m}\n${expires}\n${decodeURIComponent(r.path)}`).digest()
      return encoded ? Buffer.from(encoded[2]!, 'base64url').equals(hmac) : hmac.toString('hex') === signature
    }))
    if (!ok) throw new Failure(401, 'Temp URL invalid')
  }

  #page<T extends { name?: string; subdir?: string }>(r: Request, rows: T[], maximum: number): T[] {
    const limit = Number(r.query.get('limit') ?? maximum)
    if (limit > maximum) throw new Failure(412, `Maximum limit is ${maximum}`)
    return rows.slice(0, limit)
  }

  #account(region: MockRegion, r: Request, send: (code: number, headers?: Record<string, string | number>, body?: string | Buffer) => void): void {
    const containers = [...region.containers]
    const usage = (c: Container) => [...c.objects.values()].reduce((sum, o) => sum + o.data.length, 0)
    if (r.method === 'GET' || r.method === 'HEAD') {
      const headers = {
        'x-account-container-count': containers.length, 'x-account-bytes-used': containers.reduce((s, [, c]) => s + usage(c), 0),
        ...Object.fromEntries(Object.entries(region.meta).map(([k, v]) => [k.startsWith('quota-bytes') ? 'X-Account-Quota-Bytes' : `X-Account-Meta-${titled(k)}`, v])),
      }
      if (r.method === 'HEAD') return send(204, headers)
      if (r.query.get('format') !== 'json') throw new Failure(400, 'The mock only lists as JSON')
      const marker = r.query.get('marker')
      const rows = containers.filter(([n]) => marker === null || bytewise(n, marker) > 0).sort(([a], [b]) => bytewise(a, b))
        .map(([name, c]) => ({ name, count: c.objects.size, bytes: usage(c), last_modified: new Date(c.created).toISOString().slice(0, -1) + '000' }))
      return send(200, { ...headers, 'content-type': 'application/json; charset=utf-8' }, JSON.stringify(this.#page(r, rows, region.info.swift.account_listing_limit)))
    }
    if (r.method !== 'POST') throw new Failure(405, r.method)
    if (r.query.has('bulk-delete')) return this.#bulkDelete(region, r, send)
    updateMeta(region.meta, r.headers, 'account')
    send(204)
  }

  #bulkDelete(region: MockRegion, r: Request, send: (code: number, headers?: Record<string, string | number>, body?: string | Buffer) => void): void {
    if (r.headers['content-type'] !== 'text/plain') throw new Failure(406, 'Content-Type must be text/plain')
    if (r.headers.accept !== 'application/json') throw new Failure(400, 'The mock only reports as JSON')
    const lines = r.body.toString().split('\n').filter(Boolean)
    if (!region.info.bulk_delete || lines.length > region.info.bulk_delete.max_deletes_per_request) throw new Failure(413, 'Maximum Bulk Deletes exceeded')
    const result = { 'Number Deleted': 0, 'Number Not Found': 0, Errors: [] as [string, string][], 'Response Body': '', 'Response Status': '200 OK' }
    if (this.bulkStatus) {
      const status = this.bulkStatus
      this.bulkStatus = undefined
      return send(200, { 'content-type': 'application/json' }, JSON.stringify({ ...result, 'Response Status': status, 'Response Body': 'Backend is not available' }))
    }
    for (const line of lines) {
      const [, name = '', key] = /^\/([^/]+)(?:\/(.+))?$/s.exec(line)?.map(p => p && decodeURIComponent(p)) ?? []
      const c = region.containers.get(name)
      try {
        if (!key) throw new Failure(409)
        if (!c?.objects.has(key)) { result['Number Not Found']++; continue }
        const failure = this.fail?.({ ...r, method: 'DELETE', path: line }, region)
        if (failure) { this.fail = undefined; throw new Failure(failure) }
        if (this.refuse?.(line)) throw new Failure(403)
        this.#delete(region, name, key)
        result['Number Deleted']++
      } catch (e) { if (!(e instanceof Failure)) throw e; result.Errors.push([line, `${e.status} ${REASON[e.status]}`]); result['Response Status'] = '400 Bad Request' }
      if (result.Errors.length >= region.info.bulk_delete.max_failed_deletes) { result['Response Body'] = 'Max delete failures exceeded'; break }
    }
    // The document warns about whitespace that is sent while the operation runs.
    send(200, { 'content-type': 'application/json' }, '  \r\n\r\n' + JSON.stringify(result))
  }

  #container(region: MockRegion, r: Request, name: string, send: (code: number, headers?: Record<string, string | number>, body?: string | Buffer) => void): void {
    if (Buffer.byteLength(name) > 256) throw new Failure(400, 'Container name length of more than 256')
    const c = region.containers.get(name)
    if (r.method === 'PUT') {
      const policy = r.headers['x-storage-policy'] as string | undefined
      if (policy && !region.info.swift.policies.some((p: { name: string }) => p.name === policy)) throw new Failure(400, `Invalid X-Storage-Policy ${policy}`)
      if (c && policy && policy !== c.policy) throw new Failure(409, 'Storage policy cannot be changed')
      const target = c ?? this.addContainer(name, region.name)
      if (!c && policy) target.policy = policy
      this.#containerHeaders(region, target, r)
      return send(c ? 202 : 201)
    }
    if (!c) throw new Failure(404, 'The resource could not be found.')
    if (r.method === 'POST') { this.#containerHeaders(region, c, r); return send(204) }
    if (r.method === 'DELETE') {
      if (c.versionsEnabled || c.objects.size || [...c.versions.values()].some(v => v.length)) throw new Failure(409, 'There was a conflict when trying to complete your request.')
      region.containers.delete(name)
      return send(204)
    }
    const headers: Record<string, string | number> = {
      'x-container-object-count': c.objects.size, 'x-container-bytes-used': [...c.objects.values()].reduce((s, o) => s + o.data.length, 0),
      'x-timestamp': (c.created / 1000).toFixed(5), 'x-storage-policy': c.policy, ...(c.read && { 'x-container-read': c.read }), ...(c.write && { 'x-container-write': c.write }),
      ...(c.versionsLocation && { 'x-versions-location': c.versionsLocation }), ...(c.historyLocation && { 'x-history-location': c.historyLocation }), ...(c.versionsEnabled !== undefined && { 'x-versions-enabled': c.versionsEnabled ? 'True' : 'False' }),
      ...Object.fromEntries(Object.entries(c.meta).map(([k, v]) => [`X-Container-Meta-${titled(k)}`, v])),
    }
    if (r.method === 'HEAD') return send(204, headers)
    if (r.method !== 'GET') throw new Failure(405, r.method)
    if (r.query.get('format') !== 'json') throw new Failure(400, 'The mock only lists as JSON')
    send(200, { ...headers, 'content-type': 'application/json; charset=utf-8' }, JSON.stringify(this.#list(region, r, c)))
  }

  #containerHeaders(region: MockRegion, c: Container, r: Request): void {
    const h = r.headers
    updateMeta(c.meta, h, 'container')
    if (h['x-container-write'] && /\.r(ef|eferer|eferrer)?:/.test(String(h['x-container-write']))) throw new Failure(400, 'Referrer designations are not allowed in write ACLs')
    if (h['x-container-read'] !== undefined) c.read = String(h['x-container-read']).replaceAll(' ', '')
    if (h['x-container-write'] !== undefined) c.write = String(h['x-container-write']).replaceAll(' ', '')
    if (h['x-remove-container-read']) c.read = ''
    if (h['x-remove-container-write']) c.write = ''
    if (h['x-versions-enabled'] !== undefined) {
      if (!region.info.object_versioning) return
      if (c.versionsLocation || c.historyLocation) throw new Failure(400, 'Cannot enable object versioning on a container that is already using the legacy versioned writes feature.')
      c.versionsEnabled = /^true$/i.test(String(h['x-versions-enabled']))
    }
    const modes = ['x-versions-location', 'x-history-location'].filter(k => h[k])
    if (modes.length > 1) throw new Failure(400, 'Only one of X-Versions-Location or X-History-Location may be specified')
    if (modes.length && region.info.versioned_writes) {
      if (c.versionsEnabled !== undefined) throw new Failure(400, 'Cannot use the legacy mode')
      delete c.versionsLocation; delete c.historyLocation
      c[modes[0] === 'x-versions-location' ? 'versionsLocation' : 'historyLocation'] = String(h[modes[0]!])
    }
    if (h['x-remove-versions-location'] || h['x-remove-history-location']) { delete c.versionsLocation; delete c.historyLocation }
  }

  #list(region: MockRegion, r: Request, c: Container): object[] {
    const prefix = r.query.get('prefix') ?? '', delimiter = r.query.get('delimiter') ?? '', marker = r.query.get('marker'), versionMarker = r.query.get('version_marker')
    const history = r.query.has('versions')
    if (history && c.versionsEnabled === undefined && !region.info.object_versioning) throw new Failure(400, 'Versions are not supported')
    const rows: [string, StoredObject, boolean][] = []
    for (const name of new Set([...c.objects.keys(), ...(history ? c.versions.keys() : [])])) {
      const current = c.objects.get(name)
      if (current) rows.push([name, current, true])
      if (history) (c.versions.get(name) ?? []).forEach((v, i) => rows.push([name, v, !current && i === 0]))
    }
    rows.sort((a, b) => bytewise(a[0], b[0]) || b[1].time - a[1].time)
    const limit = Number(r.query.get('limit') ?? region.info.swift.container_listing_limit)
    const out: { name?: string; subdir?: string }[] = []
    let skipping = versionMarker !== null
    for (const [name, o, latest] of rows) {
      if (out.length > limit) break
      if (!name.startsWith(prefix) || this.#gone(o)) continue
      if (marker !== null) {
        const order = bytewise(name, marker)
        if (order < 0 || order === 0 && !(versionMarker !== null && !skipping)) { if (order === 0 && (o.versionId ?? 'null') === versionMarker) skipping = false; continue }
      }
      const end = delimiter ? name.indexOf(delimiter, prefix.length) : -1
      if (end >= 0) {
        const subdir = name.slice(0, end + delimiter.length)
        if (subdir !== marker && out.at(-1)?.subdir !== subdir) out.push({ subdir })
        continue
      }
      const { size } = this.#shape(region, o)
      out.push({
        name, bytes: o.dlo !== undefined || o.symlink ? 0 : size, hash: o.slo ? md5(JSON.stringify(o.slo)) : o.etag, content_type: o.marker ? 'application/x-deleted;swift_versions_deleted=1' : o.type,
        last_modified: new Date(o.time).toISOString().slice(0, -1) + '000', ...(o.slo && region.info.swift.version !== '2.10.0' && { slo_etag: `"${o.etag}"` }),
        ...(o.versionId && !history ? { symlink_path: `/v1/AUTH_test/x?version-id=${o.versionId}`, version_symlink: true } : o.symlink && { symlink_path: `/v1/AUTH_test/${o.symlink}` }), ...(history && { version_id: o.versionId ?? 'null', is_latest: latest }),
      } as object)
    }
    return this.#page(r, out, region.info.swift.container_listing_limit)
  }

  #gone(o: StoredObject): boolean { return Number(o.system['x-delete-at'] ?? Infinity) * 1000 <= Date.now() }

  /** Content and size of an object after joining its segments. */
  #shape(region: MockRegion, o: StoredObject): { data: Buffer; size: number; etag: string } {
    const load = (container: string, key: string) => region.containers.get(container)?.objects.get(key)
    if (o.symlink) {
      const [container = '', ...key] = decodeURIComponent(o.symlink).split('/')
      const target = load(container, key.join('/'))
      if (!target) throw new Failure(404)
      return this.#shape(region, target)
    }
    if (o.slo) {
      const parts = o.slo.map(e => {
        const segment = load(e.container, e.key)
        const whole = segment && this.#shape(region, segment)
        // The real server drops the connection; the status makes tests fail with a reason.
        if (!whole || whole.etag !== e.etag) throw new Failure(409, `Segment ${e.path} is missing or was changed`)
        const range = /^(\d+)-(\d+)$/.exec(e.range ?? '')
        return range ? whole.data.subarray(Number(range[1]), Number(range[2]) + 1) : whole.data
      })
      const data = Buffer.concat(parts)
      return { data, size: data.length, etag: o.etag }
    }
    if (o.dlo !== undefined) {
      const [container = '', ...rest] = decodeURIComponent(o.dlo).split('/')
      const prefix = rest.join('/')
      const parts = [...region.containers.get(container)?.objects ?? []].filter(([k, v]) => k.startsWith(prefix) && v !== o).sort(([a], [b]) => bytewise(a, b)).map(([, v]) => this.#shape(region, v))
      const data = Buffer.concat(parts.map(p => p.data))
      return { data, size: data.length, etag: md5(parts.map(p => p.etag).join('')) }
    }
    return { data: o.data, size: o.data.length, etag: o.etag }
  }

  /** Stores a new object and keeps the old one as the versioning mode demands. */
  #store(region: MockRegion, container: string, key: string, o: StoredObject): void {
    const c = region.containers.get(container)!
    const old = c.objects.get(key)
    if (c.versionsEnabled) {
      o.versionId = (o.time / 1000).toFixed(5)
      if (old) c.versions.set(key, [old, ...c.versions.get(key) ?? []])
    } else {
      delete o.versionId
      if (old?.versionId) c.versions.set(key, [old, ...c.versions.get(key) ?? []])
      const archive = c.versionsLocation ?? c.historyLocation
      if (old && archive) this.#archive(region, archive, key, old)
    }
    c.objects.set(key, o)
  }
  #archive(region: MockRegion, archive: string, key: string, o: StoredObject): void {
    const target = region.containers.get(decodeURIComponent(archive))
    if (!target) throw new Failure(412, 'The versions container does not exist')
    target.objects.set(`${Buffer.byteLength(key).toString(16).padStart(3, '0')}${key}/${(o.time / 1000).toFixed(5)}`, { ...o, time: this.#now() })
  }
  #delete(region: MockRegion, container: string, key: string): void {
    const c = region.containers.get(container)!
    const old = c.objects.get(key)
    const time = this.#now()
    const marker = (): StoredObject => ({ data: Buffer.alloc(0), etag: md5(''), type: 'application/x-deleted;swift_versions_deleted=1', meta: {}, system: {}, time, marker: true, versionId: (time / 1000).toFixed(5) })
    if (c.versionsEnabled) c.versions.set(key, [marker(), ...(old ? [old] : []), ...c.versions.get(key) ?? []])
    if (c.historyLocation && old) { this.#archive(region, c.historyLocation, key, old); this.#archive(region, c.historyLocation, key, marker()) }
    c.objects.delete(key)
    if (c.versionsLocation) {
      const archive = region.containers.get(decodeURIComponent(c.versionsLocation))!
      const last = [...archive.objects.keys()].filter(k => k.startsWith(`${Buffer.byteLength(key).toString(16).padStart(3, '0')}${key}/`)).sort(bytewise).at(-1)
      if (last) { c.objects.set(key, archive.objects.get(last)!); archive.objects.delete(last) }
    }
  }

  #object(region: MockRegion, r: Request, container: string, key: string, send: (code: number, headers?: Record<string, string | number>, body?: string | Buffer) => void): void {
    if (Buffer.byteLength(key) > 1024) throw new Failure(400, 'Object name length of more than 1024')
    const c = region.containers.get(container)
    if (!c) throw new Failure(404, 'The resource could not be found.')
    const id = r.query.get('version-id'), manifest = r.query.get('multipart-manifest')
    const find = (): StoredObject => {
      const all = [c.objects.get(key), ...c.versions.get(key) ?? []].filter(o => o !== undefined)
      const o = id === null ? c.objects.get(key) : all.find(v => (v.versionId ?? 'null') === id)
      if (!o || o.marker && r.method !== 'DELETE' || this.#gone(o)) throw new Failure(404, 'The resource could not be found.')
      return o
    }
    switch (r.method) {
      case 'PUT': {
        if (id !== null) throw new Failure(400, 'PUT with a version-id')
        const source = r.headers['x-copy-from'] as string | undefined
        if (source !== undefined) return this.#copy(region, r, splitName(source), { container, key }, null, manifest, send)
        return this.#put(region, r, c, container, key, manifest, send)
      }
      case 'COPY': {
        if (r.headers.destination === undefined) throw new Failure(412, 'Destination header required')
        return this.#copy(region, r, { container, key }, splitName(r.headers.destination), id, manifest, send)
      }
      case 'POST': {
        if (id !== null || r.headers['x-symlink-target']) throw new Failure(400, 'Not allowed')
        const o = find()
        // Everything the request does not repeat is gone, including the role as manifest.
        o.meta = {}
        updateMeta(o.meta, r.headers, 'object')
        o.system = systemHeaders(r.headers)
        if (r.headers['content-type']) o.type = String(r.headers['content-type'])
        if (r.headers['x-object-manifest']) o.dlo = String(r.headers['x-object-manifest']); else delete o.dlo
        return send(202, { 'content-type': 'text/html' }, '<html><h1>Accepted</h1><p>The request is accepted for processing.</p></html>')
      }
      case 'DELETE': {
        if (id !== null) {
          const o = find()
          if (o === c.objects.get(key)) c.objects.delete(key)
          else c.versions.set(key, c.versions.get(key)!.filter(v => v !== o))
          return send(204)
        }
        find()
        this.#delete(region, container, key)
        return send(204)
      }
      case 'GET': case 'HEAD': {
        let o = find()
        const own = r.query.get('symlink') === 'get'
        // The current object of a container with versioning is stored as a link to its version.
        if (own && id === null && o.versionId) return send(200, { 'content-type': o.type, etag: md5(''), 'content-length': 0, 'x-timestamp': (o.time / 1000).toFixed(5), 'x-object-version-id': o.versionId, 'x-symlink-target': `${encodeURIComponent(container)}/${encodeURIComponent(key)}?version-id=${o.versionId}`, 'x-symlink-target-bytes': o.data.length })
        const raw = manifest === 'get'
        const headers: Record<string, string | number> = {}
        if (o.symlink && !own) { const [n = '', ...k] = decodeURIComponent(o.symlink).split('/'); o = region.containers.get(n)?.objects.get(k.join('/')) ?? (() => { throw new Failure(404) })() }
        const shape = o.symlink ? { data: Buffer.alloc(0), etag: md5(''), size: 0 } : raw && o.slo
          ? (() => { const data = Buffer.from(JSON.stringify(o.slo!.map(e => ({ name: e.path, hash: e.etag, bytes: e.bytes, content_type: 'application/octet-stream', last_modified: '2024-01-01T00:00:00.000000', ...(e.range && { range: e.range }) })))); return { data, etag: md5(data), size: data.length } })()
          : raw ? { data: o.data, etag: o.etag, size: o.data.length } : this.#shape(region, o)
        Object.assign(headers, {
          'content-type': raw && o.slo ? 'application/json; charset=utf-8' : o.type, etag: (o.slo || o.dlo !== undefined) && !raw ? `"${shape.etag}"` : shape.etag, 'accept-ranges': 'bytes',
          'last-modified': new Date(Math.ceil(o.time / 1000) * 1000).toUTCString(), 'x-timestamp': (o.time / 1000).toFixed(5), ...o.system,
          ...(o.slo && { 'x-static-large-object': 'True' }), ...(o.dlo !== undefined && { 'x-object-manifest': o.dlo }), ...(o.symlink && { 'x-symlink-target': o.symlink }), ...(o.versionId && { 'x-object-version-id': o.versionId }),
          ...Object.fromEntries(Object.entries(o.meta).map(([k, v]) => [`X-Object-Meta-${titled(k)}`, v])),
        })
        const range = r.headers.range
        if (range) {
          const [, a = '', b = ''] = /^bytes=(\d*)-(\d*)$/.exec(range) ?? []
          if (!a && !b || b && Number(b) < Number(a)) throw new Failure(400, `Malformed range ${range}`)
          const from = Number(a) + this.shiftRange, to = Math.min(b ? Number(b) : Infinity, shape.size - 1)
          if (from >= shape.size) throw new Failure(416, 'The Range requested is not available.', { 'content-range': `bytes */${shape.size}` })
          return send(206, { ...headers, 'content-range': `bytes ${from}-${to}/${shape.size}`, 'content-length': to - from + 1 }, shape.data.subarray(from, to + 1))
        }
        return send(200, { ...headers, 'content-length': shape.size }, shape.data)
      }
      default: throw new Failure(405, r.method)
    }
  }

  #put(region: MockRegion, r: Request, c: Container, container: string, key: string, manifest: string | null, send: (code: number, headers?: Record<string, string | number>, body?: string | Buffer) => void): void {
    const h = r.headers
    if (h['if-none-match'] !== undefined) {
      if (h['if-none-match'] !== '*') throw new Failure(400, 'If-None-Match only supports *')
      if (c.objects.has(key)) throw new Failure(412, 'Object exists')
    }
    if (r.body.length > (region.info.swift.max_file_size)) throw new Failure(413, 'Your request is too large.')
    if (c.meta['quota-bytes'] && r.body.length > Number(c.meta['quota-bytes'])) throw new Failure(413, 'Upload exceeds quota.')
    const o: StoredObject = { data: r.body, etag: md5(r.body), type: String(h['content-type'] ?? guess(key)), meta: {}, system: systemHeaders(h), time: this.#now() }
    updateMeta(o.meta, h, 'object')
    if (h['x-object-manifest']) { o.dlo = String(h['x-object-manifest']); if (!o.dlo.includes('/')) throw new Failure(400, 'X-Object-Manifest must be in the format container/prefix') }
    if (h['x-symlink-target']) o.symlink = String(h['x-symlink-target'])
    const expected = (h.etag as string | undefined)?.replaceAll('"', '')
    if (manifest === 'put') {
      const { entries, errors } = this.#manifest(region, r.body)
      const status = errors.length ? '400 Bad Request' : '201 Created'
      if (!errors.length) {
        o.slo = entries
        o.etag = md5(entries.map(e => e.range ? `${e.etag}:${e.range};` : e.etag).join(''))
        if (expected && expected !== o.etag) throw new Failure(422, 'Manifest etag does not match')
        this.#store(region, container, key, o)
      }
      if (r.query.get('heartbeat') === 'on') return send(202, { 'content-type': 'application/json' }, '   \r\n\r\n' + JSON.stringify({ 'Response Status': status, 'Response Body': errors.length ? 'Bad Request' : '', Etag: `"${o.etag}"`, 'Last Modified': new Date(o.time).toUTCString(), Errors: errors }))
      if (errors.length) throw new Failure(400, 'Errors: ' + errors.map(e => e.join(', ')).join('; '))
      return send(201, { etag: `"${o.etag}"` })
    }
    if (expected && expected !== o.etag) throw new Failure(422, 'Unprocessable Entity')
    if (this.corrupt) { this.corrupt = false; o.etag = md5('damaged') }
    this.#store(region, container, key, o)
    send(201, { etag: o.etag, 'last-modified': new Date(o.time).toUTCString(), ...(o.versionId && { 'x-object-version-id': o.versionId }) })
  }

  #manifest(region: MockRegion, body: Buffer): { entries: Entry[]; errors: [string, string][] } {
    const list = JSON.parse(body.toString()) as { path: string; etag?: string; size_bytes?: number; range?: string }[]
    const { max_manifest_segments: max, min_segment_size: min } = region.info.slo
    if (!Array.isArray(list) || !list.length) throw new Failure(400, 'Invalid SLO Manifest File')
    if (list.length > max) throw new Failure(413, `Number of object-backed segments must be <= ${max}`)
    const errors: [string, string][] = []
    const entries = list.map((e, i) => {
      const unknown = Object.keys(e).filter(k => !['path', 'etag', 'size_bytes', 'range'].includes(k))
      if (unknown.length) throw new Failure(400, `Index ${i}: extraneous keys ${unknown}`)
      const { container, key } = splitName(e.path, false)
      const segment = region.containers.get(container)?.objects.get(key)
      const shape = segment && this.#shape(region, segment)
      if (!shape) errors.push([e.path, '404 Not Found'])
      else if (e.size_bytes !== undefined && e.size_bytes !== shape.size) errors.push([e.path, 'Size Mismatch'])
      else if (e.etag && e.etag !== shape.etag) errors.push([e.path, 'Etag Mismatch'])
      else if (shape.size < min && i < list.length - 1) errors.push([e.path, `Too Small; each segment must be at least ${min} bytes.`])
      return { path: e.path, container, key, etag: shape?.etag ?? '', bytes: shape?.size ?? 0, ...(e.range && { range: e.range }) }
    })
    return { entries, errors }
  }

  #copy(region: MockRegion, r: Request, from: { container: string; key: string }, to: { container: string; key: string }, id: string | null, manifest: string | null, send: (code: number, headers?: Record<string, string | number>, body?: string | Buffer) => void): void {
    if (r.body.length || r.headers['content-length'] !== '0') throw new Failure(400, 'Copy requests require a zero byte body')
    const c = region.containers.get(from.container)
    const source = id === null ? c?.objects.get(from.key) : [c?.objects.get(from.key), ...c?.versions.get(from.key) ?? []].find(o => o?.versionId === id && !o.marker)
    if (!source || !region.containers.has(to.container)) throw new Failure(404, 'The resource could not be found.')
    const link = r.query.get('symlink') === 'get'
    if (link && id === null && source.versionId) throw new Failure(409, 'X-Symlink-Target does not exist')
    const { data } = manifest === 'get' || link ? { data: source.data } : this.#shape(region, source)
    if (data.length > (region.info.swift.max_file_size)) throw new Failure(413, 'Your request is too large.')
    const copy: StoredObject = { data, etag: md5(data), type: String(r.headers['content-type'] ?? source.type), meta: { ...source.meta }, system: { ...source.system, ...systemHeaders(r.headers) }, time: this.#now() }
    if (manifest === 'get') { if (source.slo) { copy.slo = source.slo; copy.etag = source.etag } if (source.dlo !== undefined) copy.dlo = source.dlo }
    if (link && source.symlink) copy.symlink = source.symlink
    updateMeta(copy.meta, r.headers, 'object')
    this.#store(region, to.container, to.key, copy)
    send(201, { etag: copy.etag, 'x-copied-from': `${encodeURIComponent(from.container)}/${encodeURIComponent(from.key)}` })
  }
}

function titled(name: string): string { return name.replace(/(^|-)([a-z])/g, (_, dash: string, c: string) => dash + c.toUpperCase()) }
function guess(key: string): string { return /\.txt$/.test(key) ? 'text/plain' : 'application/octet-stream' }
function systemHeaders(h: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of SYSTEM) if (h[k] !== undefined) out[k] = String(h[k])
  if (h['x-delete-after']) out['x-delete-at'] = String(Math.floor(Date.now() / 1000) + Number(h['x-delete-after']))
  if (out['x-delete-at'] && (!/^\d+$/.test(out['x-delete-at']) || Number(out['x-delete-at']) * 1000 < Date.now())) throw new Failure(400, 'X-Delete-At in past or not an integer')
  return out
}
function updateMeta(meta: Record<string, string>, h: http.IncomingHttpHeaders, owner: string): void {
  for (const [k, v] of Object.entries(h)) {
    if (k.startsWith(`x-${owner}-meta-`)) { const name = k.slice(owner.length + 8).replaceAll('_', '-'); if (v === '') delete meta[name]; else meta[name] = String(v) }
    if (k.startsWith(`x-remove-${owner}-meta-`)) delete meta[k.slice(owner.length + 15)]
  }
}
function splitName(value: string | string[], encoded = true): { container: string; key: string } {
  const [, container, key] = /^\/?([^/]+)\/(.+)$/s.exec(String(value)) ?? []
  if (!container || !key) throw new Failure(412, 'Header must be of the form <container name>/<object name>')
  if (encoded && /[^\x21-\x7e]/.test(String(value))) throw new Failure(400, 'Header must be URL encoded')
  return encoded ? { container: decodeURIComponent(container), key: decodeURIComponent(key) } : { container, key }
}
