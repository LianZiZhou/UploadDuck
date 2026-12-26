import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { API, ApiError, checkBody, checkQuery, parseMask, project, route, Violation } from './schema.ts'
import { parseQuery } from './query.ts'

const GOOGLE = 'application/vnd.google-apps.'
export const FOLDER = GOOGLE + 'folder'
const SHORTCUT = GOOGLE + 'shortcut'
export const UNIT = 256 * 1024
const EXPORTS: Record<string, Record<string, string>> = {
  document: { 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'application/pdf': 'pdf', 'text/plain': 'txt' },
  spreadsheet: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx', 'application/pdf': 'pdf', 'text/csv': 'csv' },
  presentation: { 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx', 'application/pdf': 'pdf' },
}

interface MockRevision { id: string; data: Buffer; modifiedTime: string }
export interface MockFile {
  id: string; name: string; mimeType: string; parent?: string; driveId?: string; trashed: boolean; createdTime: string; modifiedTime: string
  /** Oldest first; empty for folders and shortcuts. */
  revisions: MockRevision[]
  properties: Record<string, string>; appProperties: Record<string, string>
  target?: string; permissions: { id: string; type: string; role: string }[]
  /** Belongs to somebody else; `edit` tells whether the user may change it. */
  foreign?: { edit: boolean; shared: boolean }
  /** Needed to access the file. */
  resourceKey?: string
  abusive?: boolean
  /** Exports have to use the links. */
  largeExport?: boolean
}
interface Upload { id: string; method: 'files.create' | 'files.update'; fileId?: string; metadata: Record<string, unknown>; type?: string; total?: number; fields?: string; data: Buffer; result?: string }
export interface LoggedRequest { method: string; path: string; query: Record<string, string>; headers: http.IncomingHttpHeaders; body: Buffer; name?: string; status?: number; batched?: boolean }
interface Reply { status: number; headers?: Record<string, string>; body?: Buffer | string }
interface Call { method: string; url: URL; headers: http.IncomingHttpHeaders; body: Buffer; batched?: boolean }

const token = (n: number): string => randomBytes(n).toString('base64url').slice(0, n)

/** Google Drive in memory. It refuses whatever the documentation does not allow and records it in `violations`. */
export class DriveServer {
  readonly files = new Map<string, MockFile>()
  readonly drives = new Map<string, { id: string; name: string; hidden: boolean; createdTime: string; requestId: string }>()
  readonly uploads = new Map<string, Upload>()
  readonly requests: LoggedRequest[] = []
  readonly violations: string[] = []
  readonly tokens = new Set(['test-token'])
  /** Ids handed out in advance, with the kind of item they may be used for. */
  readonly reserved = new Map<string, string>()
  readonly rootId = '0A' + token(17)
  /** Upper bound of the page size, to make lists span several pages. */
  maxPage = 1000
  limit: string | undefined = '1000000'
  /** Replies to inject; return undefined to go on. `after` failures happen once the request has been executed. */
  intercept: ((request: LoggedRequest) => ApiError | 'reset' | { after: ApiError | 'reset' } | undefined) | undefined
  /** The next upload request stores only this many bytes and then loses its connection (or confirms less than was sent). */
  interruptUpload: { stored: number; reset: boolean } | undefined
  /** Files that lists do not contain yet. */
  readonly unlisted = new Set<string>()
  /** The next reply with content breaks off after this many bytes, or stalls there. */
  truncate: number | undefined
  stall: number | undefined
  /** Stalled replies that the client has given up. */
  abandoned = 0
  #server: http.Server | undefined
  #clock = Date.UTC(2024, 0, 1)
  port = 0

  constructor() { this.#add({ id: this.rootId, name: 'My Drive', mimeType: FOLDER }) }

  async start(): Promise<this> {
    this.#server = http.createServer((req, res) => { void this.#serve(req, res) }).listen(0, '127.0.0.1')
    await new Promise(r => this.#server!.once('listening', r))
    this.port = (this.#server.address() as AddressInfo).port
    return this
  }
  async stop(): Promise<void> { this.#server?.closeAllConnections(); await new Promise(r => this.#server ? this.#server.close(r) : r(undefined)) }

  // ---- fixtures
  now(): string { return new Date(this.#clock += 1000).toISOString() }
  #add(file: Partial<MockFile> & { name: string; mimeType: string }, data?: Buffer): MockFile {
    const time = this.now()
    const id = file.id ?? '1' + token(32)
    const driveId = file.driveId ?? (file.parent === undefined ? undefined : this.files.get(file.parent)?.driveId)
    const f: MockFile = {
      trashed: false, createdTime: time, modifiedTime: time, properties: {}, appProperties: {}, permissions: [{ id: token(20), type: 'user', role: 'owner' }],
      ...file, id, ...(driveId && { driveId }), revisions: data ? [{ id: '0B' + token(20), data, modifiedTime: file.modifiedTime ?? time }] : [],
    }
    this.files.set(id, f)
    return f
  }
  folder(name: string, parent: string | undefined = this.rootId, extra: Partial<MockFile> = {}): MockFile { return this.#add({ name, mimeType: FOLDER, ...(parent !== undefined && { parent }), ...extra }) }
  file(name: string, data: string | Buffer, parent: string | undefined = this.rootId, extra: Partial<MockFile> = {}): MockFile {
    return this.#add({ name, mimeType: 'text/plain', ...(parent !== undefined && { parent }), ...extra }, Buffer.from(data as string))
  }
  /** Item of somebody else, shown under `Shared with me`. */
  foreign(file: MockFile, edit = false): MockFile { delete file.parent; file.foreign = { edit, shared: true }; return file }
  /** Folder in a shared drive of others, which only the folder itself was shared from. */
  guest(name: string): MockFile { return this.foreign(this.#add({ name, mimeType: FOLDER, driveId: '0A' + token(17) }), true) }
  document(name: string, type: string, content: string, parent = this.rootId): MockFile { return this.#add({ name, mimeType: GOOGLE + type, parent }, Buffer.from(content)) }
  shortcut(name: string, target: string, parent = this.rootId): MockFile { return this.#add({ name, mimeType: SHORTCUT, parent, target }) }
  drive(name: string, hidden = false): string {
    const id = '0A' + token(17)
    this.drives.set(id, { id, name, hidden, createdTime: this.now(), requestId: token(8) })
    // The top folder of a shared drive is called `Drive`.
    this.#add({ id, name: 'Drive', mimeType: FOLDER, driveId: id })
    return id
  }
  child(name: string, parent = this.rootId): MockFile | undefined { return [...this.files.values()].find(f => f.name === name && f.parent === parent && !this.#trashed(f)) }
  text(file: MockFile | undefined): string | undefined { return file?.revisions.at(-1)?.data.toString() }

  // ---- state
  #parentOf(f: MockFile): MockFile | undefined { return f.parent === undefined ? undefined : this.files.get(f.parent) }
  #trashed(f: MockFile): boolean { for (let p: MockFile | undefined = f; p; p = this.#parentOf(p)) if (p.trashed) return true; return false }
  #owner(f: MockFile): MockFile['foreign'] { for (let p: MockFile | undefined = f; p; p = this.#parentOf(p)) if (p.foreign) return p.foreign; return undefined }
  #within(f: MockFile, ancestor: string): boolean { for (let p: MockFile | undefined = f; p; p = this.#parentOf(p)) if (p.id === ancestor) return true; return false }

  #get(id: string, call: Call, allDrives: boolean): MockFile {
    const f = this.files.get(id === 'root' ? this.rootId : id)
    const keys = String(call.headers['x-goog-drive-resource-keys'] ?? '').split(',')
    if (!f || (f.driveId && !allDrives) || (f.resourceKey && !keys.includes(`${f.id}/${f.resourceKey}`))) throw new ApiError(404, 'notFound', `File not found: ${id}.`)
    return f
  }
  #editable(f: MockFile): MockFile {
    if (this.#owner(f)?.edit === false) throw new ApiError(403, 'insufficientFilePermissions', `The user does not have sufficient permissions for file ${f.id}.`)
    return f
  }
  #folder(id: string, call: Call, allDrives: boolean): MockFile {
    const f = this.#editable(this.#get(id, call, allDrives))
    if (f.mimeType !== FOLDER) throw new Violation(403, 'parentNotAFolder', 'The specified parent is not a folder.')
    return f
  }
  #link(f: MockFile): string { return `https://drive.google.com/${f.mimeType === FOLDER ? 'drive/folders' : 'file/d'}/${f.id}${f.mimeType === FOLDER ? '' : '/view'}?usp=drivesdk${f.resourceKey ? '&resourcekey=' + f.resourceKey : ''}` }
  #exportLinks(f: MockFile, revision?: string): Record<string, string> | undefined {
    const formats = EXPORTS[f.mimeType.slice(GOOGLE.length)]
    return formats && Object.fromEntries(Object.entries(formats).map(([type, format]) => [type, `http://127.0.0.1:${this.port}/feeds/download/export?id=${f.id}&exportFormat=${format}${revision ? '&revision=' + revision : ''}`]))
  }
  #resource(f: MockFile): Record<string, unknown> {
    const head = f.revisions.at(-1)
    const blob = !f.mimeType.startsWith(GOOGLE) && head
    const hash = (algorithm: string) => blob ? createHash(algorithm).update(blob.data).digest('hex') : undefined
    const foreign = this.#owner(f)
    const edit = foreign?.edit !== false
    const target = f.target === undefined ? undefined : this.files.get(f.target)
    return {
      kind: 'drive#file', id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parent === undefined ? undefined : [f.parent], driveId: f.driveId, trashed: this.#trashed(f), explicitlyTrashed: f.trashed,
      createdTime: f.createdTime, modifiedTime: f.modifiedTime, version: String(f.revisions.length + 1), size: head ? String(head.data.length) : undefined, headRevisionId: blob ? head!.id : undefined,
      md5Checksum: hash('md5'), sha1Checksum: hash('sha1'), sha256Checksum: hash('sha256'), webViewLink: this.#link(f), resourceKey: f.resourceKey, exportLinks: this.#exportLinks(f),
      ...(f.driveId ? {} : { ownedByMe: !foreign, owners: [{ displayName: foreign ? 'Somebody' : 'Me', emailAddress: foreign ? 'somebody@example.com' : 'me@example.com' }] }),
      capabilities: { canEdit: edit, canDownload: f.mimeType !== FOLDER, canAddChildren: f.mimeType === FOLDER && edit, canListChildren: f.mimeType === FOLDER, canReadRevisions: edit && f.mimeType !== FOLDER && f.mimeType !== SHORTCUT },
      ...(Object.keys(f.properties).length && { properties: f.properties }), ...(Object.keys(f.appProperties).length && { appProperties: f.appProperties }),
      ...(f.target !== undefined && { shortcutDetails: { targetId: f.target, targetMimeType: target?.mimeType ?? 'text/plain', targetResourceKey: target?.resourceKey } }),
    }
  }
  #driveResource(id: string): Record<string, unknown> {
    const d = this.drives.get(id)
    if (!d) throw new ApiError(404, 'notFound', `Shared drive not found: ${id}`)
    return { kind: 'drive#drive', id, name: d.name, hidden: d.hidden, createdTime: d.createdTime, capabilities: { canAddChildren: true, canListChildren: true } }
  }

  // ---- transport
  async #serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    const url = new URL(req.url!, `http://127.0.0.1:${this.port}`)
    try { for await (const c of req) chunks.push(c as Buffer) } catch { return }
    const call: Call = { method: req.method!, url, headers: req.headers, body: Buffer.concat(chunks) }
    const reply = this.#handle(call)
    if (reply === 'reset') return void req.socket.destroy()
    if (this.stall !== undefined && Buffer.isBuffer(reply.body)) {
      res.once('close', () => { this.abandoned++ })
      res.writeHead(reply.status, { 'content-length': reply.body.length, ...reply.headers }).write(reply.body.subarray(0, this.stall))
      this.stall = undefined
      return
    }
    if (this.truncate !== undefined && Buffer.isBuffer(reply.body)) {
      res.writeHead(reply.status, { 'content-length': reply.body.length, ...reply.headers }).write(reply.body.subarray(0, this.truncate), () => setTimeout(() => req.socket.destroy(), 10))
      this.truncate = undefined
      return
    }
    res.writeHead(reply.status, { 'content-length': Buffer.byteLength(reply.body ?? ''), ...reply.headers }).end(reply.body)
  }

  #handle(call: Call): Reply | 'reset' {
    const { method, url, headers, body } = call
    const logged: LoggedRequest = { method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body, ...(call.batched && { batched: true }) }
    this.requests.push(logged)
    let reply: Reply | 'reset'
    try {
      const injected = this.intercept?.(logged)
      if (injected === 'reset') return 'reset'
      if (injected instanceof ApiError) throw injected
      reply = this.#dispatch(call, logged)
      if (injected?.after === 'reset') return 'reset'
      if (injected) throw injected.after
    } catch (e) {
      const error = e instanceof ApiError ? e : new ApiError(500, 'internalError', String(e))
      if (!(e instanceof ApiError)) this.violations.push(String((e as Error).stack))
      if (error instanceof Violation) this.violations.push(`${method} ${url.pathname}${url.search}: ${error.message}`)
      reply = { status: error.status, headers: { 'content-type': 'application/json; charset=UTF-8', ...error.headers }, body: error.body }
    }
    if (reply !== 'reset') logged.status = reply.status
    return reply
  }

  #dispatch(call: Call, logged: LoggedRequest): Reply | 'reset' {
    const { url, headers } = call
    // Session URIs carry their own authorization.
    if (url.searchParams.has('upload_id')) return this.#session(call)
    if (url.searchParams.has('access_token')) throw new Violation(400, 'invalidParameter', 'Tokens in URLs are deprecated')
    if (!this.tokens.has(String(headers.authorization ?? '').replace(/^Bearer /, ''))) throw new ApiError(401, 'authError', 'Invalid Credentials', { 'www-authenticate': 'Bearer realm="https://accounts.google.com/"' })
    if (url.pathname === API.batchPath) return this.#batch(call)
    if (url.pathname === '/feeds/download/export') {
      const f = this.#get(url.searchParams.get('id')!, call, true)
      return { status: 200, body: this.#exported(f, url.searchParams.get('exportFormat')!, url.searchParams.get('revision') ?? undefined) }
    }
    const { name, upload, args } = route(call.method, url.pathname)
    logged.name = name
    checkQuery(name, url.searchParams, upload)
    if (upload) return this.#startUpload(name as Upload['method'], args.fileId, call)
    return this.#execute(name, args, call)
  }

  #json(schema: string, value: unknown, call: Call, fallback: string): Reply {
    const fields = call.url.searchParams.get('fields') ?? fallback
    return { status: 200, headers: { 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify(project(value, parseMask(fields, schema))) }
  }
  #body(call: Call): Record<string, unknown> {
    if (!/^application\/json(; ?charset=utf-8)?$/i.test(call.headers['content-type'] ?? '')) throw new Violation(400, 'badContent', 'Unsupported content type')
    return JSON.parse(call.body.toString('utf8')) as Record<string, unknown>
  }

  #batch(call: Call): Reply {
    const boundary = /^multipart\/mixed; boundary=(\S+)$/.exec(call.headers['content-type'] ?? '')?.[1]
    const parts = call.body.toString('utf8').split(`--${boundary}`)
    if (!boundary || parts[0] !== '' || parts.at(-1)!.trim() !== '--') throw new Violation(400, 'badRequest', 'Failed to parse batch request')
    const inner = parts.slice(1, -1).map(part => {
      const m = /^\r\n([^]*?)\r\n\r\n(\w+) (\/\S*) HTTP\/1\.1\r\n([^]*?\r\n)?\r\n([^]*)\r\n$/.exec(part)
      const id = /^content-id: *(\S+)$/im.exec(m?.[1] ?? '')?.[1]
      if (!m || !id || !/^content-type: *application\/http$/im.test(m[1]!)) throw new Violation(400, 'badRequest', 'Failed to parse batch request')
      const headers = Object.fromEntries((m[4] ?? '').split('\r\n').filter(Boolean).map(l => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]))
      if (m[3]!.length > 8000) throw new Violation(400, 'badRequest', 'URL is too long')
      if (/^\/upload|alt=media|\/export\?/.test(m[3]!)) throw new Violation(400, 'badRequest', 'Media is not supported in batches')
      if (headers['content-length'] !== undefined && Number(headers['content-length']) !== Buffer.byteLength(m[5]!)) throw new Violation(400, 'badRequest', 'Wrong content length')
      return { id, call: { method: m[2]!, url: new URL(m[3]!, call.url), headers: { authorization: call.headers.authorization, ...headers }, body: Buffer.from(m[5]!), batched: true } satisfies Call }
    })
    if (inner.length > 100) throw new Violation(400, 'badRequest', 'The batch request must not contain more than 100 calls')
    // The order of execution is not defined.
    const replies = inner.map(() => undefined as Reply | undefined)
    for (let i = inner.length - 1; i >= 0; i--) { const r = this.#handle(inner[i]!.call); replies[i] = r === 'reset' ? { status: 503, body: '' } : r }
    const separator = 'batch_' + token(24)
    const body = replies.map((r, i) => [
      `--${separator}`, 'Content-Type: application/http', `Content-ID: response-${inner[i]!.id}`, '', `HTTP/1.1 ${r!.status} ${http.STATUS_CODES[r!.status]}`,
      ...Object.entries(r!.headers ?? {}).map(([k, v]) => `${k}: ${v}`), `Content-Length: ${Buffer.byteLength(r!.body ?? '')}`, '', String(r!.body ?? ''), '',
    ].join('\r\n')).join('')
    return { status: 200, headers: { 'content-type': `multipart/mixed; boundary=${separator}` }, body: `${body}--${separator}--\r\n` }
  }

  // ---- methods
  #execute(name: string, args: Record<string, string>, call: Call): Reply {
    const q = call.url.searchParams
    const all = q.get('supportsAllDrives') === 'true'
    const media = q.get('alt') === 'media'
    // Revisions, exports and permissions of shared drive items do not need the parameter when the method has none.
    const file = () => this.#get(args.fileId!, call, all || !('supportsAllDrives' in API.methods[name]!.query))
    const fileReply = (f: MockFile) => this.#json('File', this.#resource(f), call, 'kind,id,name,mimeType,resourceKey')
    switch (name) {
      case 'about.get':
        if (!q.has('fields')) throw new Violation(400, 'required', "The 'fields' parameter is required for this method.")
        return this.#json('About', { user: { displayName: 'Me', emailAddress: 'me@example.com' }, storageQuota: { limit: this.limit, usage: '250000' } }, call, '')
      case 'files.get': return media ? this.#media(file(), undefined, call) : fileReply(file())
      case 'files.generateIds': {
        const ids = Array.from({ length: Number(q.get('count') ?? 10) }, () => '1' + token(32))
        for (const id of ids) this.reserved.set(id, q.get('type') ?? 'files')
        return this.#json('GeneratedIds', { kind: 'drive#generatedIds', space: 'drive', ids }, call, 'kind,space,ids')
      }
      case 'files.list': return this.#list(call)
      case 'files.create': {
        const body = this.#body(call)
        const f = this.#create(body, undefined, call)
        return fileReply(f)
      }
      case 'files.update': return fileReply(this.#update(file(), this.#body(call), call))
      case 'files.copy': {
        const source = file()
        const body = this.#body(call)
        checkBody('File', body)
        if (source.mimeType === FOLDER) throw new Violation(403, 'cannotCopyFile', 'This file cannot be copied by the user.')
        const parent = this.#onlyParent(body, call, all) ?? source.parent
        const { target, properties, mimeType } = source
        return fileReply(this.#add({
          ...this.#reservedId(body, mimeType),
          name: body.name === undefined ? `Copy of ${source.name}` : String(body.name), mimeType, properties: { ...properties }, ...(parent !== undefined && { parent }),
          ...(target !== undefined && { target }), ...(body.modifiedTime !== undefined && { modifiedTime: time(body.modifiedTime) }),
        }, source.revisions.at(-1)?.data))
      }
      case 'files.delete': {
        const f = file()
        if (this.#owner(f)) throw new ApiError(403, 'insufficientFilePermissions', 'The user does not have sufficient permissions for this file.')
        if (this.drives.has(f.id) || f.id === this.rootId) throw new Violation(403, 'cannotDelete', 'The root folder cannot be deleted')
        for (const other of [...this.files.values()].filter(o => this.#within(o, f.id))) this.files.delete(other.id)
        return { status: 204 }
      }
      case 'files.export': {
        const f = file()
        const format = EXPORTS[f.mimeType.slice(GOOGLE.length)]?.[q.get('mimeType')!]
        if (!f.mimeType.startsWith(GOOGLE) || !format) throw new Violation(403, 'fileNotExportable', 'Export only supports Docs Editors files.')
        if (f.largeExport) throw new ApiError(403, 'exportSizeLimitExceeded', 'This file is too large to be exported.')
        return { status: 200, headers: { 'content-type': q.get('mimeType')! }, body: this.#exported(f, format) }
      }
      case 'drives.list': {
        const drives = [...this.drives.keys()].map(id => this.#driveResource(id))
        return this.#page(drives, 'drives', 'DriveList', Math.min(Number(q.get('pageSize') ?? 10), this.maxPage), call, 'kind,nextPageToken,drives(kind,id,name)')
      }
      case 'drives.get': return this.#json('Drive', this.#driveResource(args.driveId!), call, 'kind,id,name')
      case 'drives.create': {
        const body = this.#body(call)
        checkBody('Drive', body)
        if (!body.name) throw new Violation(400, 'required', 'The name is required')
        if ([...this.drives.values()].some(d => d.requestId === q.get('requestId'))) throw new ApiError(409, 'duplicate', 'A shared drive already exists with the provided request ID.')
        const id = this.drive(String(body.name))
        this.drives.get(id)!.requestId = q.get('requestId')!
        return this.#json('Drive', this.#driveResource(id), call, 'kind,id,name')
      }
      case 'drives.update': {
        const body = this.#body(call)
        checkBody('Drive', body)
        this.#driveResource(args.driveId!)
        this.drives.get(args.driveId!)!.name = String(body.name)
        return this.#json('Drive', this.#driveResource(args.driveId!), call, 'kind,id,name')
      }
      case 'drives.delete': {
        const id = args.driveId!
        this.#driveResource(id)
        if ([...this.files.values()].some(f => f.id !== id && f.driveId === id && !this.#trashed(f))) throw new ApiError(403, 'cannotDeleteDriveWithItems', 'A shared drive cannot be deleted while it contains items.')
        this.drives.delete(id)
        for (const f of [...this.files.values()]) if (f.driveId === id) this.files.delete(f.id)
        return { status: 204 }
      }
      case 'revisions.list': {
        const f = this.#editable(file())
        if (f.mimeType === FOLDER) throw new Violation(403, 'revisionsNotSupported', 'The file does not support revisions.')
        return this.#page(f.revisions.map(r => this.#revision(f, r)), 'revisions', 'RevisionList', Math.min(Number(q.get('pageSize') ?? 200), this.maxPage), call, 'kind,nextPageToken,revisions(kind,id)')
      }
      case 'revisions.get': case 'revisions.delete': {
        const f = this.#editable(file())
        const r = f.revisions.find(x => x.id === args.revisionId)
        if (!r) throw new ApiError(404, 'notFound', `Revision not found: ${args.revisionId}.`)
        if (name === 'revisions.get') return media ? this.#media(f, r, call) : this.#json('Revision', this.#revision(f, r), call, 'kind,id,mimeType,modifiedTime')
        if (f.mimeType.startsWith(GOOGLE) || r === f.revisions.at(-1)) throw new ApiError(400, 'cannotDeleteRevision', 'This revision cannot be deleted.')
        f.revisions.splice(f.revisions.indexOf(r), 1)
        return { status: 204 }
      }
      case 'permissions.list': return this.#page(file().permissions, 'permissions', 'PermissionList', Number(q.get('pageSize') ?? 100), call, 'kind,nextPageToken,permissions(kind,id,type,role)')
      case 'permissions.create': {
        const f = this.#editable(file())
        const body = this.#body(call)
        checkBody('Permission', body)
        if (body.type !== 'anyone' || !['reader', 'commenter', 'writer'].includes(String(body.role)) || q.has('sendNotificationEmail')) throw new Violation(400, 'invalidSharingRequest', 'Bad Request')
        const permission = { id: 'anyoneWithLink', type: 'anyone', role: String(body.role) }
        f.permissions = [...f.permissions.filter(p => p.id !== permission.id), permission]
        return this.#json('Permission', permission, call, 'kind,id,type,role')
      }
      default: throw new Violation(501, 'notImplemented', `${name} is not part of the mock`)
    }
  }

  #revision(f: MockFile, r: MockRevision): Record<string, unknown> {
    const blob = !f.mimeType.startsWith(GOOGLE)
    return {
      kind: 'drive#revision', id: r.id, modifiedTime: r.modifiedTime, mimeType: f.mimeType, lastModifyingUser: { displayName: 'Me', emailAddress: 'me@example.com' },
      ...(blob ? { size: String(r.data.length), md5Checksum: createHash('md5').update(r.data).digest('hex') } : { exportLinks: this.#exportLinks(f, r.id) }),
    }
  }
  #exported(f: MockFile, format: string, revision?: string): string {
    const r = revision === undefined ? f.revisions.at(-1) : f.revisions.find(x => x.id === revision)
    return `${format}:${r!.data}`
  }

  #media(f: MockFile, revision: MockRevision | undefined, call: Call): Reply {
    if (f.mimeType.startsWith(GOOGLE)) throw new Violation(403, 'fileNotDownloadable', 'Only files with binary content can be downloaded. Use Export with Docs Editors files.')
    const acknowledged = call.url.searchParams.get('acknowledgeAbuse') === 'true'
    if (f.abusive && !acknowledged) throw new ApiError(403, 'cannotDownloadAbusiveFile', 'This file has been identified as malware or spam and cannot be downloaded.')
    if (!f.abusive && acknowledged) throw new Violation(403, 'invalidAbuseAcknowledgment', 'Only files that have been flagged may be acknowledged')
    const { data } = revision ?? f.revisions.at(-1)!
    const { range } = call.headers
    if (range === undefined) return { status: 200, headers: { 'content-type': f.mimeType }, body: data }
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)
    if (!m) throw new Violation(400, 'badRequest', `Invalid range ${range}`)
    const from = Number(m[1]), to = Math.min(m[2] ? Number(m[2]) : Infinity, data.length - 1)
    if (from >= data.length) return { status: 416, headers: { 'content-range': `bytes */${data.length}` }, body: 'Request range not satisfiable' }
    return { status: 206, headers: { 'content-type': f.mimeType, 'content-range': `bytes ${from}-${to}/${data.length}` }, body: data.subarray(from, to + 1) }
  }

  #page(items: unknown[], key: string, schema: string, size: number, call: Call, fallback: string): Reply {
    const q = call.url.searchParams
    const context = createHash('sha1').update([...q].filter(([k]) => k !== 'pageToken').map(p => p.join('=')).sort().join('&')).digest('hex')
    const [, hash, start] = /^~(\w+)-(\d+)$/.exec(q.get('pageToken') ?? `~${context}-0`) ?? []
    // Page tokens are only valid for the same query.
    if (hash !== context) throw new Violation(400, 'invalid', 'Invalid page token')
    const from = Number(start)
    const more = from + size < items.length
    const fields = q.get('fields')
    if (more && fields && !('nextPageToken' in parseMask(fields, schema))) throw new Violation(400, 'required', 'nextPageToken is not requested although there are more pages')
    return this.#json(schema, { [key]: items.slice(from, from + size), ...(more && { nextPageToken: `~${context}-${from + size}` }) }, call, fallback)
  }

  #list(call: Call): Reply {
    const p = call.url.searchParams
    const flag = (name: string) => p.get(name) === 'true'
    const corpora = p.get('corpora') ?? 'user'
    const driveId = p.get('driveId') ?? undefined
    if (!['user', 'drive', 'allDrives'].includes(corpora) || (corpora === 'drive') !== (driveId !== undefined)) throw new Violation(400, 'invalid', 'The driveId parameter must be specified if and only if corpora is set to drive.')
    if (corpora !== 'user' && !flag('includeItemsFromAllDrives')) throw new Violation(403, 'teamDrivesNotSupported', 'The includeItemsFromAllDrives parameter must be set to true')
    if (flag('includeItemsFromAllDrives') && !flag('supportsAllDrives')) throw new Violation(403, 'teamDrivesNotSupported', 'The supportsAllDrives parameter must be set to true')
    if (driveId !== undefined) this.#driveResource(driveId)
    const query = parseQuery(p.get('q') ?? 'trashed = false or trashed = true')
    if (query.fullText && p.has('orderBy')) throw new Violation(400, 'badRequest', 'Sorting is not supported for queries with fullText terms.')
    const root = (id: string) => id === 'root' ? this.rootId : id
    for (const id of query.parents) {
      try { this.#get(id, call, flag('supportsAllDrives')) } catch { throw new ApiError(404, 'notFound', 'File not found: .') }
    }
    const known = query.parents.map(root)
    const files = [...this.files.values()].filter(f => {
      if (f.id === this.rootId || this.drives.has(f.id) || this.unlisted.has(f.id)) return false
      // Items of shared drives that the user has never opened are not part of the user corpus.
      if (corpora === 'drive' ? f.driveId !== driveId : corpora === 'user' && f.driveId && this.drives.has(f.driveId) && !f.foreign?.shared) return false
      // Files protected by a resource key are found by nobody who has not opened them before.
      const parents = f.parent === undefined ? [] : [f.parent, ...(f.parent === this.rootId ? ['root'] : [])]
      return query.test({ name: f.name, text: f.mimeType === FOLDER ? '' : f.revisions.at(-1)?.data.toString('utf8', 0, 4096) ?? '', mimeType: f.mimeType, trashed: this.#trashed(f), sharedWithMe: f.foreign?.shared === true, parents })
        && (known.length === 0 || (f.parent !== undefined && known.includes(f.parent)))
    })
    return this.#page(files.map(f => this.#resource(f)), 'files', 'FileList', Math.min(Number(p.get('pageSize') ?? 100), this.maxPage), call, 'kind,nextPageToken,incompleteSearch,files(kind,id,name,mimeType,resourceKey)')
  }

  /** A file with a reserved id is created once, however often the request arrives. */
  #reservedId(body: Record<string, unknown>, mimeType: string): { id?: string } {
    if (body.id === undefined) return {}
    const id = String(body.id)
    if (mimeType.startsWith(GOOGLE) && mimeType !== FOLDER && mimeType !== SHORTCUT) throw new Violation(400, 'invalid', 'Generated IDs are not supported for Google Workspace files')
    if (this.reserved.get(id) !== (mimeType === SHORTCUT ? 'shortcuts' : 'files')) throw new Violation(400, 'invalid', `The provided file ID is not usable: ${id}`)
    if (this.files.has(id)) throw new ApiError(409, 'fileIdInUse', 'A file already exists with the provided ID.')
    return { id }
  }
  #onlyParent(body: Record<string, unknown>, call: Call, all: boolean): string | undefined {
    const parents = body.parents as string[] | undefined
    if (parents === undefined) return undefined
    if (!Array.isArray(parents) || parents.length !== 1) throw new Violation(400, 'invalid', 'A file must have exactly one parent')
    return this.#folder(parents[0]!, call, all).id
  }

  #create(body: Record<string, unknown>, data: Buffer | undefined, call: Call): MockFile {
    checkBody('File', body, ['trashed'])
    const all = call.url.searchParams.get('supportsAllDrives') === 'true'
    const parent = this.#onlyParent(body, call, all) ?? this.rootId
    const mimeType = String(body.mimeType ?? 'application/octet-stream')
    if (data && mimeType.startsWith(GOOGLE)) throw new Violation(400, 'badRequest', 'The upload would be converted to a Google document')
    const target = (body.shortcutDetails as { targetId?: string } | undefined)?.targetId
    return this.#add({
      ...this.#reservedId(body, mimeType),
      name: String(body.name ?? 'Untitled'), mimeType, parent, properties: properties({}, body.properties), appProperties: properties({}, body.appProperties),
      ...(target !== undefined && { target }), ...(body.createdTime !== undefined && { createdTime: time(body.createdTime) }), ...(body.modifiedTime !== undefined && { modifiedTime: time(body.modifiedTime) }),
    }, data ?? (mimeType.startsWith(GOOGLE) ? undefined : Buffer.alloc(0)))
  }

  #update(f: MockFile, body: Record<string, unknown>, call: Call, data?: Buffer): MockFile {
    this.#editable(f)
    // Parents are changed with parameters, and the creation date is fixed.
    checkBody('File', body, ['parents', 'id', 'createdTime'])
    const q = call.url.searchParams
    const all = q.get('supportsAllDrives') === 'true'
    const add = q.get('addParents')?.split(',') ?? []
    const remove = q.get('removeParents')?.split(',') ?? []
    if (data && f.mimeType.startsWith(GOOGLE)) throw new Violation(400, 'badRequest', 'The upload would replace a Google document')
    if (add.length > 1) throw new Violation(403, 'multipleParentsNotSupported', 'A file can only have one parent')
    if (add.length) {
      const parent = this.#folder(add[0]!, call, all)
      if (parent.id === f.parent) throw new Violation(400, 'badRequest', 'The file already has this parent')
      if (f.parent !== undefined && !remove.includes(f.parent)) throw new Violation(403, 'cannotAddParent', 'Increasing the number of parents is not allowed')
      if (this.#within(parent, f.id)) throw new ApiError(400, 'badRequest', 'The parent would create a cycle')
      if (f.mimeType === FOLDER && parent.driveId && parent.driveId !== f.driveId) throw new Violation(403, 'teamDrivesFolderMoveInNotSupported', 'Moving folders into shared drives is not supported.')
      if (parent.driveId) f.driveId = parent.driveId; else delete f.driveId
      f.parent = parent.id
    } else if (remove.length) throw new Violation(403, 'cannotRemoveParent', 'A file must have a parent')
    if (body.trashed !== undefined && this.#owner(f)) throw new ApiError(403, 'insufficientFilePermissions', 'Only the owner can trash a file.')
    if (body.trashed !== undefined) f.trashed = body.trashed === true
    if (body.name !== undefined) f.name = String(body.name)
    if (body.mimeType !== undefined && data) f.mimeType = String(body.mimeType)
    f.properties = properties(f.properties, body.properties)
    f.appProperties = properties(f.appProperties, body.appProperties)
    if (body.modifiedTime !== undefined) f.modifiedTime = time(body.modifiedTime)
    else if (body.name !== undefined || data) f.modifiedTime = this.now()
    if (data) f.revisions.push({ id: '0B' + token(20), data, modifiedTime: f.modifiedTime })
    return f
  }

  // ---- uploads
  #startUpload(method: Upload['method'], fileId: string | undefined, call: Call): Reply {
    const { url, headers, body } = call
    const type = headers['content-type'] ?? ''
    const fields = url.searchParams.get('fields') ?? undefined
    const existing = fileId === undefined ? undefined : this.#editable(this.#get(fileId, call, url.searchParams.get('supportsAllDrives') === 'true'))
    switch (url.searchParams.get('uploadType')) {
      case 'multipart': {
        const boundary = /^multipart\/related; boundary=(\S+)$/.exec(type)?.[1]
        const text = body.toString('latin1')
        const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`
        const middle = text.indexOf(`\r\n--${boundary}\r\nContent-Type: `)
        const start = text.indexOf('\r\n\r\n', middle + 4) + 4
        const end = text.lastIndexOf(`\r\n--${boundary}--`)
        if (!boundary || !text.startsWith(head) || middle < 0 || end < start) throw new Violation(400, 'badContent', 'Malformed multipart body')
        const metadata = JSON.parse(body.subarray(head.length, middle).toString('utf8')) as Record<string, unknown>
        const data = Buffer.from(body.subarray(start, end))
        const file = existing ? this.#update(existing, metadata, call, data) : this.#create(metadata, data, call)
        return this.#json('File', this.#resource(file), call, 'kind,id,name,mimeType')
      }
      case 'resumable': {
        const metadata = body.length ? this.#body(call) : {}
        checkBody('File', metadata, existing ? ['parents', 'id', 'createdTime'] : ['trashed'])
        if (!existing) this.#onlyParent(metadata, call, true)
        const length = headers['x-upload-content-length']
        if (length !== undefined && !/^\d+$/.test(String(length))) throw new Violation(400, 'badRequest', 'Invalid X-Upload-Content-Length')
        const upload: Upload = {
          id: 'ABP' + token(40), method, metadata, data: Buffer.alloc(0), ...(fileId !== undefined && { fileId }), ...(fields !== undefined && { fields }), ...(length !== undefined && { total: Number(length) }),
        }
        this.uploads.set(upload.id, upload)
        return { status: 200, headers: { location: `http://127.0.0.1:${this.port}${url.pathname}?uploadType=resumable&supportsAllDrives=true&upload_id=${upload.id}` } }
      }
      default: throw new Violation(400, 'invalidParameter', 'Invalid uploadType')
    }
  }

  #session(call: Call): Reply | 'reset' {
    const { url, headers, body, method } = call
    const upload = this.uploads.get(url.searchParams.get('upload_id')!)
    if (!upload) throw new ApiError(404, 'notFound', 'The upload session does not exist')
    if (method === 'DELETE') { this.uploads.delete(upload.id); return { status: 499 } }
    if (method !== 'PUT') throw new Violation(405, 'badRequest', 'Only PUT is allowed')
    const done = (): Reply => {
      const answer = { ...call, url: new URL(url.pathname + '?supportsAllDrives=true' + (upload.fields ? `&fields=${encodeURIComponent(upload.fields)}` : ''), url) }
      if (!upload.result) upload.result = (upload.fileId === undefined ? this.#create(upload.metadata, upload.data, answer) : this.#update(this.#get(upload.fileId, call, true), upload.metadata, answer, upload.data)).id
      return this.#json('File', this.#resource(this.files.get(upload.result)!), answer, 'kind,id,name,mimeType')
    }
    const incomplete = (): Reply => ({ status: 308, ...(upload.data.length && { headers: { range: `bytes=0-${upload.data.length - 1}` } }) })
    const m = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+|\*)$/.exec(String(headers['content-range'] ?? ''))
    if (!m) throw new Violation(400, 'badRequest', `Invalid Content-Range ${headers['content-range']}`)
    const total = m[3] === '*' ? undefined : Number(m[3])
    if (total !== undefined && upload.total !== undefined && total !== upload.total) throw new Violation(400, 'badRequest', 'The total size has changed')
    if (m[1] === undefined) {
      if (body.length) throw new Violation(400, 'badRequest', 'A status request has no body')
      return upload.result ? done() : incomplete()
    }
    const from = Number(m[1]), to = Number(m[2])
    const last = total !== undefined && to === total - 1
    if (headers['content-length'] === undefined || to - from + 1 !== body.length) throw new Violation(400, 'badRequest', 'Content-Length does not match Content-Range')
    if (from !== upload.data.length) throw new Violation(400, 'badRequest', `Expected data at ${upload.data.length}, got ${from}`)
    if (!last && body.length % UNIT) throw new Violation(400, 'badRequest', 'The size of a chunk must be a multiple of 256 KB')
    const interruption = this.interruptUpload
    if (interruption) {
      this.interruptUpload = undefined
      upload.data = Buffer.concat([upload.data, body.subarray(0, interruption.stored)])
      if (last && interruption.stored >= body.length) done()
      return interruption.reset ? 'reset' : incomplete()
    }
    upload.data = Buffer.concat([upload.data, body])
    return last ? done() : incomplete()
  }
}

function time(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value)) throw new Violation(400, 'invalid', `Invalid date ${String(value)}`)
  return new Date(value).toISOString()
}
function properties(old: Record<string, string>, changes: unknown): Record<string, string> {
  const merged = { ...old, ...(changes as Record<string, string | null> | undefined) }
  const result = Object.fromEntries(Object.entries(merged).filter((e): e is [string, string] => e[1] !== null))
  for (const [k, v] of Object.entries(result)) if (typeof v !== 'string' || Buffer.byteLength(k + v) > 124) throw new ApiError(400, 'invalid', 'Properties are limited to 124 bytes')
  if (Object.keys(result).length > 30) throw new ApiError(403, 'numPropertiesExceeded', 'Too many properties')
  return result
}
