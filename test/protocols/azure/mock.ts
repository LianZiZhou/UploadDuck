import { createHash, createHmac } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ProtocolDescriptor, Session } from '../../../src/core/contracts/index.ts'
import type { Host } from '../../../src/core/contracts/host.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { descriptors } from '../../../src/protocols/azure/descriptor.ts'
import { protocol } from '../../../src/protocols/azure/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'

/**
 * Storage account with a hierarchical namespace, written from the REST documentation of the Blob and Data Lake Storage
 * services for what Azurite does not implement. Rejects everything that the documentation of an operation does not mention.
 */
export const MOCK_ACCOUNT = 'mockaccount'
export const MOCK_KEY = Buffer.from('mock account key').toString('base64')
export const MOCK_TOKEN = 'entra-access-token'
const VERSION = '2023-11-03'

interface Node {
  directory: boolean; data: Buffer; content: Record<string, string>; metadata: Record<string, string>; owner: string; group: string; acl: string
  etag: string; modified: Date; created: Date; type: string; md5?: string; tags?: string; /** Written with the Data Lake Storage API, which hides the blocks from the Blob API. */ dfs?: boolean; copy?: { id: string; status: string; polls: number; data: Buffer; description?: string }
}
interface Deleted { container: string; path: string; id: string; node: Node }
interface Reply { status: number; headers?: Record<string, string | number | undefined>; body?: string | Buffer }
class Failure extends Error { readonly status: number; readonly code: string; constructor(status: number, code: string, message = code) { super(message); this.status = status; this.code = code } }

interface Request { method: string; url: URL; headers: http.IncomingHttpHeaders; raw: string[]; body: Buffer; dfs: boolean; container: string; key: string; operation: string }

/** Allowed query parameters and `x-ms-` headers by operation. */
const COMMON = ['x-ms-version', 'x-ms-date']
const STORED = ['x-ms-blob-content-type', 'x-ms-blob-content-encoding', 'x-ms-blob-content-language', 'x-ms-blob-content-md5', 'x-ms-blob-cache-control', 'x-ms-blob-content-disposition']
const OPERATIONS: Record<string, { query: string[]; headers?: string[]; metadata?: boolean }> = {
  'GET account': { query: ['restype', 'comp'] },
  'POST userdelegationkey': { query: ['restype', 'comp'] },
  'GET containers': { query: ['comp', 'include', 'marker', 'maxresults', 'prefix'] },
  'PUT container': { query: ['restype'], headers: ['x-ms-blob-public-access'], metadata: true },
  'HEAD container': { query: ['restype'] },
  'GET tags': { query: ['comp'] },
  'DELETE container': { query: ['restype'] },
  'GET list': { query: ['restype', 'comp', 'prefix', 'delimiter', 'marker', 'maxresults', 'include', 'showonly'] },
  'POST batch': { query: ['restype', 'comp'] },
  'PUT blob': { query: [], headers: ['x-ms-blob-type', 'x-ms-content-crc64', 'x-ms-access-tier', ...STORED], metadata: true },
  'GET blob': { query: ['snapshot', 'versionid'], headers: ['x-ms-range', 'x-ms-range-get-content-md5'] },
  'HEAD blob': { query: ['snapshot', 'versionid'] },
  'DELETE blob': { query: ['snapshot', 'versionid'], headers: ['x-ms-delete-snapshots'] },
  'PUT metadata': { query: ['comp'], metadata: true },
  'PUT properties': { query: ['comp'], headers: STORED },
  'PUT undelete': { query: ['comp'], headers: ['x-ms-undelete-source'] },
  'PUT copy': { query: [], headers: ['x-ms-copy-source', 'x-ms-copy-source-authorization', 'x-ms-requires-sync', 'x-ms-access-tier', 'x-ms-tags', 'x-ms-source-if-match'], metadata: true },
  'PUT copy abort': { query: ['comp', 'copyid'], headers: ['x-ms-copy-action'] },
  'PUT block': { query: ['comp', 'blockid'], headers: ['x-ms-content-crc64'] },
  'GET blocklist': { query: ['comp', 'blocklisttype'] },
  'PUT blocklist': { query: ['comp'], headers: ['x-ms-access-tier', ...STORED], metadata: true },
  'HEAD filesystem': { query: ['resource'] },
  'PUT directory': { query: ['resource'] },
  'PUT rename': { query: ['continuation'], headers: ['x-ms-rename-source'] },
  'DELETE path': { query: ['recursive', 'paginated', 'continuation'] },
  'PATCH access': { query: ['action'], headers: ['x-ms-permissions', 'x-ms-acl', 'x-ms-owner', 'x-ms-group'] },
  'HEAD access': { query: ['action'] },
}
const SAS_FIELDS = ['sv', 'se', 'sr', 'sp', 'sig', 'spr', 'skoid', 'sktid', 'skt', 'ske', 'sks', 'skv']

const hmac = (key: string, text: string) => createHmac('sha256', Buffer.from(key, 'base64')).update(text, 'utf8').digest('base64')
const md5 = (data: Uint8Array) => createHash('md5').update(data).digest('base64')
const xmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const el = (name: string, value: string | number | undefined) => value === undefined ? '' : `<${name}>${xmlText(String(value))}</${name}>`
const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
const symbolic = (octal: string) => { const m = parseInt(octal, 8); return ['r', 'w', 'x', 'r', 'w', 'x', 'r', 'w', 'x'].map((c, i) => m & (0o400 >> i) ? c : '-').join('').replace(/(.)$/, c => m & 0o1000 ? (c === 'x' ? 't' : 'T') : c) }

export class MockAzure {
  containers = new Map<string, Map<string, Node>>()
  deleted: Deleted[] = []
  /** Operations in the order received. */
  log: string[] = []
  hosts = new Set<string>()
  hierarchical = true
  /** Deviations that a test asks for. */
  denyAccountInfo = false
  /** Error code with which service signatures are refused for account information. */
  refuseAccountInfo: string | undefined
  /** Repeats the first page of listings forever. */
  sameMarker = false
  /** Service signatures do not cover the properties of containers. */
  denyContainerInfo = false
  denySyncCopy = false
  /** Rejects tokens. */
  revoked = false
  denyBatch = false
  busy = new Set<string>()
  copyPolls = 0
  failCopy: string | undefined
  /** Portions in which folders are renamed and deleted. */
  portions = 1
  corruptRange = false
  /** Address that every request except for the login is redirected to. */
  redirect: string | undefined
  /** Called with every operation after it was executed; true cuts the connection instead of answering. */
  lose: ((operation: string) => boolean) | undefined
  /** Bytes of a download that are sent before the server falls silent. */
  stallAfter: number | undefined
  challenge = 'https://login.microsoftonline.us/11111111-2222-3333-4444-555555555555/oauth2/authorize'
  readonly #blocks = new Map<string, Map<string, Buffer>>()
  #counter = 0
  #pending = 0
  readonly #server = http.createServer((req, res) => { void this.#serve(req, res) })

  async start(): Promise<this> { this.#server.listen(0, '127.0.0.1'); await new Promise(r => this.#server.once('listening', r)); return this }
  get connections(): Promise<number> { return new Promise((resolve, reject) => this.#server.getConnections((e, n) => e ? reject(e) : resolve(n))) }
  get port(): number { return (this.#server.address() as AddressInfo).port }
  async stop(): Promise<void> { this.#server.closeAllConnections(); await new Promise(r => this.#server.close(r)) }

  put(container: string, path: string, data: string, extra: Partial<Node> = {}): Node {
    const node = this.#node(Buffer.from(data), extra)
    this.#store(container, path, node)
    return node
  }
  node(container: string, path: string): Node | undefined { return this.containers.get(container)?.get(path) }

  /** Session that reaches this server under any host name. */
  async connect(o: TestContextOptions & { host?: Partial<Host>; vendor?: string; descriptor?: Partial<ProtocolDescriptor> } = {}): Promise<{ session: Session; context: TestContext }> {
    const { host, vendor, descriptor, ...options } = o
    const direct = createConnector({ trust: { verify: async () => true } })
    const context = createTestContext({
      credentials: { username: MOCK_ACCOUNT, password: MOCK_KEY }, ...options,
      connector: { ...direct, connect: ({ host: name, tls: _, ...rest }) => { this.hosts.add(name); return direct.connect({ ...rest, host: '127.0.0.1', port: this.port }) } },
    })
    const d = { ...descriptors.find(x => x.vendor === vendor)!, secure: false, defaultPort: 80, ...descriptor }
    const session = protocol.createSession(testHost(d, { hostname: `${MOCK_ACCOUNT}.blob.core.windows.net`, port: 80, ...host }), d, context)
    await session.connect()
    return { session, context }
  }

  #node(data: Buffer, extra: Partial<Node> = {}): Node {
    const now = new Date()
    return {
      directory: false, data, content: { 'content-type': 'application/octet-stream' }, metadata: {}, owner: '$superuser', group: '$superuser', acl: 'user::rw-,group::r--,other::---',
      etag: `"0x${(++this.#counter).toString(16).toUpperCase().padStart(15, '8')}"`, modified: now, created: now, type: 'BlockBlob', md5: md5(data), ...extra,
    }
  }

  /** Creates missing parent folders like every write in a hierarchical namespace. */
  #store(container: string, path: string, node: Node): void {
    const paths = this.#container(container)
    for (let parent = parentOf(path); parent; parent = parentOf(parent)) {
      const existing = paths.get(parent)
      if (existing && !existing.directory) throw new Failure(409, 'PathConflict', 'The specified path, or an element of the path, exists and its resource type is invalid for this operation.')
      if (!existing) paths.set(parent, this.#folder())
    }
    if (paths.get(path)?.directory && !node.directory) throw new Failure(409, 'PathConflict')
    paths.set(path, node)
  }
  #folder(): Node { return this.#node(Buffer.alloc(0), { directory: true, acl: 'user::rwx,group::r-x,other::---', metadata: { hdi_isfolder: 'true' } }) }
  #container(name: string): Map<string, Node> { const c = this.containers.get(name); if (!c) throw new Failure(404, 'ContainerNotFound', 'The specified container does not exist.'); return c }
  #path(r: Request): Node {
    const node = this.#container(r.container).get(r.key)
    if (!node) throw new Failure(404, r.dfs ? 'PathNotFound' : 'BlobNotFound', 'The specified blob does not exist.')
    return node
  }

  async #serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    // Clients that cancel close the connection.
    try { for await (const c of req) chunks.push(c as Buffer) } catch { return }
    const seen = this.log.length
    if (this.redirect) { res.writeHead(307, { location: this.redirect }).end(); return }
    const reply = await this.#answer(req.method!, req.headers.host!, req.url!, req.headers, req.rawHeaders, Buffer.concat(chunks))
    if (this.lose?.(this.log[seen] ?? '')) { req.socket.destroy(); return }
    const body = reply.body ?? ''
    res.writeHead(reply.status, { 'x-ms-version': VERSION, ...Object.fromEntries(Object.entries(reply.headers ?? {}).filter(([, v]) => v !== undefined)), ...(req.method !== 'HEAD' && { 'content-length': Buffer.byteLength(body as string) }) } as http.OutgoingHttpHeaders)
    if (this.stallAfter !== undefined && req.method === 'GET' && !req.url!.includes('?')) { res.write(body.slice(0, this.stallAfter)); return }
    res.end(req.method === 'HEAD' ? undefined : body)
  }

  async #answer(method: string, host: string, target: string, headers: http.IncomingHttpHeaders, raw: string[], body: Buffer): Promise<Reply> {
    const url = new URL(`http://${host}${target}`)
    const dfs = host.startsWith(`${MOCK_ACCOUNT}.dfs.`)
    try {
      if (!dfs && !host.startsWith(`${MOCK_ACCOUNT}.blob.`)) throw new Failure(400, 'InvalidUri', `Unexpected host ${host}`)
      const [, container = '', ...rest] = url.pathname.split('/')
      const r: Request = { method, url, headers, raw, body, dfs, container: decodeURIComponent(container), key: decodeURIComponent(rest.join('/')), operation: '' }
      r.operation = this.#operation(r)
      this.log.push(r.operation)
      this.#authorize(r)
      this.#validate(r)
      return await this.#run(r)
    } catch (e) {
      if (!(e instanceof Failure)) throw e
      const type = dfs ? 'application/json' : 'application/xml'
      const text = dfs ? JSON.stringify({ error: { code: e.code, message: `${e.message}\nRequestId:1\nTime:2024` } }) : `<?xml version="1.0" encoding="utf-8"?><Error><Code>${e.code}</Code><Message>${xmlText(e.message)}\nRequestId:1\nTime:2024</Message></Error>`
      return { status: e.status, body: text, headers: { 'content-type': type, 'x-ms-error-code': e.code, ...(e.status === 401 && { 'www-authenticate': `Bearer authorization_uri=${this.challenge} resource_id=https://storage.azure.com` }) } }
    }
  }

  #operation({ method, url, dfs, container, key, headers }: Request): string {
    const q = url.searchParams, comp = q.get('comp'), restype = q.get('restype')
    if (dfs) {
      if (!key) return `${method} filesystem`
      if (method === 'PUT') return headers['x-ms-rename-source'] ? 'PUT rename' : `PUT ${q.get('resource')}`
      return method === 'DELETE' ? 'DELETE path' : `${method} ${/AccessControl$/.test(q.get('action') ?? '') ? 'access' : 'path'}`
    }
    if (restype === 'account') return 'GET account'
    if (restype === 'service') return `${method} ${comp}`
    if (!container) return `${method} ${comp === 'list' ? 'containers' : comp}`
    if (restype === 'container') return `${method} ${comp ?? 'container'}`
    if (method === 'PUT' && headers['x-ms-copy-source']) return 'PUT copy'
    if (comp === 'copy') return 'PUT copy abort'
    return `${method} ${comp ?? 'blob'}`
  }

  #authorize(r: Request): void {
    const { headers, url } = r, { authorization } = headers
    if (url.searchParams.has('sig')) return this.#checkSas(url)
    if (authorization === undefined) throw new Failure(401, 'NoAuthenticationInformation', 'Server failed to authenticate the request. Please refer to the information in the www-authenticate header.')
    if (Math.abs(Date.parse(headers['x-ms-date'] as string) - Date.now()) > 15 * 60_000) throw new Failure(403, 'AuthenticationFailed', 'Request date header too old')
    if (authorization.startsWith('Bearer ')) {
      if (this.revoked || authorization !== `Bearer ${MOCK_TOKEN}`) throw new Failure(401, 'InvalidAuthenticationInfo', 'Lifetime validation failed. The token is expired.')
      return
    }
    const canonical = Object.keys(headers).filter(k => k.startsWith('x-ms-')).sort().map(k => `${k}:${headers[k]}\n`).join('')
    const parameters = [...new Set(url.searchParams.keys())].sort().map(k => `\n${k}:${url.searchParams.getAll(k).sort().join(',')}`).join('')
    const h = (name: string) => (headers[name] ?? '') as string
    const text = `${r.method}\n${h('content-encoding')}\n${h('content-language')}\n${h('content-length') === '0' ? '' : h('content-length')}\n${h('content-md5')}\n${h('content-type')}\n\n${h('if-modified-since')}\n${h('if-match')}\n${h('if-none-match')}\n${h('if-unmodified-since')}\n${h('range')}\n${canonical}/${MOCK_ACCOUNT}${url.pathname}${parameters}`
    if (authorization !== `SharedKey ${MOCK_ACCOUNT}:${hmac(MOCK_KEY, text)}`) throw new Failure(403, 'AuthenticationFailed', 'Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.')
  }

  /** Service SAS, version 2020-12-06 and later. */
  #checkSas(url: URL): void {
    const q = (name: string) => url.searchParams.get(name) ?? ''
    const [, container, ...rest] = decodeURIComponent(url.pathname).split('/')
    const resource = `/blob/${MOCK_ACCOUNT}/${container}${q('sr') === 'c' ? '' : '/' + rest.join('/')}`
    const time = q('sr') === 'bv' ? q('versionid') : q('sr') === 'bs' ? q('snapshot') : ''
    const text = `${q('sp')}\n${q('st')}\n${q('se')}\n${resource}\n${q('si')}\n${q('sip')}\n${q('spr')}\n${q('sv')}\n${q('sr')}\n${time}\n\n\n\n\n\n`
    if (q('sig') !== hmac(MOCK_KEY, text)) throw new Failure(403, 'AuthenticationFailed', 'Server failed to authenticate the request. Signature did not match.')
    if (Date.parse(q('se')) < Date.now()) throw new Failure(403, 'AuthenticationFailed', 'Signature not valid in the specified time frame')
  }

  #validate(r: Request): void {
    const allowed = OPERATIONS[r.operation]
    if (!allowed) throw new Failure(400, 'UnsupportedHttpVerb', `Unknown operation ${r.operation}`)
    for (const name of r.url.searchParams.keys()) if (!allowed.query.includes(name) && !SAS_FIELDS.includes(name)) throw new Failure(400, 'UnsupportedQueryParameter', `Unexpected query parameter ${name} for ${r.operation}`)
    for (const name of Object.keys(r.headers)) {
      if (name.startsWith('x-ms-') && !COMMON.includes(name) && !allowed.headers?.includes(name) && !(allowed.metadata && name.startsWith('x-ms-meta-'))) throw new Failure(400, 'UnsupportedHeader', `Unexpected header ${name} for ${r.operation}`)
      if (name.startsWith('x-uploadduck')) throw new Failure(400, 'UnsupportedHeader', name)
    }
    if (r.headers['x-ms-version'] !== VERSION) throw new Failure(400, 'InvalidHeaderValue', 'x-ms-version')
    if (['PUT', 'POST', 'PATCH'].includes(r.method) && r.headers['content-length'] === undefined) throw new Failure(411, 'MissingContentLengthHeader')
    if (r.headers['if-none-match'] !== undefined && r.headers['if-none-match'] !== '*') throw new Failure(400, 'InvalidHeaderValue')
  }

  #metadata(r: Request): Record<string, string> {
    const out: Record<string, string> = {}
    for (let i = 0; i < r.raw.length; i += 2) if (/^x-ms-meta-/i.test(r.raw[i]!)) {
      const name = r.raw[i]!.slice(10)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Failure(400, 'InvalidMetadata')
      out[name] = r.raw[i + 1]!
    }
    return out
  }
  #content(r: Request): Record<string, string> {
    return Object.fromEntries(STORED.filter(k => k !== 'x-ms-blob-content-md5' && r.headers[k] !== undefined).map(k => [k.slice('x-ms-blob-'.length), r.headers[k] as string]))
  }
  #guard(r: Request): void { if (r.headers['if-none-match'] === '*' && this.node(r.container, r.key)) throw new Failure(409, r.dfs ? 'PathAlreadyExists' : 'BlobAlreadyExists', 'The specified blob already exists.') }
  #unchanged(r: Request, n: Node): void { if (r.headers['if-match'] !== undefined && r.headers['if-match'] !== n.etag) throw new Failure(412, 'ConditionNotMet', 'The condition specified using HTTP conditional header(s) is not met.') }
  #blockKey(r: Request): string { return `${r.container}/${r.key}` }

  /** Properties as response headers. */
  #describe(n: Node): Record<string, string | number | undefined> {
    const mode = this.#permissions(n)
    return {
      ...n.content, ...Object.fromEntries(Object.entries(n.metadata).map(([k, v]) => [`x-ms-meta-${k}`, v])), etag: n.etag, 'last-modified': n.modified.toUTCString(), 'x-ms-creation-time': n.created.toUTCString(),
      'x-ms-blob-type': n.type, 'x-ms-resource-type': n.directory ? 'directory' : 'file', 'x-ms-owner': n.owner, 'x-ms-group': n.group, 'x-ms-permissions': mode, 'x-ms-acl': n.acl, 'x-ms-server-encrypted': 'true',
      'x-ms-access-tier': 'Hot', 'x-ms-access-tier-inferred': 'true', 'content-md5': n.md5, 'content-length': n.data.length, 'x-ms-tag-count': n.tags && [...new URLSearchParams(n.tags)].length,
      ...(n.copy && { 'x-ms-copy-id': n.copy.id, 'x-ms-copy-status': n.copy.status, 'x-ms-copy-status-description': n.copy.description }),
    }
  }
  /** Named entries are limited by the mask, which takes the place of the group. */
  #permissions(n: Node): string {
    const entries = n.acl.split(',').filter(e => !e.startsWith('default:')).map(e => e.split(':'))
    const of = (type: string) => entries.find(e => e[0] === type && !e[1])?.[2]
    return `${of('user')}${of('mask') ?? of('group')}${of('other')}${entries.some(e => e[1]) || of('mask') ? '+' : ''}`
  }

  /** Moves or deletes everything in a folder in `portions` steps. */
  #continue(r: Request, finish: () => void): Record<string, string | undefined> {
    this.#pending = r.url.searchParams.has('continuation') ? this.#pending - 1 : this.portions - 1
    if (this.#pending > 0) return { 'x-ms-continuation': `token==${this.#pending}` }
    finish()
    return {}
  }

  async #run(r: Request): Promise<Reply> {
    const { operation, container, key, headers, body } = r, q = r.url.searchParams
    switch (operation) {
      case 'GET account':
        if (this.refuseAccountInfo && q.has('sig')) throw new Failure(403, this.refuseAccountInfo, 'Server failed to authenticate the request.')
        if (this.denyAccountInfo) throw new Failure(403, 'AuthorizationPermissionMismatch', 'This request is not authorized to perform this operation using this permission.')
        return { status: 200, headers: { 'x-ms-sku-name': 'Standard_LRS', 'x-ms-account-kind': 'StorageV2', 'x-ms-is-hns-enabled': String(this.hierarchical) } }
      case 'GET containers':
        return { status: 200, body: `<?xml version="1.0" encoding="utf-8"?><EnumerationResults><Containers>${[...this.containers.keys()].map(n => `<Container>${el('Name', n)}<Properties>${el('Last-Modified', new Date().toUTCString())}${el('Etag', '"0x1"')}</Properties></Container>`).join('')}</Containers><NextMarker /></EnumerationResults>` }
      case 'PUT container':
        if (this.containers.has(container)) throw new Failure(409, 'ContainerAlreadyExists')
        this.containers.set(container, new Map())
        return { status: 201 }
      case 'HEAD container': this.#container(container); if (this.denyContainerInfo) throw new Failure(403, 'AuthorizationPermissionMismatch'); return { status: 200, headers: { etag: '"0x1"', 'last-modified': new Date().toUTCString() } }
      case 'GET tags': return { status: 200, body: `<?xml version="1.0" encoding="utf-8"?><Tags><TagSet>${[...new URLSearchParams(this.#path(r).tags ?? '')].map(([k, v]) => `<Tag>${el('Key', k)}${el('Value', v)}</Tag>`).join('')}</TagSet></Tags>` }
      case 'DELETE container': this.#container(container); this.containers.delete(container); return { status: 202 }
      case 'HEAD filesystem': this.#container(container); if (this.denyContainerInfo) throw new Failure(403, 'AuthorizationPermissionMismatch'); return { status: 200, headers: { 'x-ms-namespace-enabled': 'true' } }
      case 'GET list': if (q.has('sig') && !q.get('sp')!.includes('l')) throw new Failure(403, 'AuthorizationPermissionMismatch'); return { status: 200, headers: { 'content-type': 'application/xml' }, body: this.#list(r) }
      case 'PUT blob': {
        this.#container(container)
        this.#guard(r)
        if (key.endsWith('/')) throw new Failure(400, 'InvalidUri', 'Paths of accounts with a hierarchical namespace cannot end with a slash')
        if (headers['x-ms-blob-type'] !== 'BlockBlob') throw new Failure(400, 'InvalidHeaderValue', 'x-ms-blob-type')
        const checksum = md5(body)
        if ((headers['x-ms-blob-content-md5'] ?? checksum) !== checksum) throw new Failure(400, 'Md5Mismatch', 'The MD5 value specified in the request did not match with the MD5 value calculated by the server.')
        const node = this.#node(body, { content: this.#content(r), metadata: this.#metadata(r) })
        this.#store(container, key, node)
        return { status: 201, headers: { etag: node.etag, 'last-modified': node.modified.toUTCString(), 'content-md5': checksum } }
      }
      case 'HEAD blob': {
        if (q.has('sig') && !q.get('sp')!.includes('r')) throw new Failure(403, 'AuthorizationPermissionMismatch')
        const n = this.#path(r)
        if (n.copy?.status === 'pending' && --n.copy.polls <= 0) { n.copy.status = this.failCopy ? 'failed' : 'success'; if (this.failCopy) n.copy.description = this.failCopy; else { n.data = n.copy.data; n.md5 = md5(n.data) } }
        return { status: 200, headers: this.#describe(n) }
      }
      case 'GET blob': {
        const n = this.#path(r)
        const range = /^bytes=(\d+)-(\d*)$/.exec(headers['x-ms-range'] as string ?? '')
        if (!range) return { status: 200, headers: this.#describe(n), body: n.data }
        const from = Number(range[1]), to = range[2] ? Number(range[2]) + 1 : Infinity
        if (from >= n.data.length) throw new Failure(416, 'InvalidRange', 'The range specified is invalid for the current size of the resource.')
        const wantsMd5 = headers['x-ms-range-get-content-md5'] === 'true'
        if (wantsMd5 && to - from > 4 * 1024 * 1024) throw new Failure(400, 'OutOfRangeQueryParameterValue')
        const part = n.data.subarray(from, to)
        const { 'content-md5': _, ...described } = this.#describe(n)
        return { status: 206, headers: { ...described, 'content-length': part.length, 'content-md5': wantsMd5 ? this.corruptRange ? md5(Buffer.from('other')) : md5(part) : undefined }, body: part }
      }
      case 'DELETE blob': {
        const uncommitted = !this.node(container, key) && this.#blocks.delete(this.#blockKey(r))
        if (uncommitted) return { status: 202 }
        const n = this.#path(r), paths = this.#container(container), limit = headers['if-unmodified-since']
        if (limit !== undefined && Math.floor(n.modified.getTime() / 1000) * 1000 > Date.parse(limit as string)) throw new Failure(412, 'ConditionNotMet')
        this.#unchanged(r, n)
        if (n.directory && [...paths.keys()].some(p => p.startsWith(key + '/'))) throw new Failure(409, 'DirectoryIsNotEmpty')
        paths.delete(key)
        this.deleted.push({ container, path: key, id: String(133000000000000000n + BigInt(++this.#counter)), node: n })
        return { status: 202 }
      }
      case 'PUT undelete': {
        const source = /^(.+)\?deletionid=(\d+)$/.exec(headers['x-ms-undelete-source'] as string ?? '')
        const found = source && this.deleted.find(d => d.container === container && d.path === decodeURIComponent(source[1]!) && d.id === source[2])
        if (!found) throw new Failure(404, 'BlobNotFound')
        this.deleted = this.deleted.filter(d => d !== found)
        this.#store(container, key, found.node)
        return { status: 200 }
      }
      case 'PUT metadata': {
        const n = this.#path(r), metadata = this.#metadata(r)
        this.#unchanged(r, n)
        n.etag = `"0x${++this.#counter}"`
        if (n.directory && metadata.hdi_isfolder !== 'true') throw new Failure(400, 'InvalidMetadata', 'The folder marker was dropped')
        n.metadata = metadata
        return { status: 200 }
      }
      case 'PUT properties': { const n = this.#path(r); this.#unchanged(r, n); n.etag = `"0x${++this.#counter}"`; n.content = this.#content(r); const sum = headers['x-ms-blob-content-md5'] as string | undefined; if (sum) n.md5 = sum; else delete n.md5; return { status: 200, headers: { etag: n.etag } } }
      case 'PUT block': {
        const existing = this.node(container, key)
        if (existing && (existing.dfs || existing.type !== 'BlockBlob')) throw new Failure(409, 'InvalidBlobType', 'The blob type is invalid for this operation.')
        const id = q.get('blockid')!, blocks = this.#blocks.get(this.#blockKey(r)) ?? new Map<string, Buffer>()
        if (Buffer.from(id, 'base64').length > 64 || [...blocks.keys()].some(k => k.length !== id.length)) throw new Failure(400, 'InvalidBlobOrBlock', 'The specified blob or block content is invalid.')
        if (headers['content-md5'] !== undefined && headers['content-md5'] !== md5(body)) throw new Failure(400, 'Md5Mismatch')
        this.#blocks.set(this.#blockKey(r), blocks.set(id, body))
        return { status: 201 }
      }
      case 'GET blocklist': {
        const blocks = this.#blocks.get(this.#blockKey(r))
        this.#container(container)
        if (!blocks && this.#path(r).type !== 'BlockBlob') throw new Failure(409, 'InvalidBlobType', 'The blob type is invalid for this operation.')
        return { status: 200, body: `<?xml version="1.0" encoding="utf-8"?><BlockList><CommittedBlocks />${`<UncommittedBlocks>${[...blocks ?? []].map(([id, d]) => `<Block>${el('Name', id)}${el('Size', d.length)}</Block>`).join('')}</UncommittedBlocks>`}</BlockList>` }
      }
      case 'PUT blocklist': {
        const blocks = this.#blocks.get(this.#blockKey(r))
        const data = [...body.toString().matchAll(/<(?:Latest|Uncommitted)>([^<]+)</g)].map(m => { const d = blocks?.get(m[1]!); if (!d) throw new Failure(400, 'InvalidBlockList'); return d })
        const { md5: _, ...node } = this.#node(Buffer.concat(data), { content: this.#content(r), metadata: this.#metadata(r) })
        const sum = headers['x-ms-blob-content-md5'] as string | undefined
        this.#store(container, key, { ...node, ...(sum && { md5: sum }) })
        this.#blocks.delete(this.#blockKey(r))
        return { status: 201, headers: { etag: node.etag, 'last-modified': node.modified.toUTCString() } }
      }
      case 'PUT copy': return this.#copy(r)
      case 'PUT copy abort': {
        const n = this.#path(r)
        if (headers['x-ms-copy-action'] !== 'abort' || n.copy?.id !== q.get('copyid')) throw new Failure(409, 'CopyIdMismatch')
        if (n.copy.status !== 'pending') throw new Failure(409, 'NoPendingCopyOperation')
        n.copy.status = 'aborted'
        return { status: 204 }
      }
      case 'POST batch': return this.#batch(r)
      case 'PUT directory':
        this.#guard(r)
        this.#store(container, key, this.#folder())
        return { status: 201 }
      case 'PUT rename': return this.#rename(r)
      case 'DELETE path': {
        const n = this.#path(r), paths = this.#container(container)
        if (n.directory && q.get('recursive') !== 'true') throw new Failure(400, 'MissingRequiredQueryParameter')
        return { status: 200, headers: this.#continue(r, () => { for (const p of [...paths.keys()]) if (p === key || p.startsWith(key + '/')) paths.delete(p) }) }
      }
      case 'HEAD access': { if (q.get('action') !== 'getAccessControl') throw new Failure(400, 'InvalidQueryParameterValue'); const n = this.#path(r); return { status: 200, headers: { 'x-ms-acl': n.acl, 'x-ms-owner': n.owner, 'x-ms-group': n.group, 'x-ms-permissions': this.#permissions(n) } } }
      case 'PATCH access': return this.#access(r)
    }
    throw new Failure(400, 'UnsupportedHttpVerb', operation)
  }

  #access(r: Request): Reply {
    const n = this.#path(r), acl = r.headers['x-ms-acl'] as string | undefined, permissions = r.headers['x-ms-permissions'] as string | undefined
    if (r.url.searchParams.get('action') !== 'setAccessControl' || (acl && permissions)) throw new Failure(400, 'InvalidInput')
    if (permissions !== undefined) {
      if (!/^[01][0-7]{3}$/.test(permissions)) throw new Failure(400, 'InvalidPermission')
      const s = symbolic(permissions)
      n.acl = `user::${s.slice(0, 3)},group::${s.slice(3, 6)},other::${s.slice(6)}`
    }
    if (acl !== undefined) {
      const entries = acl.split(',')
      if (!entries.every(e => /^(default:)?(user|group|mask|other):[^:]*:[r-][w-][x-]$/.test(e)) || !['user::', 'group::', 'other::'].every(t => entries.some(e => e.startsWith(t)))) throw new Failure(400, 'InvalidAccessControlList')
      n.acl = acl
    }
    n.owner = r.headers['x-ms-owner'] as string ?? n.owner
    n.group = r.headers['x-ms-group'] as string ?? n.group
    return { status: 200 }
  }

  #rename(r: Request): Reply {
    const source = r.headers['x-ms-rename-source'] as string
    const url = new URL(`http://${MOCK_ACCOUNT}.dfs.core.windows.net${source}`)
    if (!/^\/[^/]+\/.+/.test(source) || (r.url.searchParams.has('sig') && !url.searchParams.has('sig'))) throw new Failure(400, 'InvalidSourceUri', 'The source URI is invalid.')
    if (url.searchParams.has('sig')) this.#checkSas(url)
    const [, fromContainer, ...rest] = url.pathname.split('/')
    const from = decodeURIComponent(rest.join('/')), origin = this.#container(decodeURIComponent(fromContainer!)), target = this.#container(r.container)
    const node = origin.get(from), existing = target.get(r.key)
    if (!node) throw new Failure(404, 'SourcePathNotFound', 'The source path for a rename operation does not exist.')
    this.#guard(r)
    if (origin === target && r.key.startsWith(from + '/')) throw new Failure(409, 'InvalidRenameSourcePath')
    if (parentOf(r.key) && !target.get(parentOf(r.key))?.directory) throw new Failure(404, 'RenameDestinationParentPathNotFound', 'The parent directory of the destination path does not exist.')
    if (existing && existing.directory !== node.directory) throw new Failure(409, 'InvalidSourceOrDestinationResourceType')
    if (existing?.directory) throw new Failure(409, 'DestinationPathExists')
    return { status: 201, headers: this.#continue(r, () => {
      for (const [p, n] of [...origin]) if (p === from || p.startsWith(from + '/')) { origin.delete(p); target.set(r.key + p.slice(from.length), n) }
    }) }
  }

  #copy(r: Request): Reply {
    this.#guard(r)
    const url = new URL(r.headers['x-ms-copy-source'] as string)
    const sync = r.headers['x-ms-requires-sync'] === 'true'
    if (sync) {
      if (this.denySyncCopy) throw new Failure(403, 'CannotVerifyCopySource', 'This request is not authorized to perform this operation.')
      if (r.headers['x-ms-copy-source-authorization'] !== undefined ? r.headers['x-ms-copy-source-authorization'] !== `Bearer ${MOCK_TOKEN}` : !url.searchParams.has('sig')) throw new Failure(401, 'CannotVerifyCopySource')
    }
    if (url.searchParams.has('sig')) this.#checkSas(url)
    const [, container, ...rest] = decodeURIComponent(url.pathname).split('/')
    const source = this.node(container!, rest.join('/'))
    if (!source) throw new Failure(404, 'CannotVerifyCopySource', 'The specified resource does not exist.')
    const expected = r.headers['x-ms-source-if-match']
    if (expected !== undefined && expected !== source.etag) throw new Failure(412, 'SourceConditionNotMet', 'The source condition specified using HTTP conditional header(s) is not met.')
    const existing = this.node(r.container, r.key)
    if (existing && existing.type !== source.type) throw new Failure(409, 'InvalidBlobType', 'The blob type is invalid for this operation.')
    const id = `copy-${++this.#counter}`, pending = !sync && this.copyPolls > 0, tags = r.headers['x-ms-tags'] as string | undefined
    const node = this.#node(pending ? Buffer.alloc(0) : source.data, { type: source.type, content: { ...source.content }, metadata: { ...source.metadata }, ...(tags && { tags }), copy: { id, status: pending ? 'pending' : 'success', polls: this.copyPolls, data: source.data } })
    this.#store(r.container, r.key, node)
    return { status: 202, headers: { 'x-ms-copy-id': id, 'x-ms-copy-status': node.copy!.status, etag: node.etag } }
  }

  async #batch(r: Request): Promise<Reply> {
    if (this.denyBatch) throw new Failure(403, 'AuthorizationPermissionMismatch')
    const boundary = /^multipart\/mixed; boundary=(batch_[\w-]+)$/.exec(r.headers['content-type'] ?? '')?.[1]
    const parts = r.body.toString().split(`--${boundary}`)
    if (!boundary || parts.at(-1) !== '--\r\n' || parts.length > 258) throw new Failure(400, 'InvalidInput')
    const answers = await Promise.all(parts.slice(1, -1).map(async part => {
      const match = /^\r\nContent-Type: application\/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: (\d+)\r\n\r\nDELETE (\S+) HTTP\/1\.1\r\n((?:[^\r\n]+: [^\r\n]+\r\n)+)\r\n$/.exec(part)
      if (!match) throw new Failure(400, 'InvalidInput', 'Malformed part')
      const headers = Object.fromEntries(match[3]!.trim().split('\r\n').map(l => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 2)]))
      if (headers['x-ms-version']) throw new Failure(400, 'InvalidInput', 'Parts must not have a version')
      const path = decodeURIComponent(match[2]!.split('?')[0]!)
      let answer: Reply
      if (this.busy.delete(path)) answer = { status: 503, headers: { 'x-ms-error-code': 'ServerBusy' }, body: '<Error><Code>ServerBusy</Code><Message>The server is busy.</Message></Error>' }
      else {
        const url = new URL(`http://${r.url.host}${match[2]}`)
        const sub: Request = { method: 'DELETE', url, headers, raw: [], body: Buffer.alloc(0), dfs: false, container: r.container, key: path.split('/').slice(2).join('/'), operation: 'DELETE blob' }
        try {
          if (path.split('/')[1] !== r.container) throw new Failure(400, 'InvalidInput')
          this.#authorize(sub)
          answer = await this.#run(sub)
        } catch (e) { const f = e as Failure; answer = { status: f.status, headers: { 'x-ms-error-code': f.code }, body: `<Error><Code>${f.code}</Code><Message>${f.message}\nRequestId:1</Message></Error>` } }
      }
      const lines = [`HTTP/1.1 ${answer.status} ${answer.status < 300 ? 'Accepted' : 'Error'}`, ...Object.entries(answer.headers ?? {}).map(([k, v]) => `${k}: ${v}`)]
      return `--batchresponse_1\r\nContent-Type: application/http\r\nContent-ID: ${match[1]}\r\n\r\n${lines.join('\r\n')}\r\n\r\n${answer.body ?? ''}\r\n`
    }))
    return { status: 202, headers: { 'content-type': 'multipart/mixed; boundary=batchresponse_1' }, body: `${answers.join('')}--batchresponse_1--` }
  }

  #list(r: Request): string {
    const q = r.url.searchParams, prefix = q.get('prefix') ?? '', include = (q.get('include') ?? '').split(',')
    if (q.has('showonly') && (q.get('showonly') !== 'deleted' || include.includes('deleted'))) throw new Failure(400, 'InvalidQueryParameterValue')
    if (include.includes('versions')) throw new Failure(409, 'FeatureNotYetSupportedForHierarchicalNamespaceAccounts', 'Blob versioning is not supported')
    const paths = this.#container(r.container)
    const middle = parentOf(prefix)
    if (middle && paths.get(middle) && !paths.get(middle)!.directory) throw new Failure(409, 'PathConflict')
    const all: { name: string; node: Node; id?: string }[] = q.has('showonly') ? this.deleted.filter(d => d.container === r.container).map(d => ({ name: d.path, node: d.node, id: d.id })) : [...paths].map(([name, node]) => ({ name, node }))
    const seen = new Set<string>()
    const entries = all.filter(e => e.name.startsWith(prefix)).sort((a, b) => a.name < b.name ? -1 : 1).flatMap(({ name, node, id }) => {
      const rest = name.slice(prefix.length), nested = q.get('delimiter') === '/' && rest.includes('/')
      const properties = `<Properties>${el('Creation-Time', node.created.toUTCString())}${el('Last-Modified', node.modified.toUTCString())}${el('Etag', node.etag.replaceAll('"', ''))}${el('ResourceType', node.directory ? 'directory' : 'file')}${include.includes('permissions') ? el('Owner', node.owner) + el('Group', node.group) + el('Permissions', this.#permissions(node)) + el('Acl', node.acl) : ''}${el('Content-Length', node.data.length)}${el('Content-Type', node.content['content-type'])}${el('Content-MD5', node.md5)}${el('BlobType', node.type)}${el('AccessTier', 'Hot')}</Properties>`
      const metadata = include.includes('metadata') ? `<Metadata>${Object.entries(node.metadata).map(([k, v]) => el(k, v)).join('')}</Metadata>` : ''
      if (nested || (node.directory && q.get('delimiter') === '/')) {
        const folder = prefix + (nested ? rest.slice(0, rest.indexOf('/')) : rest) + '/'
        if (seen.has(folder)) return []
        seen.add(folder)
        return [`<BlobPrefix>${el('Name', folder)}${nested ? '' : properties}</BlobPrefix>`]
      }
      return [`<Blob>${el('Name', name)}${id ? `<Deleted>true</Deleted>${el('DeletionId', id)}` : ''}${properties}${metadata}</Blob>`]
    })
    const size = Math.min(Number(q.get('maxresults') ?? 5000), 5), start = this.sameMarker ? 0 : Number(q.get('marker') ?? 0)
    const next = start + size < entries.length ? String(start + size) : ''
    return `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ContainerName="${r.container}"><Blobs>${entries.slice(start, start + size).join('')}</Blobs>${this.sameMarker ? el('NextMarker', 'same') : next ? el('NextMarker', next) : '<NextMarker />'}</EnumerationResults>`
  }
}
