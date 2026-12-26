import { createDecipheriv, createHash, createPrivateKey, privateDecrypt, constants, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { findOperation, validate } from './schema.ts'

/* In-memory DRACOON server. Every request and every answer is checked against the API description of the vendor. */

interface Key { key: string; iv: string; tag: string; version: string }
interface Pair { privateKeyContainer: { version: string; privateKey: string }; publicKeyContainer: { version: string; publicKey: string } }
interface User { id: number; userName: string; firstName: string; lastName: string; email: string; password: string; pairs: Pair[] }
type Permission = 'manage' | 'read' | 'create' | 'change' | 'delete' | 'manageDownloadShare' | 'manageUploadShare' | 'readRecycleBin' | 'restoreRecycleBin' | 'deleteRecycleBin'
interface Node {
  id: number; type: 'room' | 'folder' | 'file'; name: string; parentId: number; referenceId: number
  content: Buffer; created: number; updated: number; timestampCreation: number; timestampModification: number
  classification: number; notes: string; expireAt?: number; quota?: number; encrypted: boolean; version: number
  /** Rooms: user ids with access. */
  members: number[]
  keys: { userId: number; key: Key }[]
  deleted?: { at: number; path: string }
}
interface Upload { id: string; token: string; request: any; direct: boolean; content: Buffer; parts: Map<number, { size: number; etag?: string; content?: Buffer }>; state?: 'finishing' | 'done' | 'error'; polls: number; node?: Node; error?: any; complete?: any }
interface Reply { status: number; body?: unknown; raw?: Buffer; headers?: Record<string, string>; /** Closes the connection after `raw`. */ cut?: boolean }
export interface Seen { method: string; path: string; query: Record<string, string>; body: any; headers: http.IncomingHttpHeaders }

class ApiFailure extends Error {
  readonly reply: Reply
  constructor(status: number, errorCode?: number, debugInfo = 'details') {
    super(`${status} ${errorCode}`)
    this.reply = { status, body: { code: status, message: http.STATUS_CODES[status], debugInfo, errorCode: errorCode ?? null } }
  }
}
const MB = 1024 * 1024
const NAMES = /[\\<>:"|?*/]|^-|\.$|^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\..*)?$/i
const ALL: Permission[] = ['manage', 'read', 'create', 'change', 'delete', 'manageDownloadShare', 'manageUploadShare', 'readRecycleBin', 'restoreRecycleBin', 'deleteRecycleBin']

export class DracoonServer {
  version = '5.64.0'
  s3 = true
  /** Older servers know no key pair lists, algorithms and upload tokens, and find names by a part of them. */
  legacy = false
  users: User[] = [{ id: 1, userName: 'jane', firstName: 'Jane', lastName: 'Doe', email: 'jane@example.net', password: 'secret', pairs: [] }]
  nodes = new Map<number, Node>()
  uploads = new Map<string, Upload>()
  shares: any[] = []
  mails: any[] = []
  /** Access token to user. */
  tokens = new Map<string, User>([['test-token', this.users[0]!]])
  refreshTokens = new Map<string, User>()
  passwordFlow = true
  downloads = new Map<string, Node>()
  denied = new Set<Permission>()
  customer = { spaceLimit: 1000 * MB, spaceUsed: 10 * MB }
  seen: Seen[] = []
  /** Requests or answers that the API description does not allow. */
  violations: string[] = []
  /** Answers instead of the server when it returns something. */
  intercept: ((request: Seen) => Reply | undefined) | undefined
  /** Runs before a request is executed. */
  before: ((request: Seen) => Promise<void>) | undefined
  /** Requests that are executed, but whose answer gets lost. */
  drop: ((request: Seen) => boolean) | undefined
  /** The total of missing file keys only tells whether there are more. */
  vagueTotals = false
  /** Requests that are never answered. */
  stall: ((request: Seen) => boolean) | undefined
  readonly #api = http.createServer((q, s) => void this.#serve(q, s, seen => this.#handle(seen.request, seen.data)))
  readonly #storage = http.createServer((q, s) => void this.#serve(q, s, seen => this.#store(seen.request, seen.data)))
  #next = 100
  #clock = Date.UTC(2024, 0, 1)

  get port(): number { return (this.#api.address() as AddressInfo).port }
  get url(): string { return `http://127.0.0.1:${this.port}` }
  get me(): User { return this.users[0]! }
  async start(): Promise<this> {
    for (const server of [this.#api, this.#storage]) await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    return this
  }
  async stop(): Promise<void> {
    for (const server of [this.#api, this.#storage]) { server.closeAllConnections(); await new Promise(r => server.close(r)) }
  }
  requests(route: string): Seen[] { const [method, path] = route.split(' '); return this.seen.filter(r => r.method === method && findOperation(r.method, r.path)?.route === path) }

  // ---- state

  room(name: string, options: Partial<Node> = {}): Node { return this.#add({ type: 'room', name, parentId: 0, members: [this.me.id], ...options }) }
  addUser(id: number, name: string, pairs: Pair[] = []): User {
    const user: User = { id, userName: name, firstName: name, lastName: 'Example', email: `${name}@example.net`, password: name, pairs }
    this.users.push(user)
    return user
  }
  addFile(parentId: number, name: string, content: Buffer, keys: Node['keys']): Node { return this.#add({ type: 'file', name, parentId, content, keys }) }
  find(path: string): Node | undefined { return [...this.nodes.values()].find(n => !n.deleted && this.path(n) === path) }
  path(node: Node): string { return (node.parentId ? this.path(this.nodes.get(node.parentId)!) : '') + '/' + node.name }
  /** Reads an encrypted file like another client, with `node:crypto` only. */
  decrypt(node: Node, userId: number, password: string): Buffer {
    const entry = node.keys.find(k => k.userId === userId && k.key.version === 'RSA-4096/AES-256-GCM')
    if (!entry) throw new Error(`User ${userId} has no key`)
    const pair = this.users.find(u => u.id === userId)!.pairs.find(p => p.privateKeyContainer.version === 'RSA-4096')!
    const privateKey = createPrivateKey({ key: pair.privateKeyContainer.privateKey, passphrase: password })
    const key = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(entry.key.key, 'base64'))
    const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(entry.key.iv, 'base64')).setAuthTag(Buffer.from(entry.key.tag, 'base64'))
    return Buffer.concat([cipher.update(node.content), cipher.final()])
  }

  #now(): number { return this.#clock += 1000 }
  #add(node: Partial<Node> & Pick<Node, 'type' | 'name' | 'parentId'>): Node {
    const id = ++this.#next, now = this.#now()
    const created: Node = { id, referenceId: id, content: Buffer.alloc(0), created: now, updated: now, timestampCreation: now, timestampModification: now, classification: 2, notes: '', encrypted: this.nodes.get(node.parentId)?.encrypted ?? false, version: now, members: [], keys: [], ...node }
    this.nodes.set(id, created)
    this.#touch(created)
    return created
  }
  #touch(node: Node): void { const version = this.#now(); for (let n: Node | undefined = node; n; n = this.nodes.get(n.parentId)) n.version = version }
  #children(id: number): Node[] { return [...this.nodes.values()].filter(n => !n.deleted && n.parentId === id) }
  #live(id: number, code = -41000): Node { const node = this.nodes.get(id); if (!node || node.deleted || !this.#visible(node)) throw new ApiFailure(404, code, 'Node not found'); return node }
  /** False below deleted folders. */
  #visible(node: Node): boolean { for (let n: Node | undefined = node; n; n = this.nodes.get(n.parentId)) if (n.deleted) return false; return true }
  #roomOf(node: Node): Node { let n = node; while (n.type !== 'room') n = this.nodes.get(n.parentId)!; return n }
  #require(...permissions: Permission[]): void { for (const p of permissions) if (this.denied.has(p)) throw new ApiFailure(403, undefined, `Missing permission ${p}`) }
  #sibling(parentId: number, name: string): Node | undefined { return this.#children(parentId).find(n => n.name.toLowerCase() === name.toLowerCase()) }
  #name(name: string): void { if (NAMES.test(name) || !name) throw new ApiFailure(400, -40755, 'Bad node name'); if (name.length > 150) throw new ApiFailure(400, -80007, 'Maximum allowed length is exceeded') }

  #delete(node: Node): void {
    this.#touch(node)
    if (node.type === 'room') { for (const child of [...this.nodes.values()].filter(n => n.parentId === node.id)) this.#delete(child); this.nodes.delete(node.id) } else node.deleted = { at: this.#now(), path: this.#parentPath(node) }
  }
  #parentPath(node: Node): string { return node.parentId ? this.path(this.nodes.get(node.parentId)!) + '/' : '/' }

  /** Returns the final name. The replaced file moves to the recycle bin. */
  #place(parentId: number, name: string, type: Node['type'], strategy: string | undefined, keepShareLinks: boolean | undefined, self?: Node): { name: string; replaced?: Node } {
    this.#name(name)
    if (keepShareLinks && strategy !== 'overwrite') throw new ApiFailure(400, -80034, 'Keeping Share Links is only allowed with conflict mode overwrite')
    const existing = this.#sibling(parentId, name)
    if (!existing || existing === self) return { name }
    if (strategy === 'fail') throw new ApiFailure(409, -41001, 'Node exists already')
    if (strategy === 'overwrite') {
      if (existing.type !== 'file' || type !== 'file') throw new ApiFailure(409, -40010, 'Container cannot be overwritten')
      this.#require('delete')
      this.#delete(existing)
      return { name, replaced: existing }
    }
    for (let i = 1; ; i++) { const candidate = name.replace(/(\.[^.]*)?$/, ` (${i})$1`); if (!this.#sibling(parentId, candidate)) return { name: candidate } }
  }

  // ---- models

  #date(time: number): string { return new Date(time).toISOString() }
  #userInfo(u: User) { return { id: u.id, userType: 'internal', avatarUuid: '00000000-0000-0000-0000-000000000000', userName: u.userName, firstName: u.firstName, lastName: u.lastName, email: u.email } }
  #permissions() { return Object.fromEntries(ALL.map(p => [p, !this.denied.has(p)])) }
  #size(node: Node): number { return node.type === 'file' ? node.content.length : this.#children(node.id).reduce((sum, n) => sum + this.#size(n), 0) }
  #model(n: Node) {
    return {
      id: n.id, type: n.type, name: n.name, parentId: n.parentId, parentPath: this.#parentPath(n), referenceId: n.referenceId,
      createdAt: this.#date(n.created), updatedAt: this.#date(n.updated), createdBy: this.#userInfo(this.me), updatedBy: this.#userInfo(this.me),
      timestampCreation: this.#date(n.timestampCreation), timestampModification: this.#date(n.timestampModification),
      classification: n.classification, isEncrypted: n.encrypted, permissions: this.#permissions(), branchVersion: n.version, size: this.#size(n),
      ...(n.notes && { notes: n.notes }), ...(n.expireAt && { expireAt: this.#date(n.expireAt) }), ...(n.quota && { quota: n.quota }),
      ...(n.type === 'file' && { hash: createHash('md5').update(n.content).digest('hex'), mediaType: 'application/octet-stream', fileType: n.name.split('.').pop() }),
    }
  }
  #deletedModel(n: Node) {
    return { id: n.id, referenceId: n.referenceId, parentId: n.parentId, parentPath: n.deleted!.path, type: n.type, name: n.name, isEncrypted: n.encrypted, size: this.#size(n), createdAt: this.#date(n.created), updatedAt: this.#date(n.updated), deletedAt: this.#date(n.deleted!.at) }
  }
  #page<T>(items: T[], query: Record<string, string>, max = 500) {
    const offset = Number(query.offset ?? 0), limit = Number(query.limit ?? max)
    if (offset < 0 || limit < 1 || limit > max) throw new ApiFailure(400, -80024, 'Invalid range parameters')
    return { range: { offset, limit, total: items.length }, items: items.slice(offset, offset + limit) }
  }
  /** `FIELD:OPERATOR:VALUE[:VALUE...]` joined with `|`. */
  #filter<T>(items: T[], filter: string | undefined, fields: Record<string, { operators: string[]; get: (item: T) => string }>): T[] {
    for (const term of filter?.split('|') ?? []) {
      const [name = '', operator = '', ...values] = term.split(':')
      const field = fields[name]
      if (!field?.operators.includes(operator) || !values.length) throw new ApiFailure(400, -80000, `Invalid filter ${term}`)
      items = items.filter(i => values.some(v => operator === 'eq' ? field.get(i) === v : field.get(i).toLowerCase().includes(v.toLowerCase())))
    }
    return items
  }

  // ---- transport

  async #serve(q: http.IncomingMessage, s: http.ServerResponse, handle: (seen: { request: Seen; data: Buffer }) => Reply): Promise<void> {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of q) chunks.push(chunk as Buffer)
      const data = Buffer.concat(chunks)
      const url = new URL(q.url!, 'http://localhost')
      const type = q.headers['content-type'] ?? ''
      const request: Seen = {
        method: q.method!, path: url.pathname.replace(/^\/api(?=\/)/, ''), query: Object.fromEntries(url.searchParams), headers: q.headers,
        body: type.startsWith('application/json') ? JSON.parse(data.toString()) : type.startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(data.toString())) : undefined,
      }
      this.seen.push(request)
      if (this.stall?.(request)) return
      await this.before?.(request)
      let reply: Reply
      try { reply = this.intercept?.(request) ?? handle({ request, data }) } catch (e) { if (!(e instanceof ApiFailure)) throw e; reply = e.reply }
      if (this.drop?.(request)) return void s.destroy()
      const body = reply.raw ?? (reply.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(reply.body)))
      s.writeHead(reply.status, { ...(body.length && !reply.raw && { 'content-type': 'application/json' }), 'content-length': body.length, ...reply.headers })
      if (reply.cut) s.write(body, () => s.destroy())
      else s.end(body)
    } catch (e) { if (!q.destroyed || q.complete) this.violations.push(String((e as Error).stack)); s.destroy() }
  }

  #handle(request: Seen, data: Buffer): Reply {
    if (request.path === '/oauth/token') return this.#token(request)
    const found = findOperation(request.method, request.path)
    if (!found) { this.violations.push(`${request.method} ${request.path} is not part of the API`); return { status: 404 } }
    const { route, operation, parameters } = found
    const where = `${request.method} ${route}`
    const report = (part: string, errors: string[]) => this.violations.push(...errors.map(e => `${where} ${part} ${e}`))
    const known = new Map(operation.parameters.filter(p => p.in === 'query').map(p => [p.name, p]))
    for (const [name, value] of Object.entries(request.query)) {
      const parameter = known.get(name)
      report('query', parameter ? validate(parameter.schema.type === 'integer' ? Number(value) : value, parameter.schema, name) : [`${name}: unknown`])
    }
    report('query', [...known.values()].filter(p => p.required && !(p.name in request.query)).map(p => `${p.name}: missing`))
    const schema = operation.body?.['application/json']
    if (schema) report('body', validate(request.body, schema))
    else if (!operation.body && data.length) report('body', ['not expected'])
    const user = this.tokens.get(request.headers.authorization?.replace(/^Bearer /, '') ?? '')
    const open = /^\/v4\/(public|downloads|uploads)\//.test(request.path)
    if (open && request.headers.authorization) report('header', ['the access token must not be sent'])
    if (!open && !user) return { status: 401, body: { code: 401, message: 'Unauthorized', debugInfo: null, errorCode: null } }
    const reply = this.#route(where, request, parameters, data)
    const expected = operation.responses[reply.status]
    if (!(reply.status in operation.responses)) report('answer', [`status ${reply.status} is not possible`])
    else if (expected && !reply.raw) report('answer', validate(JSON.parse(JSON.stringify(reply.body), (_key, value) => value === null ? undefined : value), expected))
    return reply
  }

  #token({ method, body, headers }: Seen): Reply {
    const fail = (status: number, error: string): Reply => ({ status, body: { error } })
    if (method !== 'POST' || headers.authorization !== 'Basic ' + Buffer.from('dracoon_legacy_scripting:').toString('base64')) return fail(401, 'invalid_client')
    if (!this.passwordFlow) return fail(400, 'unsupported_grant_type')
    const user = body.grant_type === 'password' ? this.users.find(u => u.userName === body.username && u.password === body.password) : this.refreshTokens.get(body.refresh_token)
    if (!user) return fail(400, 'invalid_grant')
    if (body.refresh_token) this.refreshTokens.delete(body.refresh_token)
    const access = randomBytes(16).toString('hex'), refresh = randomBytes(16).toString('hex')
    this.tokens.set(access, user)
    this.refreshTokens.set(refresh, user)
    return { status: 200, body: { access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: 28800, scope: 'all' } }
  }

  /** S3 storage: takes parts at pre-signed URLs. */
  #store({ method, path, query, headers }: Seen, data: Buffer): Reply {
    const upload = this.uploads.get(path.slice(1))
    const part = upload?.parts.get(Number(query.partNumber))
    const error = (status: number, code: string): Reply => ({ status, raw: Buffer.from(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`), headers: { 'content-type': 'application/xml' } })
    if (method !== 'PUT' || !upload || !part || query['X-Amz-Signature'] !== upload.token) return error(403, 'SignatureDoesNotMatch')
    if (headers.authorization || Object.keys(headers).some(h => h.startsWith('x-amz-'))) return error(400, 'InvalidArgument')
    if (headers['content-length'] === undefined) return error(411, 'MissingContentLength')
    if (data.length !== part.size) return error(403, 'SignatureDoesNotMatch')
    part.content = data
    part.etag = createHash('md5').update(data).digest('hex')
    return { status: 200, headers: { etag: `"${part.etag}"` } }
  }

  // ---- API

  #route(where: string, { query, body, headers }: Seen, parameters: Record<string, string>, data: Buffer): Reply {
    const ok = (body: unknown, status = 200): Reply => ({ status, body })
    const id = Number(Object.values(parameters)[0])
    switch (where) {
      case 'GET /v4/public/software/version': return ok({ restApiVersion: this.version, sdsServerVersion: this.version, version: this.version, buildDate: this.#date(0), scmRevisionNumber: 'x' })
      case 'GET /v4/user/ping': return { status: 200, raw: Buffer.from('OK jane') }
      case 'GET /v4/user/account': {
        const { id, userName, firstName, lastName, email } = this.me
        return ok({ id, userName, firstName, lastName, email, isLocked: false, hasManageableRooms: true, userRoles: { items: [] }, language: 'en', authData: { method: 'basic', login: userName }, lockStatus: 2, needsToChangePassword: false })
      }
      case 'GET /v4/user/account/customer': return ok({ id: 1, name: 'Example', isProviderCustomer: false, accountsLimit: 10, accountsUsed: 1, cntInternalUser: 1, cntGuestUser: 0, customerEncryptionEnabled: true, ...this.customer })
      case 'GET /v4/config/info/general': return ok({ useS3Storage: this.s3, cryptoEnabled: true, homeRoomsActive: false, subscriptionPlan: 1 })
      case 'GET /v4/config/info/policies/algorithms': {
        // Not described for this operation, but what a server without it answers.
        if (this.legacy) return { status: 404, raw: Buffer.alloc(0) }
        const list = (a: string, b: string) => [{ version: a, description: a, status: 'REQUIRED' }, { version: b, description: b, status: 'DISCOURAGED' }]
        return ok({ fileKeyAlgorithms: list('RSA-4096/AES-256-GCM', 'A'), keyPairAlgorithms: list('RSA-4096', 'A') })
      }
      case 'GET /v4/config/info/policies/passwords': return ok({ encryptionPasswordPolicies: { minLength: 8, characterRules: { mustContainCharacters: ['uppercase', 'lowercase', 'numeric', 'special'], numberOfCharacteristicsToEnforce: 3 } } })
      case 'GET /v4/user/account/keypairs': if (this.legacy) throw new ApiFailure(404); return ok(this.me.pairs)
      case 'GET /v4/user/account/keypair': if (!this.me.pairs[0]) throw new ApiFailure(404, -70020); return ok(this.me.pairs[0])
      case 'POST /v4/user/account/keypair': if (this.me.pairs.length) throw new ApiFailure(409, -70021); this.me.pairs.push(body); return { status: 204 }

      case 'GET /v4/nodes': {
        const parent = Number(query.parent_id ?? 0)
        if (parent && this.#live(parent).type === 'file') throw new ApiFailure(400, -41002)
        const items = this.#filter(this.#children(parent), query.filter, { name: { operators: this.legacy ? ['cn'] : ['cn', 'eq'], get: n => n.name }, type: { operators: ['eq'], get: n => n.type } })
        return ok(((p) => ({ ...p, items: p.items.map(n => this.#model(n)) }))(this.#page(items.sort((a, b) => a.name.localeCompare(b.name)), query)))
      }
      case 'GET /v4/nodes/search': {
        const below = (n: Node) => { for (let p = this.nodes.get(n.parentId); p; p = this.nodes.get(p.parentId)) if (p.id === Number(query.parent_id)) return true; return Number(query.parent_id) === 0 }
        const pattern = new RegExp(query.search_string!.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'), 'i')
        const items = [...this.nodes.values()].filter(n => this.#visible(n) && pattern.test(n.name) && (query.depth_level === '-1' ? below(n) : n.parentId === Number(query.parent_id)))
        return ok(((p) => ({ ...p, items: p.items.map(n => this.#model(n)) }))(this.#page(items, query)))
      }
      case 'GET /v4/nodes/{node_id}': return ok(this.#model(this.#live(id)))
      case 'DELETE /v4/nodes/{node_id}': this.#require('delete'); this.#delete(this.#live(id)); return { status: 204 }
      case 'DELETE /v4/nodes': {
        this.#require('delete')
        const nodes = (body.nodeIds as number[]).map(n => this.#live(n))
        if (new Set(nodes.map(n => n.parentId)).size !== 1) throw new ApiFailure(400, -41054)
        for (const node of nodes) this.#delete(node)
        return { status: 204 }
      }
      case 'POST /v4/nodes/rooms': {
        if (body.parentId === undefined && !body.adminIds?.length) throw new ApiFailure(400, -40006, 'At least one non-expiring admin user / group required')
        if (body.parentId !== undefined && this.#live(body.parentId).type !== 'room') throw new ApiFailure(400, -41002)
        const { name } = this.#place(body.parentId ?? 0, body.name, 'room', 'fail', false)
        return ok(this.#model(this.#add({ type: 'room', name, parentId: body.parentId ?? 0, members: body.adminIds ?? [this.me.id] })), 201)
      }
      case 'POST /v4/nodes/folders': {
        this.#require('create')
        if (this.#live(body.parentId).type === 'file') throw new ApiFailure(400, -41002)
        const { name } = this.#place(body.parentId, body.name, 'folder', 'fail', false)
        return ok(this.#model(this.#add({ type: 'folder', name, parentId: body.parentId })), 201)
      }
      case 'PUT /v4/nodes/rooms/{room_id}': case 'PUT /v4/nodes/folders/{folder_id}': case 'PUT /v4/nodes/files/{file_id}': {
        const node = this.#live(id)
        if (!where.includes(`/${node.type}s/`)) throw new ApiFailure(400, -41002)
        this.#require('change')
        if (body.name !== undefined) node.name = this.#place(node.parentId, body.name, node.type, 'fail', false, node).name
        const now = this.#now()
        node.timestampCreation = body.timestampCreation ? Date.parse(body.timestampCreation) : now
        node.timestampModification = body.timestampModification ? Date.parse(body.timestampModification) : now
        node.updated = now
        if (body.classification !== undefined) node.classification = body.classification
        if (body.notes !== undefined) node.notes = body.notes
        if (body.expiration) { if (body.expiration.enableExpiration) node.expireAt = this.#expires(body.expiration); else delete node.expireAt }
        this.#touch(node)
        return ok(this.#model(node))
      }
      case 'PUT /v4/nodes/rooms/{room_id}/config': { const node = this.#live(id); if (body.classification !== undefined) node.classification = body.classification; return ok(this.#model(node)) }
      case 'PUT /v4/nodes/rooms/{room_id}/encrypt': {
        const node = this.#live(id)
        if (this.#children(id).length) throw new ApiFailure(400, body.isEncrypted ? -40008 : -40003)
        node.encrypted = body.isEncrypted
        return ok(this.#model(node))
      }
      case 'GET /v4/nodes/rooms/{room_id}/users': {
        const { members } = this.#live(id)
        const users = this.users.filter(u => members.includes(u.id))
        const page = this.#page(users, query)
        return ok({ range: page.range, items: page.items.map(u => ({ userInfo: this.#userInfo(u), isGranted: true, id: u.id, login: u.userName, displayName: u.userName, email: u.email })) })
      }
      case 'POST /v4/nodes/{node_id}/move_to': case 'POST /v4/nodes/{node_id}/copy_to': return this.#relocate(where.endsWith('move_to'), this.#live(id, -41051), body)

      case 'GET /v4/nodes/{node_id}/deleted_nodes': {
        this.#require('readRecycleBin')
        const room = this.#live(id)
        if (room.type !== 'room') throw new ApiFailure(400, -80065)
        const groups = Map.groupBy([...this.nodes.values()].filter(n => n.deleted && this.nodes.has(n.parentId) && this.#roomOf(this.nodes.get(n.parentId)!) === room), n => `${n.parentId} ${n.type} ${n.name.toLowerCase()}`)
        const items = this.#filter([...groups.values()].map(versions => {
          const all = versions.sort((a, b) => a.deleted!.at - b.deleted!.at), last = all.at(-1)!
          return { parentId: last.parentId, parentPath: last.deleted!.path, name: last.name, type: last.type, cntVersions: all.length, firstDeletedAt: this.#date(all[0]!.deleted!.at), lastDeletedAt: this.#date(last.deleted!.at), lastDeletedNodeId: last.id }
        }), query.filter, { parentPath: { operators: ['cn'], get: i => i.parentPath }, name: { operators: ['cn'], get: i => i.name }, type: { operators: ['eq'], get: i => i.type } })
        return ok(this.#page(items, query))
      }
      case 'GET /v4/nodes/{node_id}/deleted_nodes/versions': {
        this.#require('readRecycleBin')
        this.#live(id)
        const found = [...this.nodes.values()].filter(n => n.deleted && n.parentId === id && n.type === query.type && n.name.toLowerCase() === query.name!.toLowerCase())
        const page = this.#page(found, query)
        return ok({ ...page, items: page.items.map(n => this.#deletedModel(n)) })
      }
      case 'GET /v4/nodes/deleted_nodes/{deleted_node_id}': return ok(this.#deletedModel(this.#trashed(id)))
      case 'DELETE /v4/nodes/deleted_nodes': { this.#require('deleteRecycleBin'); for (const n of (body.deletedNodeIds as number[]).map(i => this.#trashed(i))) this.nodes.delete(n.id); return { status: 204 } }
      case 'POST /v4/nodes/deleted_nodes/actions/restore': {
        this.#require('restoreRecycleBin', 'create')
        for (const node of (body.deletedNodeIds as number[]).map(i => this.#trashed(i))) {
          const { name } = this.#place(node.parentId, node.name, node.type, body.resolutionStrategy ?? 'autorename', body.keepShareLinks)
          delete node.deleted
          node.name = name
          this.#touch(node)
        }
        return { status: 204 }
      }

      case 'POST /v4/nodes/files/{file_id}/downloads': {
        this.#require('read')
        const node = this.#live(id, -40751)
        const token = randomBytes(24).toString('base64url')
        this.downloads.set(token, node)
        return ok({ downloadUrl: `${this.url}/api/v4/downloads/${token}` })
      }
      case 'GET /v4/downloads/{token}': {
        const node = this.downloads.get(parameters.token!)
        if (!node) throw new ApiFailure(401, -20502, 'Invalid (up-) download token')
        const range = /^bytes=(\d+)-(\d*)$/.exec(headers.range ?? '')
        if (!headers.range) return { status: 200, raw: node.content }
        const start = Number(range![1]), end = range![2] ? Number(range![2]) + 1 : node.content.length
        if (start >= node.content.length) throw new ApiFailure(416)
        return { status: 206, raw: node.content.subarray(start, end), headers: { 'content-range': `bytes ${start}-${Math.min(end, node.content.length) - 1}/${node.content.length}` } }
      }

      case 'POST /v4/nodes/files/uploads': {
        this.#require('create')
        const parent = this.#live(body.parentId, -40000)
        if (parent.type === 'file') throw new ApiFailure(400, -41002)
        this.#name(body.name)
        if (body.directS3Upload && !this.s3) throw new ApiFailure(400, -90030, 'S3 storage disabled')
        const { quota } = this.#roomOf(parent)
        if (quota && this.#size(this.#roomOf(parent)) + (body.size ?? 0) > quota) throw new ApiFailure(507, -40200, 'Exceeds the free node quota in room')
        const upload: Upload = { id: randomBytes(12).toString('hex'), token: randomBytes(20).toString('hex'), request: body, direct: body.directS3Upload === true, content: Buffer.alloc(0), parts: new Map(), polls: 0 }
        this.uploads.set(upload.id, upload)
        return ok({ uploadId: upload.id, uploadUrl: `${this.url}/api/v4/uploads/${upload.token}`, token: this.legacy ? '' : upload.token }, 201)
      }
      case 'POST /v4/nodes/files/uploads/{upload_id}/s3_urls': {
        const upload = this.#upload(parameters.upload_id!)
        if (!upload.direct) throw new ApiFailure(400, -90030)
        const { firstPartNumber: first, lastPartNumber: last, size } = body
        if (!(first >= 1 && last >= first && last <= 10_000 && size >= 0 && size <= 5 * 1024 * MB)) throw new ApiFailure(400, -80046, 'Invalid size')
        const { port } = this.#storage.address() as AddressInfo
        const urls = []
        for (let n = first; n <= last; n++) {
          upload.parts.set(n, { size })
          urls.push({ url: `http://127.0.0.1:${port}/${upload.id}?partNumber=${n}&X-Amz-Expires=900&X-Amz-Signature=${upload.token}`, partNumber: n })
        }
        return ok({ urls }, 201)
      }
      case 'PUT /v4/nodes/files/uploads/{upload_id}/s3': {
        const upload = this.#upload(parameters.upload_id!)
        this.#checkCompletion(upload, body)
        const parts = body.parts as { partNumber: number; partEtag: string }[]
        if (!parts.length || parts.some((p, i) => p.partNumber <= (parts[i - 1]?.partNumber ?? 0) || upload.parts.get(p.partNumber)?.etag !== p.partEtag)) throw new ApiFailure(400, -80045, 'Invalid Etag(s)')
        upload.state = 'finishing'
        upload.complete = body
        // S3 reports this only while it assembles the parts.
        if (parts.slice(0, -1).some(p => upload.parts.get(p.partNumber)!.size < 5 * MB)) { upload.state = 'error'; upload.error = { code: 502, message: 'Bad Gateway', debugInfo: 'EntityTooSmall', errorCode: -90027 } }
        upload.content = Buffer.concat(parts.map(p => upload.parts.get(p.partNumber)!.content!))
        return { status: 202 }
      }
      case 'GET /v4/nodes/files/uploads/{upload_id}': {
        const upload = this.uploads.get(parameters.upload_id!)
        if (!upload) throw new ApiFailure(404, -20501)
        if (upload.state === 'finishing' && ++upload.polls > 1) {
          try { upload.node = this.#finish(upload, upload.complete); upload.state = 'done' } catch (e) { if (!(e instanceof ApiFailure)) throw e; upload.state = 'error'; upload.error = e.reply.body }
        }
        return ok({ status: upload.state ?? 'transfer', ...(upload.node && { node: this.#model(upload.node) }), ...(upload.error && { errorDetails: upload.error }) })
      }
      case 'DELETE /v4/nodes/files/uploads/{upload_id}': this.#upload(parameters.upload_id!); this.uploads.delete(parameters.upload_id!); return { status: 204 }
      case 'POST /v4/uploads/{token}': case 'POST /v4/nodes/files/uploads/{upload_id}': {
        if (parameters.token && ![...this.uploads.values()].some(u => u.token === parameters.token)) throw new ApiFailure(401, -20502, 'Invalid (up-) download token')
        const upload = this.#upload(Object.values(parameters)[0]!)
        if (upload.direct) throw new ApiFailure(400, -90033)
        const [, start, end, total] = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(headers['content-range'] ?? '') ?? []
        const valid = start !== undefined && Number(end) - Number(start) + 1 === data.length && Number(start) === upload.content.length && (total === '*' || Number(total) === upload.request.size)
        if (!valid) throw new ApiFailure(400, -80021, 'Incorrect upload Content-Range')
        upload.content = Buffer.concat([upload.content, data])
        return ok({ size: data.length, hash: createHash('md5').update(data).digest('hex') }, 201)
      }
      case 'PUT /v4/uploads/{token}': case 'PUT /v4/nodes/files/uploads/{upload_id}': {
        const upload = this.#upload(Object.values(parameters)[0]!)
        this.#checkCompletion(upload, body)
        const node = this.#finish(upload, body)
        this.uploads.delete(upload.id)
        return ok(this.#model(node), 201)
      }

      case 'GET /v4/nodes/files/{file_id}/user_file_key': {
        const key = this.#live(id, -40751).keys.findLast(k => k.userId === this.me.id)
        if (!key) throw new ApiFailure(404, -40761, 'File key not found')
        return ok(key.key)
      }
      case 'GET /v4/nodes/missingFileKeys': return this.#missingKeys(query)
      case 'POST /v4/nodes/files/keys': {
        for (const { fileId, userId, fileKey } of body.items) {
          const node = this.#live(fileId, -40751)
          if (!node.keys.some(k => k.userId === this.me.id)) throw new ApiFailure(403, -40761)
          if (!node.keys.some(k => k.userId === userId && k.key.version === fileKey.version)) node.keys.push({ userId, key: fileKey })
        }
        return { status: 204 }
      }

      case 'POST /v4/shares/downloads': case 'POST /v4/shares/uploads': {
        const download = where.endsWith('downloads')
        this.#require(download ? 'manageDownloadShare' : 'manageUploadShare')
        const node = this.#live(download ? body.nodeId : body.targetId)
        if (/[&'<>]/.test(body.password ?? '') || (body.password ?? 'long enough').length < 8) throw new ApiFailure(400, -10002, 'Password is not secure')
        if (download && node.encrypted) {
          if (node.type !== 'file') throw new ApiFailure(400, -50004)
          if (body.password) throw new ApiFailure(400, -50003)
          if (!body.fileKey) throw new ApiFailure(400, -50005)
          if (!body.keyPair) throw new ApiFailure(400, -50006)
        } else if (body.keyPair || body.fileKey) throw new ApiFailure(400, -50007)
        const expireAt = this.#expires(body.expiration)
        const share = { id: ++this.#next, name: body.name ?? node.name, accessKey: randomBytes(16).toString('hex'), createdAt: this.#date(this.#now()), createdBy: this.#userInfo(this.me), isProtected: Boolean(body.password), notifyCreator: false, ...(expireAt && { expireAt: this.#date(expireAt) }), ...(download ? { nodeId: node.id, cntDownloads: 0 } : { targetId: node.id }) }
        this.shares.push({ ...share, request: body })
        return ok(share, 201)
      }
      case 'POST /v4/shares/downloads/{share_id}/email': case 'POST /v4/shares/uploads/{share_id}/email': {
        if (!this.shares.some(s => s.id === id)) throw new ApiFailure(404, -60000)
        this.mails.push(body)
        return { status: 204 }
      }
      default: this.violations.push(`${where} is not implemented by the test server`); return { status: 404 }
    }
  }

  #trashed(id: number): Node { const node = this.nodes.get(id); if (!node?.deleted) throw new ApiFailure(404, -41100, 'Deleted node not found'); return node }
  #expires(expiration: { enableExpiration: boolean; expireAt?: string } | undefined): number {
    if (!expiration?.enableExpiration) return 0
    const time = Date.parse(expiration.expireAt ?? '')
    if (!(time > Date.now())) throw new ApiFailure(400, -80006, 'Expiration date is in the past')
    return time
  }
  #upload(idOrToken: string): Upload {
    const upload = this.uploads.get(idOrToken) ?? [...this.uploads.values()].find(u => u.token === idOrToken)
    if (!upload || upload.state) throw new ApiFailure(404, -20501, 'Upload not found')
    return upload
  }
  #checkCompletion(upload: Upload, body: any): void {
    const { encrypted } = this.#live(upload.request.parentId, -40000)
    if (encrypted && !body.fileKey) throw new ApiFailure(400, -40763, 'File key must be set for an upload into encrypted room')
    if (!encrypted && body.fileKey) throw new ApiFailure(400, -40001)
  }
  #finish(upload: Upload, body: any): Node {
    const { parentId, name: requested, classification, notes, timestampCreation, timestampModification, expiration, size } = upload.request
    if (size !== undefined && upload.content.length !== size) throw new ApiFailure(400, -80046, `Received ${upload.content.length} of ${size} bytes`)
    const parent = this.#live(parentId, -40000)
    const { name, replaced } = this.#place(parentId, body.fileName ?? requested, 'file', body.resolutionStrategy ?? 'autorename', body.keepShareLinks)
    const now = this.#now()
    const node = this.#add({
      type: 'file', name, parentId, content: upload.content, classification: classification ?? this.#roomOf(parent).classification, notes: notes ?? '',
      timestampCreation: timestampCreation ? Date.parse(timestampCreation) : now, timestampModification: timestampModification ? Date.parse(timestampModification) : now,
      ...(replaced && { referenceId: replaced.referenceId }), ...(expiration?.enableExpiration && { expireAt: this.#expires(expiration) }),
    })
    if (body.fileKey) node.keys.push({ userId: this.me.id, key: body.fileKey })
    return node
  }
  #relocate(move: boolean, target: Node, body: any): Reply {
    if (target.type === 'file') throw new ApiFailure(400, -41053)
    this.#require('create')
    for (const { id, name = '', timestampCreation, timestampModification } of body.items) {
      const node = this.#live(id, -41050)
      if (node.type === 'room') throw new ApiFailure(400, -41052)
      if (move) this.#require('delete')
      if (node.parentId === target.id && (move || name === node.name)) throw new ApiFailure(400, move ? -41302 : -41303)
      for (let n: Node | undefined = target; n; n = this.nodes.get(n.parentId)) if (n === node) throw new ApiFailure(409, -41304)
      if (node.encrypted !== target.encrypted) throw new ApiFailure(400, node.encrypted ? -40001 : -40002)
      const place = this.#place(target.id, name || node.name, node.type, body.resolutionStrategy ?? 'autorename', body.keepShareLinks)
      const now = this.#now()
      const dates = { timestampCreation: timestampCreation ? Date.parse(timestampCreation) : now, timestampModification: timestampModification ? Date.parse(timestampModification) : now }
      if (move) { this.#touch(node); Object.assign(node, dates, { parentId: target.id, name: place.name }); this.#touch(node) } else this.#copy(node, target.id, place.name, dates)
    }
    return move ? { status: 200, body: this.#model(target) } : { status: 201, body: this.#model(target) }
  }
  #copy(node: Node, parentId: number, name: string, dates: Partial<Node> = {}): void {
    const { type, content, classification, notes, keys } = node
    const created = this.#add({ type, name, parentId, content, classification, notes, keys: keys.filter(k => k.userId === this.me.id), ...dates })
    for (const child of this.#children(node.id)) if (child !== created) this.#copy(child, created.id, child.name)
  }
  #missingKeys(query: Record<string, string>): Reply {
    const fileKey = (u: Pair) => u.publicKeyContainer.version === 'A' ? 'A' : 'RSA-4096/AES-256-GCM'
    const files = [...this.nodes.values()].filter(n => n.type === 'file' && n.encrypted && this.#visible(n) && (query.file_id === undefined || n.id === Number(query.file_id))
      && (query.room_id === undefined || this.#roomOf(n).id === Number(query.room_id)) && n.keys.some(k => k.userId === this.me.id))
    const missing = files.flatMap(n => this.#roomOf(n).members.flatMap(userId => (this.users.find(u => u.id === userId)?.pairs ?? [])
      .filter(p => userId !== this.me.id && !n.keys.some(k => k.userId === userId && k.key.version === fileKey(p))).map(pair => ({ userId, fileId: n.id, pair }))))
    if (Number(query.limit) > 100) this.violations.push('missingFileKeys is limited to 100 items')
    const { range, items } = this.#page(missing, query)
    if (this.vagueTotals) range.total = Math.min(range.total, 101)
    return {
      status: 200, body: {
        range, items: items.map(({ userId, fileId }) => ({ userId, fileId })),
        users: [...new Map(items.map(i => [i.pair, { id: i.userId, publicKeyContainer: i.pair.publicKeyContainer }])).values()],
        files: [...new Set(items.map(i => i.fileId))].map(id => ({ id, fileKeyContainer: this.nodes.get(id)!.keys.find(k => k.userId === this.me.id)!.key })),
      },
    }
  }
}