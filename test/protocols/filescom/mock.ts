import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FakeInternet, readBody } from '../box/network.ts'
import spec from './schema.json' with { type: 'json' }

interface Parameter { type: string; required?: boolean; enum?: string[]; format?: string }
const operations = Object.entries(spec.operations as Record<string, Record<string, Parameter>>).map(([key, parameters]) => {
  const [method, path] = key.split(' ') as [string, string]
  return { key, method, parameters, pattern: new RegExp('^' + path.replace('/{path}', '/(.*)').replace('{id}', '(\\d+)') + '$') }
}).sort((a, b) => b.key.length - a.key.length)

export const SITE = 'demo.files.com'
const UPLOADS = 'files-uploads.s3.us-east-1.amazonaws.com'
export const DOWNLOADS = 'files-downloads.s3.us-east-1.amazonaws.com'
const MIB = 1024 * 1024

interface Entry { path: string; type: 'file' | 'directory'; data: Buffer; mtime: string; created: string; provided?: string; metadata: Record<string, string>; version: string }
interface Upload { ref: string; path: string; size?: number; parts: Map<number, { data: Buffer; etag: string }>; granted: Map<number, number>; pending: number; active: number }
class ApiError {
  readonly status: number; readonly type: string; readonly message: string; readonly data: unknown; readonly headers: Record<string, string>
  constructor(status: number, type: string, message = type, data?: unknown, headers: Record<string, string> = {}) { this.status = status; this.type = type; this.message = message; this.data = data; this.headers = headers }
}
interface Call { path: string; parameters: Record<string, any>; session?: string }
interface Reply { status: number; json?: unknown; headers?: Record<string, string>; body?: Buffer }

const now = () => new Date().toISOString().replace(/\.\d+Z/, 'Z')
/** Stand-in for the vendor's comparison map: case and accents do not count. */
const same = (path: string) => path.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
const notFound = () => new ApiError(404, 'not-found', 'Not Found.  This may be related to your permissions.')
const exists = () => new ApiError(422, 'processing-failure/destination-exists', 'The destination exists.')

/**
 * Stateful Files.com site. Parameters are checked against the vendor's schema; behaviour, status codes and error types
 * follow the description of the vendor's own simulator (README of files-mock-server) and the REST reference.
 */
export class FilesMock {
  readonly internet = new FakeInternet((request, response) => { void this.#handle(request, response) })
  readonly entries = new Map<string, Entry>()
  readonly log: string[] = []
  readonly violations: string[] = []
  readonly locks: { path: string; token: string; timeout: number }[] = []
  readonly bundles: Record<string, any>[] = []
  readonly sessions = new Set<string>()
  readonly user = { name: 'motor', password: 'vroom' }
  readonly apiKey = 'secret-api-key'
  /** One-time password of the account; `methods` as reported by the server. */
  otp: string | undefined
  methods = ['totp']
  pageSize = 10_000
  /** Copies, moves and deletions run in the background and end like this. */
  background: 'completed' | 'failed' | undefined
  /** The files live on another server: parts have fixed sizes and arrive one by one, and the last step takes a while. */
  remote = false
  partSize = 5 * MIB
  /** The storage wants files in one request. */
  whole = false
  /** Reads that still lack the checksum; undefined when the site calculates none. */
  checksumDelay: number | undefined = 0
  /** Host that the site has to be used through. */
  region: string | undefined
  readonly injected: { match: RegExp; status: number; type?: string; headers?: Record<string, string>; after?: boolean }[] = []
  readonly #uploads = new Map<string, Upload>()
  readonly #migrations = new Map<number, { polls: number; apply(): void }>()
  #next = 1

  add(path: string, content?: string): Entry {
    const parent = parentOf(path)
    if (parent && !this.at(parent)) this.add(parent)
    return this.#set({ path, type: content === undefined ? 'directory' : 'file', data: Buffer.from(content ?? ''), mtime: now(), created: now(), metadata: {}, version: randomUUID() })
  }
  at(path: string): Entry | undefined { return this.entries.get(same(path)) }
  text(path: string): string | undefined { return this.at(path)?.data.toString() }
  count(match: RegExp): number { return this.log.filter(l => match.test(l)).length }
  #set(entry: Entry): Entry { this.entries.set(same(entry.path), entry); return entry }
  #below(path: string): Entry[] { return [...this.entries.values()].filter(e => same(e.path).startsWith(path === '' ? '' : same(path) + '/')) }
  #get(path: string): Entry { const entry = this.at(path); if (!entry) throw notFound(); return entry }
  #violation(message: string): ApiError { this.violations.push(message); return new ApiError(422, 'bad-request/request-params-invalid', message) }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const host = request.headers.host ?? ''
    const url = new URL(request.url!, `https://${host}`)
    const line = `${request.method} ${host}${url.pathname}`
    this.log.push(line + url.search)
    const upload = host === UPLOADS ? this.#uploads.get(url.searchParams.get('uploadId') ?? '') : undefined
    if (upload) upload.active++
    // The client gave up while sending.
    const body = await readBody(request).catch(() => undefined)
    const index = this.injected.findIndex(i => i.match.test(line))
    const fault = index < 0 ? undefined : this.injected.splice(index, 1)[0]!
    let reply: Reply
    try {
      if (!body) return
      if (fault && !fault.after) throw new ApiError(fault.status, fault.type ?? 'simulation/injected-fault', 'Injected', undefined, fault.headers)
      if (host === UPLOADS || host === DOWNLOADS) {
        for (const name of ['x-filesapi-auth', 'x-filesapi-key', 'authorization']) if (request.headers[name]) throw this.#violation(`${line}: ${name} leaked to the storage`)
        if (url.searchParams.get('X-Amz-Signature') !== signature(url)) throw this.#violation(`${line}: the signed URL was changed`)
        reply = upload ? this.#store(request, url, body, upload) : this.#download(request, url)
      } else reply = this.#dispatch(request, url, body, line)
      if (fault?.after) return void request.socket.destroy()
    } catch (e) {
      if (!(e instanceof ApiError)) { this.violations.push(`${line}: ${(e as Error).stack}`); response.writeHead(500).end(); return }
      const title = e.type.split('/').at(-1)!
      if (host === UPLOADS || host === DOWNLOADS) {
        response.writeHead(e.status, { 'content-type': 'application/xml', ...e.headers }).end(`<Error><Code>${title}</Code><Message>${e.message}</Message></Error>`)
        return
      }
      reply = { status: e.status, headers: { 'x-files-error-class': e.type, ...e.headers }, json: { error: e.message, 'http-code': e.status, instance: randomUUID(), title, type: e.type, ...(e.data !== undefined && { data: e.data }) } }
    } finally {
      if (upload) upload.active--
    }
    const data = reply.body ?? (reply.json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(reply.json)))
    response.writeHead(reply.status, { ...(reply.json !== undefined && { 'content-type': 'application/json' }), 'content-length': data.length, ...reply.headers }).end(data)
  }

  #dispatch(request: IncomingMessage, url: URL, body: Buffer, line: string): Reply {
    if (this.region !== undefined && url.host !== this.region) throw new ApiError(403, 'not-authenticated/lockout-region-mismatch', 'Use another region', { host: this.region })
    if (url.host !== SITE && url.host !== this.region) throw this.#violation(`${line}: unknown site`)
    const prefix = '/api/rest/v1'
    const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : ''
    const route = operations.find(o => o.method === request.method && o.pattern.test(path))
    if (!route) throw this.#violation(`${line}: unknown operation`)
    if (route.key !== 'POST /sessions') this.#authenticate(request)
    else if (request.headers['x-filesapi-auth'] || request.headers['x-filesapi-key']) throw this.#violation('Sessions are created without credentials in the header')

    if (body.length && !/^application\/json/.test(request.headers['content-type'] ?? '')) throw this.#violation(`${line}: body is not JSON`)
    if (body.length && request.method === 'GET') throw this.#violation(`${line}: unexpected body`)
    const json: Record<string, unknown> = body.length ? JSON.parse(body.toString()) : {}
    const parameters: Record<string, unknown> = { ...Object.fromEntries([...url.searchParams].map(([k, v]) => [k, v])), ...json }
    // Entity tags are one array of objects in JSON. The background flag is described by the SDKs only.
    const extra: Record<string, Parameter> = route.key === 'POST /files/{path}' ? { etags: { type: 'etags' }, async_finalize: { type: 'boolean' } } : {}
    const known = { ...route.parameters, ...extra }
    for (const [name, parameter] of Object.entries(known)) if (parameter.required && !(name in parameters)) throw this.#violation(`${line}: ${name} is missing`)
    for (const [name, value] of Object.entries(parameters)) {
      if (!known[name]) throw this.#violation(`${line}: unknown parameter ${name}`)
      if (!valid(value, known[name], !(name in json))) throw this.#violation(`${line}: ${name} is invalid: ${JSON.stringify(value)}`)
    }
    const target = decodeURIComponent(route.pattern.exec(path)![1] ?? '')
    this.#checkPath(target, /folders/.test(route.key))
    const session = request.headers['x-filesapi-auth'] as string | undefined
    return this.#operations[route.key]!({ path: target, parameters, ...(session !== undefined && { session }) })
  }

  #authenticate(request: IncomingMessage): void {
    const session = request.headers['x-filesapi-auth'], key = request.headers['x-filesapi-key']
    if (session !== undefined ? this.sessions.has(session as string) : key === this.apiKey) return
    if (session !== undefined) throw new ApiError(401, 'not-authenticated/invalid-session', 'Your session has expired.')
    throw new ApiError(401, 'not-authenticated/authentication-required', 'Unauthorized. The API key or Session token is either missing or invalid.')
  }

  #checkPath(path: string, folder: boolean): void {
    // The service would rewrite these, so the client has to prevent them.
    if (/\\|\/\/|\0|\/$/.test(path) || path.split('/').some(n => n === '.' || n === '..')) throw this.#violation(`Path ${JSON.stringify(path)} is not normalised`)
    const folders = path.split('/').slice(0, folder ? undefined : -1)
    if (folders.some(n => n !== n.trimEnd())) throw new ApiError(422, 'bad-request/path-cannot-have-trailing-whitespace', 'A folder name ends in whitespace')
    if (path.includes('\u200b')) throw new ApiError(422, 'bad-request/invalid-path', 'The path contains a zero-width space')
  }
  #parent(path: string): void {
    const parent = parentOf(path)
    if (!parent) return
    if (this.#get(parent).type !== 'directory') throw new ApiError(422, 'bad-request/folder-must-not-be-a-file', 'The parent folder is a file.')
  }

  #show(entry: Entry): Record<string, unknown> {
    const file = entry.type === 'file'
    const ready = file && this.checksumDelay !== undefined && this.checksumDelay-- <= 0
    const hash = (algorithm: string) => ready ? createHash(algorithm).update(entry.data).digest('hex') : null
    return {
      path: entry.path, display_name: entry.path.split('/').at(-1), type: entry.type, size: file ? entry.data.length : null, created_at: entry.created,
      mtime: entry.mtime, provided_mtime: entry.provided ?? null, custom_metadata: entry.metadata, crc32: ready ? '0' : null, md5: hash('md5'), sha1: hash('sha1'), sha256: null,
      mime_type: file ? 'text/plain' : null, region: 'us-east-1', permissions: 'rwdl', 'subfolders_locked?': false, is_locked: false,
    }
  }

  // ---- storage
  #store(request: IncomingMessage, url: URL, body: Buffer, upload: Upload): Reply {
    const part = Number(url.searchParams.get('partNumber'))
    if (request.method !== 'PUT') throw this.#violation('Parts are sent with PUT')
    if (request.headers['transfer-encoding']) throw new ApiError(411, 'MissingContentLength')
    if (this.remote) {
      if (upload.active > 1 || part !== upload.parts.size + 1) throw this.#violation(`Part ${part} has to wait for its predecessor`)
      if (body.length > upload.granted.get(part)!) throw this.#violation(`Part ${part} is larger than planned`)
    }
    const etag = `"${createHash('md5').update(body).digest('hex')}"`
    upload.parts.set(part, { data: body, etag })
    // Remote servers report no tags.
    return { status: 200, headers: this.remote ? {} : { etag } }
  }
  #download(request: IncomingMessage, url: URL): Reply {
    const entry = this.at(url.pathname.slice(1).split('/').map(decodeURIComponent).join('/'))
    if (entry?.version !== url.searchParams.get('versionId')) throw new ApiError(409, 'download_source_changed', 'The source file changed')
    const { data } = entry
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    if (request.headers.range && !range) throw this.#violation(`Bad range ${request.headers.range}`)
    if (!range || !data.length) return { status: 200, body: data }
    const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1
    if (start >= data.length) return { status: 416, headers: { 'content-range': `bytes */${data.length}` } }
    return { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${data.length}` }, body: data.subarray(start, end + 1) }
  }

  #begin({ path, parameters: { ref, part = 1, parts = 1, size } }: Call): Reply {
    if (ref === undefined) this.#parent(path)
    if (this.at(path)?.type === 'directory') throw exists()
    const upload = ref === undefined ? { ref: `put-${this.#next++}`, path, size, parts: new Map(), granted: new Map(), pending: this.remote ? 1 : 0, active: 0 } : this.#upload(ref, path)
    this.#uploads.set(upload.ref, upload)
    return {
      status: 200, json: Array.from({ length: parts }, (_, i) => {
        const number = part + i
        if (number > 10_000) throw new ApiError(422, 'bad-request/part-number-too-large', 'Part number too large')
        // The size changes from part to part, as the reference allows.
        const partsize = this.partSize + (number % 2 ? 0 : 1000)
        upload.granted.set(number, partsize)
        return {
          ref: upload.ref, path, action: 'put/write', ask_about_overwrites: this.at(path) !== undefined, http_method: 'PUT', part_number: number, partsize, available_parts: 10_000,
          parallel_parts: !this.remote, retry_parts: true, expires: new Date(Date.now() + 180_000).toISOString(), headers: {}, parameters: {}, send: { partsize: 'required-header Content-Length', [this.whole ? 'file' : 'partdata']: 'body' },
          upload_uri: sign(`https://${UPLOADS}/${encodeURIComponent(path)}?partNumber=${number}&uploadId=${upload.ref}`),
          ...(this.remote && { direct_connection_info: { version: 1, server_name: 'agent' } }),
        }
      }),
    }
  }
  #upload(ref: string, path: string): Upload {
    const upload = this.#uploads.get(ref)
    if (!upload || upload.path !== path) throw new ApiError(404, 'not-found/file-upload-not-found', `File Upload for id ${ref} not found.`)
    return upload
  }
  #end({ path, parameters: { action, ref, size, etags, provided_mtime: provided, custom_metadata: metadata, async_finalize: background } }: Call): Reply {
    if (action !== 'end') throw this.#violation(`Unexpected action ${String(action)}`)
    if (!ref) throw new ApiError(422, 'bad-request/request-params-required', 'Required request parameter missing: ref')
    const upload = this.#upload(ref, path)
    const parts = [...upload.parts].sort((a, b) => a[0] - b[0])
    if (!parts.length) throw new ApiError(422, 'processing-failure/file-not-uploaded', 'File not uploaded')
    if (etags && !this.remote) {
      if (etags.some((e: any) => upload.parts.get(e.part)?.etag !== e.etag)) throw new ApiError(422, 'processing-failure/file-not-uploaded', 'File not uploaded')
      if (etags.length !== parts.length || etags.some((e: any, i: number) => e.part !== i + 1)) throw new ApiError(422, 'bad-request/invalid-etags', 'Invalid etags')
    } else if (!this.remote) throw this.#violation('The storage returned tags, but the completion lacks them')
    if (!this.remote && parts.slice(0, -1).some(([, p]) => p.data.length < 5 * MIB)) throw new ApiError(422, 'bad-request/invalid-upload-part-size', 'EntityTooSmall')
    const data = Buffer.concat(parts.map(([, p]) => p.data))
    // The service trusts the size, a wrong one would damage the file silently.
    if (size !== data.length || (upload.size !== undefined && upload.size !== size)) throw this.#violation(`Size ${String(size)} does not match ${data.length} bytes`)
    if (metadata) this.#checkMetadata(metadata)
    if (upload.pending > 0 && background) { upload.pending--; return { status: 202, json: { status: 'pending', ref } } }
    this.#parent(path)
    const old = this.at(path)
    if (old?.type === 'directory') throw exists()
    this.#uploads.delete(ref)
    const entry = this.#set({ path, type: 'file', data, mtime: now(), created: old?.created ?? now(), ...(provided && { provided: new Date(provided).toISOString().replace(/\.\d+Z/, 'Z') }), metadata: metadata ?? {}, version: randomUUID() })
    return { status: old ? 200 : 201, json: this.#show(entry) }
  }
  #checkMetadata(metadata: Record<string, unknown>): void {
    if (Object.values(metadata).some(v => v !== null && typeof v !== 'string')) throw this.#violation('Metadata values must be strings')
    if (Object.keys(metadata).length > 32) throw new ApiError(422, 'processing-failure/model-save-error', 'Custom metadata has too many keys')
  }

  #action(copy: boolean) {
    return ({ path, parameters: { destination, overwrite } }: Call): Reply => {
      this.#checkPath(destination, false)
      const source = this.#get(path)
      this.#parent(destination)
      const existing = this.at(destination)
      if (existing && existing !== source && !overwrite) throw exists()
      const apply = () => {
        const all = [source, ...this.#below(path)]
        if (!copy) for (const e of all) this.entries.delete(same(e.path))
        for (const e of all) this.#set({ ...e, path: destination + e.path.slice(source.path.length), metadata: { ...e.metadata }, ...(copy && { version: randomUUID() }) })
      }
      return this.#carryOut(apply)
    }
  }
  #carryOut(apply: () => void): Reply {
    if (!this.background) { apply(); return { status: 201, json: { status: 'completed' } } }
    const id = this.#next++
    this.#migrations.set(id, { polls: 0, apply })
    return { status: 201, json: { status: 'pending', file_migration_id: id } }
  }
  #delete(call: Call, recursive: boolean): () => void {
    const entry = this.#get(call.path)
    const inside = this.#below(call.path)
    if (entry.type === 'directory' && inside.length && !recursive) throw new ApiError(422, 'processing-failure/folder-not-empty', `The folder ${call.path} is not empty.`)
    return () => { for (const e of [entry, ...entry.type === 'directory' ? inside : []]) this.entries.delete(same(e.path)) }
  }

  readonly #operations: Record<string, (call: Call) => Reply> = {
    'POST /sessions': ({ parameters: { username, password, otp, partial_session_id: partial } }) => {
      if (username !== this.user.name || password !== this.user.password) throw new ApiError(401, 'not-authenticated/invalid-username-or-password', 'Invalid username or password')
      const challenge = { partial_session_id: 'partial-1', two_factor_authentication_methods: this.methods }
      if (this.otp !== undefined && otp === undefined) throw new ApiError(401, 'not-authenticated/two-factor-authentication-error', '2FA Authentication error: Enter the code from your app.', challenge)
      if (this.otp !== undefined && partial !== 'partial-1') throw this.#violation('The partial session is missing')
      if (this.otp !== undefined && otp !== this.otp) throw new ApiError(401, 'not-authenticated/one-time-password-incorrect', 'The code is incorrect.')
      const id = randomBytes(20).toString('hex')
      this.sessions.add(id)
      return { status: 201, json: { id, language: 'en', read_only: false } }
    },
    'DELETE /sessions': ({ session }) => { this.sessions.delete(session!); return { status: 200, json: [] } },
    'GET /folders/{path}': ({ path, parameters: { cursor, per_page: requested = 1000, search } }) => {
      if (path && this.#get(path).type !== 'directory') throw this.#violation('A file is not a folder')
      const size = Math.min(Number(requested), this.pageSize)
      const prefix = `2:a+b &x=y%25#${size}:`
      if (cursor !== undefined && !cursor.startsWith(prefix)) throw new ApiError(422, 'bad-request/invalid-cursor', 'Invalid cursor')
      const inside = this.#below(path)
      const found = search === undefined ? inside.filter(e => same(parentOf(e.path)) === same(path)) : inside.filter(e => same(e.path.split('/').at(-1)!).includes(same(search)))
      found.sort((a, b) => a.type.localeCompare(b.type) || (same(a.path) < same(b.path) ? -1 : 1))
      const start = cursor === undefined ? 0 : Number(cursor.slice(prefix.length))
      const next = start + size < found.length ? { 'x-files-cursor': prefix + (start + size), 'x-files-cursor-next': prefix + (start + size) } : {}
      return { status: 200, headers: next as Record<string, string>, json: found.slice(start, start + size).map(e => this.#show(e)) }
    },
    'POST /folders/{path}': ({ path }) => {
      if (!path || this.at(path)) throw exists()
      this.#parent(path)
      return { status: 201, json: this.#show(this.add(path)) }
    },
    'GET /file_actions/metadata/{path}': ({ path }) => ({ status: 200, json: this.#show(this.#get(path)) }),
    'GET /files/{path}': ({ path }) => {
      const entry = this.#get(path)
      if (entry.type === 'directory') throw new ApiError(422, 'bad-request/cannot-download-directory', 'A folder cannot be downloaded.')
      return { status: 200, json: { ...this.#show(entry), download_uri: sign(`https://${DOWNLOADS}/${entry.path.split('/').map(encodeURIComponent).join('/')}?versionId=${entry.version}`) } }
    },
    'POST /files/{path}': call => this.#end(call),
    'POST /file_actions/begin_upload/{path}': call => this.#begin(call),
    'PATCH /files/{path}': ({ path, parameters: { custom_metadata: metadata, provided_mtime: provided } }) => {
      if (metadata) this.#checkMetadata(metadata)
      const entry = this.#get(path)
      if (metadata !== undefined) entry.metadata = metadata ?? {}
      if (provided !== undefined) entry.provided = provided
      return { status: 200, json: this.#show(entry) }
    },
    // This one does not tell when it goes on in the background.
    'DELETE /files/{path}': call => { const apply = this.#delete(call, call.parameters.recursive === 'true'); if (this.background !== 'failed') apply(); return { status: 204 } },
    'POST /file_actions/delete/{path}': call => this.#carryOut(this.#delete(call, call.parameters.recursive === true)),
    'POST /file_actions/copy/{path}': this.#action(true), 'POST /file_actions/move/{path}': this.#action(false),
    'GET /file_migrations/{id}': ({ path }) => {
      const migration = this.#migrations.get(Number(path))
      if (!migration) throw notFound()
      const status = migration.polls++ === 0 ? 'processing' : this.background!
      if (status === 'completed') migration.apply()
      return { status: 200, json: { id: Number(path), status, files_moved: 0, files_total: 0, ...(status === 'failed' && { failure_message: 'The disk is on fire.' }) } }
    },
    'POST /locks/{path}': ({ path, parameters: { exclusive, allow_access_by_any_user: anybody, timeout = 43200, recursive } }) => {
      if (exclusive !== true || anybody !== true) throw new ApiError(422, 'bad-request/request-params-required', 'Required request parameter missing: token, allow_access_by_any_user, or exclusive')
      const held = this.locks.find(l => l.path === path)
      if (held) throw new ApiError(422, 'processing-failure/resource-locked', `exclusive lock ${held.token} at /${path}`)
      const lock = { path, token: randomUUID(), timeout: Math.min(timeout, 604_800) }
      this.locks.push(lock)
      return { status: 201, json: { ...lock, depth: recursive === false ? '0' : 'infinity', recursive: recursive !== false, scope: 'exclusive', exclusive: true, type: 'office', allow_access_by_any_user: true, user_id: 1 } }
    },
    'DELETE /locks/{path}': ({ path, parameters: { token } }) => {
      const index = this.locks.findIndex(l => l.path === path && l.token === token)
      if (index < 0) throw notFound()
      this.locks.splice(index, 1)
      return { status: 204 }
    },
    'POST /bundles': ({ parameters }) => {
      const { paths, permissions, expires_at: expires } = parameters
      const shared = (paths as string[]).map(p => { this.#checkPath(p, false); return this.#get(p) })
      // Links that accept uploads consist of folders only.
      if (permissions === 'write' && shared.some(e => e.type === 'file')) throw new ApiError(422, 'processing-failure/model-save-error', 'Uploads need a folder')
      this.bundles.push(parameters)
      return { status: 201, json: { id: this.#next++, code: 'abc123', url: `https://${SITE}/f/${this.bundles.length}`, paths, permissions, password_protected: Boolean(parameters.password), expires_at: expires ?? null, effective_expires_at: expires ?? null } }
    },
  }
}

function valid(value: unknown, { type, enum: choices, format }: Parameter, query: boolean): boolean {
  if (choices && !choices.includes(value as string)) return false
  if (format === 'date-time') return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value)
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'boolean': return query ? value === 'true' || value === 'false' : typeof value === 'boolean'
    case 'int64': return query ? /^\d+$/.test(value as string) : Number.isSafeInteger(value)
    case 'object': return typeof value === 'object' && !Array.isArray(value)
    case 'array(string)': return Array.isArray(value) && value.every(v => typeof v === 'string')
    case 'etags': return Array.isArray(value) && value.every(v => typeof v.etag === 'string' && Number.isInteger(v.part) && Object.keys(v).length === 2)
    default: return false
  }
}

/** Covers the complete URL, as the signatures of storage providers do. */
function signature(url: URL): string {
  const unsigned = new URL(url)
  unsigned.searchParams.delete('X-Amz-Signature')
  return createHash('sha256').update(unsigned.href).digest('hex')
}
export function sign(url: string): string {
  const target = new URL(url)
  target.searchParams.set('X-Amz-Expires', '180')
  target.searchParams.set('X-Amz-Signature', signature(target))
  return target.href
}
