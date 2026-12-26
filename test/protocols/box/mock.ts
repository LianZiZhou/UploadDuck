import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FakeInternet, readBody } from './network.ts'
import spec from './openapi.json' with { type: 'json' }

/** Subset of JSON schema that the reduced OpenAPI file uses. */
interface Schema { type?: string; format?: string; enum?: unknown[]; nullable?: boolean; properties?: Record<string, Schema>; required?: string[]; items?: Schema }
interface Operation { server: string; query: string[]; headers: string[]; required?: string[]; contentType?: string; body?: Schema; status: number[] }
const operations = Object.entries(spec.operations as Record<string, Operation>).map(([key, operation]) => {
  const [method, path] = key.split(' ') as [string, string]
  return { key, method, operation, pattern: new RegExp('^' + path.replace(/\{\w+\}/g, '([^/]+)') + '$') }
// Literal paths such as `/folders/trash/items` win over those with parameters.
}).sort((a, b) => (a.key.match(/\{/g)?.length ?? 0) - (b.key.match(/\{/g)?.length ?? 0))
const known = new Set(Object.values(spec.fields).flat())

interface Version { id: string; data: Buffer; sha1: string; name: string; modified: string; created: string; number: number; trashed?: boolean }
interface Node {
  id: string; type: 'file' | 'folder' | 'web_link'; name: string; parent: string; etag: number; trashed?: boolean
  contentCreated: string; contentModified: string; modified: string
  versions: Version[]
  link?: Record<string, any> | null; password?: string; lock?: Record<string, any> | null; metadata?: Record<string, string>; url?: string
}
interface UploadSession { id: string; host: string; size: number; name: string; folder?: string; file?: string; parts: { part_id: string; offset: number; size: number; sha1: string; data: Buffer }[]; pending: number }
class ApiError {
  readonly status: number; readonly code: string; readonly message: string; readonly context: unknown; readonly headers: Record<string, string>
  constructor(status: number, code: string, message = code, context?: unknown, headers: Record<string, string> = {}) { this.status = status; this.code = code; this.message = message; this.context = context; this.headers = headers }
}
interface Call { ids: string[]; query: URLSearchParams; headers: IncomingMessage['headers']; json: any; body: Buffer; host: string }
interface Reply { status: number; json?: unknown; headers?: Record<string, string>; body?: Buffer }

const sha1 = (data: Buffer) => createHash('sha1').update(data).digest('hex')
const now = () => new Date().toISOString().replace(/\.\d+Z/, 'Z')
const MINI = ['type', 'id', 'etag']

/** Stateful Box, checked against the vendor's OpenAPI file and its guides. */
export class BoxMock {
  readonly internet = new FakeInternet((request, response) => { void this.#handle(request, response) })
  readonly nodes = new Map<string, Node>()
  readonly sessions = new Map<string, UploadSession>()
  readonly log: string[] = []
  /** Requests that broke the documented contract. */
  readonly violations: string[] = []
  token = 'test-token'
  /** Largest page, whatever the client asks for. */
  pageSize = 1000
  partSize = 8 * 1024 * 1024
  unlimited = false
  /** Companies can switch the trash off; whatever is deleted is gone then. */
  finalDelete = false
  /** Folders with this many items inside may only be moved by a request that changes nothing else. */
  largeFolder = Infinity
  /** Accounts that may purge the trash. */
  mayPurge = true
  /** Answers waiting to replace the next matching ones. */
  readonly injected: { match: RegExp; status: number; headers?: Record<string, string>; code?: string; after?: boolean }[] = []
  /** Sees every request before it is carried out. */
  onRequest: ((line: string) => void) | undefined
  /** Refuses matching requests after the first `after` ones. */
  refuse: { match: RegExp; after: number; status: number; code: string } | undefined
  /** Bytes flipped on their way into the storage. */
  corrupt = false
  readonly #tickets = new Map<string, Version>()
  #next = 1000

  constructor() { this.#add({ id: '0', type: 'folder', name: 'All Files', parent: '' }) }

  #id(): string { return String(this.#next++) }
  #add(node: Partial<Node> & Pick<Node, 'id' | 'type' | 'name' | 'parent'>): Node {
    const full: Node = { etag: 0, contentCreated: now(), contentModified: now(), modified: now(), versions: [], ...node }
    this.nodes.set(full.id, full)
    return full
  }
  #children(id: string): Node[] { return [...this.nodes.values()].filter(n => n.parent === id && !n.trashed) }
  /** By path, for assertions and changes behind the back of the client. */
  at(path: string): Node | undefined {
    return path.split('/').filter(Boolean).reduce<Node | undefined>((node, name) => node && this.#children(node.id).find(n => n.name === name), this.nodes.get('0'))
  }
  folder(path: string): Node {
    return path.split('/').filter(Boolean).reduce((node, name) => this.#children(node.id).find(n => n.name === name) ?? this.#add({ id: this.#id(), type: 'folder', name, parent: node.id }), this.nodes.get('0')!)
  }
  file(path: string, content: string): Node {
    const at = path.lastIndexOf('/')
    const node = this.#add({ id: this.#id(), type: 'file', name: path.slice(at + 1), parent: this.folder(path.slice(0, at)).id })
    this.#store(node, Buffer.from(content))
    return node
  }
  webLink(path: string, url: string): Node { const at = path.lastIndexOf('/'); return this.#add({ id: this.#id(), type: 'web_link', name: path.slice(at + 1), parent: this.folder(path.slice(0, at)).id, url }) }
  remove(path: string): void {
    const drop = (node: Node) => { this.#children(node.id).forEach(drop); this.nodes.delete(node.id) }
    drop(this.at(path)!)
  }
  count(match: RegExp): number { return this.log.filter(l => match.test(l)).length }

  #store(node: Node, content: Buffer): void {
    const data = this.corrupt ? Buffer.concat([content, Buffer.from('!')]) : content
    node.versions.unshift({ id: this.#id(), data, sha1: sha1(data), name: node.name, modified: now(), created: now(), number: (node.versions[0]?.number ?? 0) + 1 })
    node.etag++
  }

  // ---- requests
  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let reply: Reply
    const host = request.headers.host ?? ''
    const url = new URL(request.url!, `https://${host}`)
    // The client gave up while sending.
    const body = await readBody(request).catch(() => undefined)
    if (!body) return
    this.log.push(`${request.method} ${host}${url.pathname}${url.search}`)
    const line = `${request.method} ${url.pathname}`
    this.onRequest?.(line)
    const injected = this.injected.findIndex(i => i.match.test(line))
    const fault = injected < 0 ? undefined : this.injected.splice(injected, 1)[0]!
    try {
      if (fault && !fault.after) throw new ApiError(fault.status, fault.code ?? 'injected', fault.code, undefined, fault.headers)
      if (this.refuse?.match.test(line) && this.refuse.after-- <= 0) throw new ApiError(this.refuse.status, this.refuse.code)
      reply = host === 'dl.boxcloud.com' ? this.#download(request, url) : this.#dispatch(request, url, host, body)
      // The operation succeeds but the client never learns about it.
      if (fault?.after) return void request.socket.destroy()
    } catch (e) {
      if (!(e instanceof ApiError)) { this.violations.push(`${line}: ${(e as Error).stack}`); response.writeHead(500).end(); return }
      reply = { status: e.status, headers: e.headers, json: { type: 'error', status: e.status, code: e.code, message: e.message, request_id: 'x', ...(e.context !== undefined && { context_info: e.context }) } }
    }
    const data = reply.body ?? (reply.json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(reply.json)))
    response.writeHead(reply.status, { ...(reply.json !== undefined && { 'content-type': 'application/json' }), 'content-length': data.length, ...reply.headers }).end(data)
  }

  #violation(message: string): ApiError { this.violations.push(message); return new ApiError(400, 'bad_request', message) }

  #dispatch(request: IncomingMessage, url: URL, host: string, body: Buffer): Reply {
    const prefix = host === 'api.box.com' ? '/2.0' : '/api/2.0'
    const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : ''
    const route = operations.find(o => o.method === request.method && o.pattern.test(path))
    const label = `${request.method} ${host}${url.pathname}`
    if (!route) throw this.#violation(`${label}: unknown operation`)
    const { operation, key } = route
    const ids = route.pattern.exec(path)!.slice(1)
    if (operation.server.includes('{box-upload-server}') ? this.sessions.get(ids[0]!) && this.sessions.get(ids[0]!)!.host !== host : new URL(operation.server).host !== host) throw this.#violation(`${label}: wrong server`)
    if (request.headers.authorization !== `Bearer ${this.token}`) throw new ApiError(401, 'unauthorized', 'Unauthorized')

    for (const name of url.searchParams.keys()) if (!operation.query.includes(name)) throw this.#violation(`${label}: unknown query parameter ${name}`)
    for (const field of url.searchParams.get('fields')?.split(',') ?? []) if (!known.has(field)) throw this.#violation(`${label}: unknown field ${field}`)
    for (const name of ['if-match', 'content-md5', 'digest', 'content-range', 'range']) if (request.headers[name] !== undefined && !operation.headers.includes(name)) throw this.#violation(`${label}: unexpected header ${name}`)
    for (const name of operation.required ?? []) if (request.headers[name] === undefined && !url.searchParams.has(name)) throw this.#violation(`${label}: ${name} is missing`)
    if (!operation.body && body.length) throw this.#violation(`${label}: unexpected body`)
    const type = (request.headers['content-type'] ?? '').split(';')[0]
    let json: any
    if (operation.body && body.length && type !== operation.contentType) throw this.#violation(`${label}: content type ${type} instead of ${operation.contentType}`)
    if (operation.contentType?.includes('json') && body.length) {
      json = JSON.parse(body.toString())
      this.#check(json, relax(key, operation.body!), label)
    }
    const reply = this.#operations[key]!({ ids, query: url.searchParams, headers: request.headers, json, body, host })
    if (!operation.status.includes(reply.status)) throw new Error(`${key} answers with undocumented status ${reply.status}`)
    return reply
  }

  #check(value: unknown, schema: Schema, at: string): void {
    if (value === null && schema.nullable) return
    const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value
    if (schema.type && actual !== schema.type) throw this.#violation(`${at}: ${actual} instead of ${schema.type}`)
    if (schema.enum && !schema.enum.includes(value)) throw this.#violation(`${at}: ${String(value)} is not allowed`)
    if (schema.format === 'int32' && (value as number) > 2 ** 31 - 1) throw this.#violation(`${at}: exceeds 32 bits`)
    if (schema.format === 'date-time' && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(Z|[+-]\d\d:\d\d)$/.test(value as string)) throw this.#violation(`${at}: bad date ${String(value)}`)
    if (schema.items) for (const [i, item] of (value as unknown[]).entries()) this.#check(item, schema.items, `${at}[${i}]`)
    if (!schema.properties) return
    for (const name of schema.required ?? []) if (!Object.hasOwn(value as object, name)) throw this.#violation(`${at}: ${name} is missing`)
    for (const [name, v] of Object.entries(value as object)) {
      if (!schema.properties[name]) throw this.#violation(`${at}: unknown property ${name}`)
      this.#check(v, schema.properties[name], `${at}.${name}`)
    }
  }

  // ---- state
  #node(id: string, type: Node['type']): Node {
    const node = this.nodes.get(id)
    if (!node || node.type !== type) throw new ApiError(404, 'not_found', 'Not Found')
    if (node.trashed) throw new ApiError(404, 'trashed', 'Item is trashed')
    return node
  }
  #trash(id: string, type: Node['type']): Reply {
    const node = this.nodes.get(id)
    if (!node || node.type !== type || !node.trashed) throw new ApiError(404, 'not_trashed', 'Item is not trashed')
    if (!this.mayPurge) throw new ApiError(403, 'access_denied_insufficient_permissions', 'Access denied - insufficient permission')
    this.nodes.delete(id)
    return { status: 204 }
  }
  #name(name: string): void {
    if (name.length > 255) throw new ApiError(400, 'item_name_too_long', 'Item name too long')
    if (name === '.' || name === '..' || name !== name.trim() || !name || /[\\/\x00-\x1f]/.test(name)) throw new ApiError(400, 'item_name_invalid', 'Item name invalid')
  }
  /** Names are unique regardless of case. */
  #free(parent: string, name: string, self?: Node, list = true): void {
    this.#name(name)
    const conflict = this.#children(parent).find(n => n !== self && n.name.toLowerCase() === name.toLowerCase())
    if (!conflict) return
    const info = this.#show(conflict, 'sha1,name')
    throw new ApiError(409, 'item_name_in_use', 'Item with the same name already exists', { conflicts: list ? [info] : info })
  }
  #matches(node: Node, call: Call): void {
    const expected = call.headers['if-match']
    if (expected !== undefined && expected !== String(node.etag)) throw new ApiError(412, 'precondition_failed', 'The resource has been modified. Retrieve the resource again and retry')
  }
  #unlocked(node: Node): void { if (node.lock?.other) throw new ApiError(403, 'access_denied_item_locked', 'Access denied - item locked') }
  #ancestors(node: Node): Node[] { const parent = this.nodes.get(node.parent); return parent ? [...this.#ancestors(parent), parent] : [] }

  #show(node: Node, fields?: string | null): Record<string, unknown> {
    const current = node.versions[0]
    const parent = this.nodes.get(node.parent)
    const all: Record<string, unknown> = {
      type: node.type, id: node.id, etag: String(node.etag), name: node.name, sequence_id: '0',
      created_at: node.modified, modified_at: node.modified, content_created_at: node.contentCreated, content_modified_at: node.contentModified,
      parent: parent ? { type: 'folder', id: parent.id, etag: String(parent.etag), name: parent.name } : null,
      path_collection: { total_count: this.#ancestors(node).length, entries: this.#ancestors(node).map(n => ({ type: 'folder', id: n.id, name: n.name })) },
      owned_by: { type: 'user', id: '1', name: 'Test', login: 'test@example.com' }, item_status: node.trashed ? 'trashed' : 'active',
      shared_link: node.link ?? null, lock: node.lock ?? null,
      permissions: { can_download: true, can_upload: !node.lock?.other, can_delete: true, can_rename: true, can_share: true, can_set_share_access: true, can_invite_collaborator: true },
      allowed_shared_link_access_levels: ['open', 'company', 'collaborators'],
      ...(node.url !== undefined && { url: node.url }),
      ...(current && { size: current.data.length, sha1: current.sha1, version_number: String(current.number), file_version: { type: 'file_version', id: current.id, sha1: current.sha1 } }),
      ...(node.type === 'folder' && { size: 4096 }),
    }
    const wanted = fields?.split(',') ?? ['name', 'created_at', 'modified_at', 'content_created_at', 'content_modified_at', 'parent', 'size', 'sha1', 'path_collection', 'shared_link', 'url', 'owned_by', 'item_status']
    return Object.fromEntries([...MINI, ...wanted].filter(f => f in all && (spec.fields[node.type] as string[]).includes(f)).map(f => [f, all[f]]))
  }
  #showVersion(version: Version, fields?: string | null): Record<string, unknown> {
    const all: Record<string, unknown> = { type: 'file_version', id: version.id, name: version.name, sha1: version.sha1, size: version.data.length, created_at: version.created, modified_at: version.modified, version_number: String(version.number), trashed_at: version.trashed ? now() : null }
    return Object.fromEntries([...new Set(['type', 'id', ...(fields?.split(',') ?? ['name', 'sha1', 'size', 'created_at', 'modified_at'])])].map(f => [f, all[f]]))
  }
  #page(items: Node[], call: Call): Reply {
    const { query } = call
    if (query.get('usemarker') !== 'true') throw this.#violation('Large folders need marker based paging')
    const start = query.get('marker') ? Number(Buffer.from(query.get('marker')!, 'base64').toString()) : 0
    const limit = Math.min(Number(query.get('limit') ?? 100), this.pageSize)
    if (Number(query.get('limit')) > 1000) throw this.#violation('Limit exceeds 1000')
    const more = start + limit < items.length
    return { status: 200, json: { limit, next_marker: more ? Buffer.from(String(start + limit)).toString('base64') : '', entries: items.slice(start, start + limit).map(n => this.#show(n, query.get('fields'))) } }
  }
  #offsets<T>(items: T[], call: Call, max: number): Reply {
    const offset = Number(call.query.get('offset') ?? 0)
    if (offset > 10_000) throw this.#violation('Offset exceeds 10000')
    if (Number(call.query.get('limit') ?? 0) > max) throw this.#violation(`Limit exceeds ${max}`)
    const limit = Math.min(Number(call.query.get('limit') ?? 100), this.pageSize)
    return { status: 200, json: { total_count: items.length, offset, limit, entries: items.slice(offset, offset + limit) } }
  }

  // ---- content
  #download(request: IncomingMessage, url: URL): Reply {
    if (request.headers.authorization) throw this.#violation('Access token leaked to the download server')
    const version = this.#tickets.get(url.searchParams.get('ticket') ?? '')
    if (!version) throw new ApiError(403, 'forbidden')
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    if (request.headers.range && !range) throw this.#violation(`Bad range ${request.headers.range}`)
    if (!range) return { status: 200, body: version.data }
    const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), version.data.length - 1) : version.data.length - 1
    if (start >= version.data.length) return { status: 416, headers: { 'content-range': `bytes */${version.data.length}` } }
    return { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${version.data.length}` }, body: version.data.subarray(start, end + 1) }
  }

  #form(call: Call, key: string): { attributes: any; data: Buffer } {
    if (call.headers['transfer-encoding']) throw new ApiError(411, 'length_required', 'content-length header was required, but not provided.')
    const boundary = /boundary=(.+)$/.exec(call.headers['content-type'] ?? '')?.[1]
    if (!boundary) throw this.#violation('Boundary is missing')
    if (call.body.length > 50_000_000 + 2000) throw this.#violation('Direct uploads are limited to 50 MB')
    const parts: { name: string; data: Buffer }[] = []
    for (let at = 0; ;) {
      const open = Buffer.from(`--${boundary}`)
      if (call.body.indexOf(open, at) !== at) throw this.#violation('Malformed form data')
      at += open.length
      if (call.body.subarray(at).toString('latin1') === '--\r\n') break
      const head = call.body.indexOf('\r\n\r\n', at)
      const end = call.body.indexOf(`\r\n--${boundary}`, head)
      if (head < 0 || end < 0) throw this.#violation('Malformed form data')
      parts.push({ name: /name="(\w+)"/.exec(call.body.subarray(at, head).toString())?.[1] ?? '', data: call.body.subarray(head + 4, end) })
      at = end + 2
    }
    if (parts.map(p => p.name).join() !== 'attributes,file') throw this.#violation(`metadata_after_file_contents: ${parts.map(p => p.name).join()}`)
    const attributes = JSON.parse(parts[0]!.data.toString())
    this.#check(attributes, (spec.operations as Record<string, Operation>)[key]!.body!.properties!.attributes!, `${key} attributes`)
    const data = parts[1]!.data
    const md5 = call.headers['content-md5']
    if (md5 !== undefined && md5 !== sha1(data)) throw new ApiError(400, 'bad_digest', 'The specified content-md5 did not match what we received')
    return { attributes, data }
  }

  #open(call: Call, target: { folder?: string; file?: string; name: string }): Reply {
    if (call.json.file_size < 20_000_000) throw new ApiError(400, 'file_size_too_small', 'File size is below the minimum file size for uploads via this API')
    // Sessions live on another server than the one that created them.
    const session: UploadSession = { id: randomBytes(16).toString('hex').toUpperCase(), host: 'fupload-eu.app.box.com', size: call.json.file_size, parts: [], pending: 1, ...target }
    this.sessions.set(session.id, session)
    const url = `https://${session.host}/api/2.0/files/upload_sessions/${session.id}`
    return { status: 201, json: { id: session.id, type: 'upload_session', part_size: this.partSize, total_parts: Math.ceil(session.size / this.partSize), num_parts_processed: 0, session_expires_at: now(), session_endpoints: { upload_part: url, commit: `${url}/commit`, abort: url, list_parts: `${url}/parts`, status: url, log_event: `${url}/log` } } }
  }
  #session(call: Call): UploadSession {
    const session = this.sessions.get(call.ids[0]!)
    if (!session) throw new ApiError(404, 'not_found', 'Not Found')
    return session
  }
  #digest(call: Call): string {
    const digest = /^sha=([A-Za-z0-9+/]{27}=)$/.exec(call.headers.digest as string)?.[1]
    if (!digest) throw this.#violation(`Bad digest ${String(call.headers.digest)}`)
    return Buffer.from(digest, 'base64').toString('hex')
  }
  #commit(call: Call): Reply {
    const session = this.#session(call)
    const parts = [...session.parts].sort((a, b) => a.offset - b.offset)
    if (call.json.parts.length !== parts.length || !parts.every((p, i) => { const q = call.json.parts[i]; return q.part_id === p.part_id && q.offset === p.offset && q.size === p.size && (q.sha1 === undefined || q.sha1 === p.sha1) })) throw this.#violation('Parts do not match those uploaded')
    if (parts.reduce((end, p) => p.offset === end ? end + p.size : NaN, 0) !== session.size) throw new ApiError(400, 'bad_request', 'Parts do not cover the file')
    if (session.pending-- > 0) return { status: 202, headers: { 'retry-after': '0.05' } }
    const data = Buffer.concat(parts.map(p => p.data))
    if (sha1(data) !== this.#digest(call)) throw new ApiError(400, 'bad_digest', 'The digest does not match')
    let node: Node
    if (session.file) { node = this.#node(session.file, 'file'); this.#matches(node, call) } else { this.#free(session.folder!, session.name, undefined, false); node = this.#add({ id: this.#id(), type: 'file', name: session.name, parent: session.folder! }) }
    this.#store(node, data)
    this.#dates(node, call.json.attributes ?? {})
    this.sessions.delete(session.id)
    return { status: 201, json: { total_count: 1, entries: [this.#show(node)] } }
  }
  #dates(node: Node, attributes: any): void { node.contentModified = attributes.content_modified_at ?? now(); if (attributes.content_created_at) node.contentCreated = attributes.content_created_at }

  // ---- shared by files, folders and web links
  #get(type: Node['type']) { return (c: Call): Reply => ({ status: 200, json: this.#show(this.#node(c.ids[0]!, type), c.query.get('fields')) }) }
  #delete(type: Node['type']) {
    return (c: Call): Reply => {
      const node = this.#node(c.ids[0]!, type)
      this.#unlocked(node)
      if (type === 'folder' && this.#children(node.id).length && c.query.get('recursive') !== 'true') throw new ApiError(400, 'folder_not_empty', 'Cannot delete - folder not empty')
      if (this.finalDelete) this.#drop(node); else node.trashed = true
      return { status: 204 }
    }
  }
  #drop(node: Node): void { for (const child of [...this.nodes.values()].filter(n => n.parent === node.id)) this.#drop(child); this.nodes.delete(node.id) }
  #restore(type: Node['type']) {
    return (c: Call): Reply => {
      const node = this.nodes.get(c.ids[0]!)
      if (!node?.trashed || node.type !== type) throw new ApiError(404, 'not_trashed', 'Item is not trashed')
      this.#free(node.parent, node.name, node)
      node.trashed = false
      return { status: 201, json: this.#show(node) }
    }
  }
  #put(type: Node['type']) {
    return (c: Call): Reply => {
      const node = this.#node(c.ids[0]!, type)
      const { name = node.name, parent, shared_link: link, lock } = c.json
      this.#matches(node, c)
      if (!('lock' in c.json)) this.#unlocked(node)
      const target = parent ? this.#node(parent.id, 'folder') : this.#node(node.parent, 'folder')
      if (type === 'folder' && parent && Object.keys(c.json).length > 1 && this.#children(node.id).length >= this.largeFolder) throw new ApiError(403, 'operation_limit_exceeded', 'Too many actions in the request body')
      if (target === node || this.#ancestors(target).includes(node)) throw new ApiError(400, 'cyclical_folder_structure', 'Folder move creates cyclical folder structure')
      this.#free(target.id, name, node)
      if (name !== node.name || parent) { node.name = name; node.parent = target.id; node.etag++ }
      if (link === null) node.link = null
      else if (link) {
        const old = node.link
        const access = link.access ?? old?.access ?? 'open'
        if (link.password && access !== 'open') throw new ApiError(400, 'bad_request', 'Passwords need open access')
        if (link.password && !(link.password.length >= 8 && /[0-9A-Z\W]/.test(link.password))) throw new ApiError(400, 'bad_request', 'Password is too weak')
        if (link.permissions && access === 'collaborators') throw new ApiError(400, 'bad_request', 'Permissions need open or company access')
        if (link.password !== undefined) node.password = link.password ?? undefined
        node.link = { url: old?.url ?? `https://app.box.com/s/${node.id}`, download_url: type === 'file' ? `https://app.box.com/shared/static/${node.id}.bin` : null, access, effective_access: access, is_password_enabled: node.password !== undefined, unshared_at: link.unshared_at ?? old?.unshared_at ?? null, effective_permission: 'can_download', permissions: { can_download: true, can_preview: true, can_edit: false }, download_count: 0, preview_count: 0 }
      }
      if (lock === null) node.lock = null
      else if (lock) node.lock = { type: 'lock', id: this.#id(), created_at: now(), expired_at: lock.expires_at ?? null, is_download_prevented: lock.is_download_prevented ?? false }
      return { status: 200, json: this.#show(node, c.query.get('fields')) }
    }
  }
  #copy(type: 'file' | 'folder') {
    return (c: Call): Reply => {
      const source = this.#node(c.ids[0]!, type)
      const parent = this.#node(c.json.parent.id, 'folder')
      // Copies get a cleaned name instead of an error.
      const name = (c.json.name ?? source.name).replace(/[\\/]/g, '_')
      this.#free(parent.id, name)
      const version = c.json.version === undefined ? source.versions[0] : source.versions.find(v => v.id === c.json.version)
      if (type === 'file' && !version) throw new ApiError(404, 'not_found', 'Not Found')
      const clone = (node: Node, to: string, as: string): Node => {
        const copy = this.#add({ id: this.#id(), type: node.type, name: as, parent: to, contentModified: node.contentModified, contentCreated: node.contentCreated })
        if (node.type === 'file') this.#store(copy, (node === source ? version! : node.versions[0]!).data)
        for (const child of this.#children(node.id)) if (child !== copy) clone(child, copy.id, child.name)
        return copy
      }
      return { status: 201, json: this.#show(clone(source, parent.id, name), c.query.get('fields')) }
    }
  }
  #metadata(type: 'file' | 'folder') {
    const instance = (c: Call): Node => {
      if (c.ids[1] !== 'global' || c.ids[2] !== 'properties') throw this.#violation('Unknown metadata template')
      return this.#node(c.ids[0]!, type)
    }
    const show = (node: Node) => ({ ...node.metadata, $id: 'x', $type: 'properties-1', $typeVersion: 1, $parent: `${type}_${node.id}`, $template: 'properties', $scope: 'global', $canEdit: true, $version: 0 })
    const present = (node: Node): Record<string, string> => { if (!node.metadata) throw new ApiError(404, 'instance_not_found', 'The metadata template was not applied'); return node.metadata }
    return {
      get: (c: Call): Reply => { const node = instance(c); present(node); return { status: (spec.operations as Record<string, Operation>)[`GET /${type}s/{${type}_id}/metadata/{scope}/{template_key}`]!.status[0]!, json: show(node) } },
      post: (c: Call): Reply => {
        const node = instance(c)
        if (node.metadata) throw new ApiError(409, 'tuple_already_exists', 'Tuple already exists')
        if (!Object.values(c.json).every(v => typeof v === 'string')) throw this.#violation('Metadata values must be strings')
        node.metadata = c.json
        return { status: 201, json: show(node) }
      },
      put: (c: Call): Reply => {
        const node = instance(c)
        const next = { ...present(node) }
        for (const { op, path, value } of c.json) {
          const key = path.slice(1).replaceAll('~1', '/').replaceAll('~0', '~')
          if (!path.startsWith('/') || path.slice(1).includes('/')) throw this.#violation(`Bad pointer ${path}`)
          if (op !== 'add' && !(key in next)) throw this.#violation(`${op} of a missing key`)
          if (op === 'add' && key in next) throw this.#violation('add of an existing key')
          if (op === 'remove') delete next[key]; else next[key] = value
        }
        node.metadata = next
        return { status: 200, json: show(node) }
      },
      delete: (c: Call): Reply => { const node = instance(c); present(node); delete node.metadata; return { status: 204 } },
    }
  }
  #current(c: Call): { node: Node; index: number } {
    const node = this.#node(c.ids[0]!, 'file')
    const index = node.versions.findIndex(v => v.id === (c.ids[1] ?? c.json?.id))
    if (index < 1) throw new ApiError(404, 'not_found', 'Not Found')
    return { node, index }
  }

  readonly #operations: Record<string, (call: Call) => Reply> = {
    'GET /files/{file_id}': this.#get('file'), 'GET /folders/{folder_id}': this.#get('folder'), 'GET /web_links/{web_link_id}': this.#get('web_link'),
    'PUT /files/{file_id}': this.#put('file'), 'PUT /folders/{folder_id}': this.#put('folder'), 'PUT /web_links/{web_link_id}': this.#put('web_link'),
    'DELETE /files/{file_id}': this.#delete('file'), 'DELETE /folders/{folder_id}': this.#delete('folder'), 'DELETE /web_links/{web_link_id}': this.#delete('web_link'),
    'DELETE /files/{file_id}/trash': c => this.#trash(c.ids[0]!, 'file'), 'DELETE /folders/{folder_id}/trash': c => this.#trash(c.ids[0]!, 'folder'), 'DELETE /web_links/{web_link_id}/trash': c => this.#trash(c.ids[0]!, 'web_link'),
    'POST /files/{file_id}': this.#restore('file'), 'POST /folders/{folder_id}': this.#restore('folder'),
    'POST /files/{file_id}/copy': this.#copy('file'), 'POST /folders/{folder_id}/copy': this.#copy('folder'),
    'GET /folders/{folder_id}/items': c => this.#page(this.#children(this.#node(c.ids[0]!, 'folder').id), c),
    'GET /folders/trash/items': c => this.#page([...this.nodes.values()].filter(n => n.trashed), c),
    'POST /folders': c => {
      const parent = this.#node(c.json.parent.id, 'folder')
      this.#free(parent.id, c.json.name)
      return { status: 201, json: this.#show(this.#add({ id: this.#id(), type: 'folder', name: c.json.name, parent: parent.id }), c.query.get('fields')) }
    },
    'OPTIONS /files/content': c => {
      this.#free(this.#node(c.json.parent.id, 'folder').id, c.json.name, undefined, false)
      return { status: 200, json: { upload_url: 'https://upload.box.com/api/2.0/files/content', upload_token: null } }
    },
    'POST /files/content': c => {
      const { attributes, data } = this.#form(c, 'POST /files/content')
      this.#free(this.#node(attributes.parent.id, 'folder').id, attributes.name, undefined, false)
      const node = this.#add({ id: this.#id(), type: 'file', name: attributes.name, parent: attributes.parent.id })
      this.#store(node, data); this.#dates(node, attributes)
      return { status: 201, json: { total_count: 1, entries: [this.#show(node, c.query.get('fields'))] } }
    },
    'POST /files/{file_id}/content': c => {
      const node = this.#node(c.ids[0]!, 'file')
      const { attributes, data } = this.#form(c, 'POST /files/{file_id}/content')
      this.#matches(node, c); this.#unlocked(node)
      this.#store(node, data); this.#dates(node, attributes); node.name = attributes.name
      return { status: 200, json: { total_count: 1, entries: [this.#show(node, c.query.get('fields'))] } }
    },
    'GET /files/{file_id}/content': c => {
      const node = this.#node(c.ids[0]!, 'file')
      const wanted = c.query.get('version')
      const version = wanted === null ? node.versions[0] : node.versions.find(v => v.id === wanted)
      if (!version) throw new ApiError(404, 'not_found', 'Not Found')
      const ticket = randomBytes(8).toString('hex')
      this.#tickets.set(ticket, version)
      return { status: 302, headers: { location: `https://dl.boxcloud.com/d/1/b1/download?ticket=${ticket}` } }
    },
    'POST /files/upload_sessions': c => {
      this.#free(this.#node(c.json.folder_id, 'folder').id, c.json.file_name, undefined, false)
      return this.#open(c, { folder: c.json.folder_id, name: c.json.file_name })
    },
    'POST /files/{file_id}/upload_sessions': c => { const node = this.#node(c.ids[0]!, 'file'); return this.#open(c, { file: node.id, name: c.json.file_name ?? node.name }) },
    'PUT /files/upload_sessions/{upload_session_id}': c => {
      const session = this.#session(c)
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(c.headers['content-range'] ?? '')
      if (!range) throw this.#violation(`Bad range ${String(c.headers['content-range'])}`)
      const [offset, end, total] = range.slice(1).map(Number) as [number, number, number]
      if (offset % this.partSize || total !== session.size || end - offset + 1 !== c.body.length || (c.body.length !== this.partSize && end + 1 !== total)) throw new ApiError(416, 'invalid_range', `Part ${range[0]} does not fit the session`)
      if (session.parts.some(p => p.offset === offset)) throw new ApiError(409, 'range_overlaps_existing_part', 'Range overlaps an existing part')
      const hash = sha1(c.body)
      if (hash !== this.#digest(c)) throw new ApiError(400, 'bad_digest', 'The digest does not match')
      const part = { part_id: randomBytes(4).toString('hex').toUpperCase(), offset, size: c.body.length, sha1: hash, data: c.body }
      session.parts.push(part)
      return { status: 200, json: { part: { part_id: part.part_id, offset, size: part.size, sha1: hash, sha512: createHash('sha512').update(c.body).digest('hex') } } }
    },
    'GET /files/upload_sessions/{upload_session_id}/parts': c => this.#offsets(this.#session(c).parts.map(({ data: _, ...p }) => p), c, 1000),
    'DELETE /files/upload_sessions/{upload_session_id}': c => { this.sessions.delete(this.#session(c).id); return { status: 204 } },
    'POST /files/upload_sessions/{upload_session_id}/commit': c => this.#commit(c),
    'GET /files/{file_id}/versions': c => this.#offsets(this.#node(c.ids[0]!, 'file').versions.slice(1).map(v => this.#showVersion(v, c.query.get('fields'))), c, 1000),
    'GET /files/{file_id}/versions/{file_version_id}': c => { const { node, index } = this.#current(c); return { status: 200, json: this.#showVersion(node.versions[index]!, c.query.get('fields')) } },
    'DELETE /files/{file_id}/versions/{file_version_id}': c => { const { node, index } = this.#current(c); node.versions[index]!.trashed = true; return { status: 204 } },
    'POST /files/{file_id}/versions/current': c => {
      const { node, index } = this.#current(c)
      if (c.json.type !== 'file_version') throw this.#violation('Type is missing')
      this.#store(node, node.versions[index]!.data)
      return { status: 201, json: this.#showVersion(node.versions[0]!) }
    },
    ...Object.fromEntries((['file', 'folder'] as const).flatMap(type => Object.entries(this.#metadata(type)).map(([method, run]) => [`${method.toUpperCase()} /${type}s/{${type}_id}/metadata/{scope}/{template_key}`, run]))),
    'GET /search': c => {
      const words = c.query.get('query')?.toLowerCase().split(/\s+/) ?? []
      const folder = c.query.get('ancestor_folder_ids')
      if (folder !== null) this.#node(folder, 'folder')
      const found = [...this.nodes.values()].filter(n => n.id !== '0' && !n.trashed && words.every(w => n.name.toLowerCase().includes(w)) && (folder === null || this.#ancestors(n).some(a => a.id === folder)))
      return this.#offsets(found.map(n => this.#show(n, c.query.get('fields'))), c, 200)
    },
    'GET /users/me': c => {
      const all: Record<string, unknown> = { type: 'user', id: '1', name: 'Test', login: 'test@example.com', hostname: 'https://example.app.box.com/', space_amount: this.unlimited ? 999999999999999 : 10_000, space_used: 4_000 }
      return { status: 200, json: Object.fromEntries(['type', 'id', ...(c.query.get('fields')?.split(',') ?? Object.keys(all))].map(f => [f, all[f]])) }
    },
  }
}

/** Places where the guides or the prose go beyond the machine readable reference. */
function relax(key: string, schema: Schema): Schema {
  const properties = { ...schema.properties }
  // Required but not declared.
  if (properties.lock) properties.lock = { ...properties.lock, properties: { ...properties.lock.properties, type: { type: 'string', enum: ['lock'] } } }
  // https://developer.box.com/guides/uploads/chunked/commit-session
  if (key.endsWith('/commit')) properties.attributes = { type: 'object', properties: { content_created_at: { type: 'string', format: 'date-time' }, content_modified_at: { type: 'string', format: 'date-time' } } }
  return schema.properties ? { ...schema, properties } : schema
}
