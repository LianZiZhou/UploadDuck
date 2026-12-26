import { randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import type { TlsOptions } from 'node:tls'
import { readAll } from '../../../src/core/util/streams.ts'

export const PART = 10 * 1024 * 1024
const VERSION_LIMIT = 5

interface Version { version: number; data: Buffer; modified: string; uploaded: string }
export interface Node {
  id: string; parentId: string | undefined; name: string; folder: boolean; data: Buffer; created: string; modified: string; uploaded: string
  permission: number; hidden: boolean; versions: Version[]; nextVersion: number; lockId?: string; share?: Record<string, unknown>
}
interface Upload { metadata: Record<string, unknown>; chunks: Buffer[]; received: number }
interface Call { method: string; path: string; query: Record<string, string>; body: Buffer; headers: http.IncomingHttpHeaders }
class Refused extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
/** A request that Storegate's own client would never send. Tests fail when there is one. */
class Violation extends Refused { constructor(message: string) { super(400, message) } }

/** Stateful stand-in for the Storegate API, as strict as the known requests of Storegate's own client allow. */
export class MockStoregate {
  readonly nodes = new Map<string, Node>()
  readonly uploads = new Map<string, Upload>()
  readonly recycled: Node[] = []
  readonly tickets = new Map<string, Buffer>()
  readonly calls: Call[] = []
  readonly violations: string[] = []
  tokens = new Set(['test-token'])
  configuration: Record<string, unknown> = { hasRecycleBin: true, hasVersioning: true, allowShare: true, isShareProtectionRequired: false }
  version = 'v4.3'
  ignoreRange = false
  /** Another server that delivers the contents. */
  redirectDownloads: string | undefined
  /** Sent instead of the contents of a file. */
  content: { data: Buffer; chunked?: boolean; range?: string } | undefined
  /** Sent instead of executing a request. */
  answer: ((call: Call) => { status: number; body?: unknown } | undefined) | undefined
  /** Executes the next request, but closes the connection instead of answering. */
  dropAnswer = false
  /** Overrides the addresses in the user information. */
  userInfo: Record<string, unknown> | undefined
  /** Runs before a request is processed; a returned status is sent instead. */
  before: ((call: Call) => number | undefined | Promise<number | undefined>) | undefined
  #server: http.Server | undefined
  origin = ''

  constructor() {
    this.add(undefined, 'alice', true)
    this.add(undefined, 'Common', true)
    this.add(undefined, 'Backup', true)
  }

  get roots(): Node[] { return [...this.nodes.values()].slice(0, 3) }
  get port(): number { return (this.#server!.address() as AddressInfo).port }

  async start(tls?: TlsOptions): Promise<this> {
    const handler = (request: http.IncomingMessage, response: http.ServerResponse) => { void this.#handle(request, response) }
    const server = this.#server = tls ? https.createServer(tls, handler) : http.createServer(handler)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    this.origin = `${tls ? 'https' : 'http'}://127.0.0.1:${this.port}`
    return this
  }
  async stop(): Promise<void> {
    this.#server?.closeAllConnections()
    await new Promise(resolve => this.#server?.close(resolve))
  }

  add(parentId: string | undefined, name: string, folder: boolean, data: Buffer = Buffer.alloc(0)): Node {
    const now = new Date().toISOString()
    const node: Node = { id: randomUUID(), parentId, name, folder, data, created: now, modified: now, uploaded: now, permission: 99, hidden: false, versions: [], nextVersion: 1 }
    this.nodes.set(node.id, node)
    return node
  }
  children(id: string): Node[] { return [...this.nodes.values()].filter(n => n.parentId === id).sort((a, b) => a.name.localeCompare(b.name)) }
  child(id: string, name: string): Node | undefined { return this.children(id).find(n => n.name.toLowerCase() === name.toLowerCase()) }
  path(node: Node): string {
    if (node.parentId === undefined) return node.name === 'alice' ? '/Home/alice' : `/${node.name}`
    return `${this.path(this.nodes.get(node.parentId)!)}/${node.name}`
  }
  find(path: string): Node | undefined { return [...this.nodes.values()].find(n => this.path(n).toLowerCase() === path.toLowerCase()) }
  requests(pattern: RegExp): Call[] { return this.calls.filter(c => pattern.test(`${c.method} ${c.path}`)) }

  #json(node: Node): Record<string, unknown> {
    return {
      id: node.id, name: node.name, path: this.path(node), parentId: node.parentId ?? '', size: node.data.length, created: node.created, modified: node.modified,
      uploaded: node.uploaded, versions: node.versions.length, permission: node.permission,
      flags: (node.folder ? 1 : 0) | (node.share ? 2 : 0) | (node.lockId ? 4 : 0) | (node.hidden ? 512 : 0),
    }
  }
  #node(id: string): Node {
    const node = this.nodes.get(id)
    if (!node) throw new Refused(404, 'File not found')
    return node
  }
  #folder(id: unknown): Node {
    const node = this.#node(String(id))
    if (!node.folder) throw new Refused(400, 'Not a folder')
    if (node.permission < 2) throw new Refused(403, 'Access denied')
    return node
  }
  #remove(node: Node, recycle: boolean): void {
    for (const child of this.children(node.id)) this.#remove(child, false)
    this.nodes.delete(node.id)
    if (recycle && this.configuration.hasRecycleBin) this.recycled.push(node)
  }
  /** Makes room for `name` in `parent` as the conflict mode says. Mode 2 (keep both) is not used by UploadDuck. */
  #resolve(parent: Node, name: string, mode: unknown, moving?: Node): Node | undefined {
    if (mode !== 0 && mode !== 1) throw new Violation(`Unknown conflict mode ${String(mode)}`)
    const existing = this.child(parent.id, name)
    if (!existing || existing === moving) return undefined
    if (mode === 0) throw new Refused(409, 'File exists')
    if (existing.lockId) throw new Refused(423, 'File is locked')
    return existing
  }

  async #handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url!, this.origin)
    const call: Call = { method: request.method!, path: decodeURI(url.pathname), query: Object.fromEntries(url.searchParams), body: Buffer.alloc(0), headers: request.headers }
    const send = (status: number, value?: unknown) => {
      if (value === undefined) return void response.writeHead(status, { 'content-length': 0 }).end()
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(value))
    }
    try {
      call.body = await readAll(request)
      this.calls.push(call)
      const status = await this.before?.(call)
      if (status !== undefined) return send(status, { message: `Status ${status}` })
      if (call.path.startsWith(`/api/${this.version}/download/`) && call.method === 'GET') return this.#content(call, response)
      const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
      if (token === undefined || !this.tokens.has(token)) return send(401)
      if (call.path === '/identity/core/connect/userinfo') return send(200, this.userInfo ?? { sub: '1', web_url_api: `${this.origin}/api/`, web_url_web: 'https://web7.storegate.test/' })
      const answer = this.answer?.(call)
      if (answer) return send(answer.status, answer.body)
      const prefix = `/api/${this.version}/`
      if (!call.path.startsWith(prefix)) throw new Violation('Unknown address')
      const [code, value] = this.#route(call, call.path.slice(prefix.length).split('/'))
      if (this.dropAnswer) { this.dropAnswer = false; return void response.destroy() }
      send(code, value)
    } catch (e) {
      if (!(e instanceof Refused)) { if (!response.headersSent) response.destroy(); return }
      if (e instanceof Violation) this.violations.push(`${call.method} ${request.url}: ${e.message}`)
      send(e.status, { message: e.message })
    }
  }

  #content(call: Call, response: http.ServerResponse): void {
    // The address is opened by the browser, which has no access token.
    if (call.headers.authorization !== undefined) { this.violations.push('Access token sent to a download address'); response.writeHead(400).end(); return }
    const ticket = call.path.split('/').at(-1)!
    const data = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    if (!data) return void response.writeHead(404).end()
    if (this.content) {
      const { data, chunked, range } = this.content
      response.writeHead(range ? 206 : 200, { ...(!chunked && { 'content-length': data.length }), ...(range && { 'content-range': range }) })
      return void response.end(data)
    }
    if (this.redirectDownloads) return void response.writeHead(302, { location: `${this.redirectDownloads}/${ticket}`, 'content-length': 0 }).end()
    const range = this.ignoreRange ? undefined : /^bytes=(\d+)-(\d*)$/.exec(call.headers.range ?? '')
    if (!range) return void response.writeHead(200, { 'content-length': data.length, 'content-type': 'application/octet-stream' }).end(data)
    const from = Number(range[1])
    if (from >= data.length) return void response.writeHead(416, { 'content-range': `bytes */${data.length}`, 'content-length': 0 }).end()
    const to = Math.min(range[2] ? Number(range[2]) : Infinity, data.length - 1)
    response.writeHead(206, { 'content-length': to - from + 1, 'content-range': `bytes ${from}-${to}/${data.length}` }).end(data.subarray(from, to + 1))
  }

  #route(call: Call, route: string[]): [status: number, value?: unknown] {
    const { method } = call
    const [resource, second = '', third = '', fourth = ''] = route
    const key = `${method} ${resource}`
    if (key === 'GET settings' && second === 'rootfolders') {
      return [200, this.roots.map((n, i) => ({ name: ['My files', 'Common files', 'Backup'][i], path: this.path(n), rootFolderType: i }))]
    }
    if (key === 'GET settings' && second === 'configuration') return [200, this.configuration]
    if (key === 'GET account' && second === 'storage') {
      const usedMyFiles = [...this.nodes.values()].reduce((sum, n) => sum + n.data.length, 0)
      return [200, { available: 1_000_000_000 - usedMyFiles, usedMyFiles, usedVersions: 20, usedBackup: 300, usedRecyclebin: 4000 }]
    }
    if (resource === 'files') return this.#files(call, second, third, fourth)
    if (key === 'POST download' && second === 'files' && third) {
      expectKeys(call.query, ['stream', 'version'])
      if (call.body.length) throw new Violation('Unexpected body')
      const node = this.#node(third)
      if (node.folder) throw new Refused(400, 'Not a file')
      const version = Number(call.query.version)
      const data = version === 0 ? node.data : node.versions.find(v => v.version === version)?.data
      if (!data) throw new Refused(404, 'Version not found')
      const ticket = randomUUID()
      this.tickets.set(ticket, data)
      return [200, ticket]
    }
    if (resource === 'upload') return this.#upload(call, route)
    if (resource === 'filelocks' && second) {
      const node = this.#node(second)
      if (method === 'POST') {
        const { expire } = json(call, ['owner', 'expire'])
        if (Number.isNaN(Date.parse(String(expire)))) throw new Violation('Invalid expiry date')
        if (node.lockId) throw new Refused(423, 'File is locked')
        node.lockId = randomUUID()
        return [200, { lockId: node.lockId, userId: 'alice' }]
      }
      if (method === 'GET') {
        if (!node.lockId) throw new Refused(404, 'No lock')
        return [200, { lockId: node.lockId, userId: 'alice' }]
      }
      if (method === 'DELETE') {
        if (!node.lockId) throw new Refused(404, 'No lock')
        delete node.lockId
        return [204]
      }
    }
    if (resource === 'fileshares') return this.#shares(call, second, third)
    throw new Violation('Unknown request')
  }

  #files(call: Call, id: string, action: string, version: string): [number, unknown?] {
    const { method, query } = call
    if (method === 'GET' && !id) {
      expectKeys(query, ['path'])
      const node = this.find(query.path!)
      if (!node) throw new Refused(404, 'File not found')
      return [200, this.#json(node)]
    }
    if (method === 'GET' && (id === 'contents' || id === 'search') && !action) {
      const paging = ['pageIndex', 'pageSize', 'sortExpression', 'filter', 'includeHidden']
      expectKeys(query, [...paging, ...(id === 'contents' ? ['path', 'includeParent'] : ['searchCriteria', 'searchRoot', 'fromDate', 'toDate', 'userId'])])
      const root = this.find(id === 'contents' ? query.path! : query.searchRoot!)
      if (!root?.folder) throw new Refused(404, 'Folder not found')
      const text = /^\*(.*)\*$/s.exec(query.searchCriteria ?? '**')?.[1]
      if (text === undefined) throw new Violation('Search text without wildcards')
      const below = (n: Node): Node[] => this.children(n.id).flatMap(c => [c, ...below(c)])
      const all = id === 'contents' ? this.children(root.id) : below(root).filter(n => n.name.toLowerCase().includes(text.toLowerCase()))
      const [index, size] = [Number(query.pageIndex), Number(query.pageSize)]
      return [200, { files: all.slice(index * size, (index + 1) * size).map(n => this.#json(n)), totalRowCount: all.length, ...(query.includeParent === 'true' && { parent: this.#json(root) }) }]
    }
    if (method === 'POST' && !id) {
      const { parentId, name } = json(call, ['parentId', 'name'])
      const parent = this.#folder(parentId)
      const existing = this.child(parent.id, String(name))
      return existing ? [200, this.#json(existing)] : [201, this.#json(this.add(parent.id, String(name), true))]
    }
    const node = this.#node(id)
    if (method === 'GET' && !action) return [200, this.#json(node)]
    if (method === 'DELETE' && !action) {
      if (node.parentId === undefined) throw new Violation('Deletion of a root folder')
      if (node.lockId) throw new Refused(423, 'File is locked')
      if (node.permission < 2) throw new Refused(403, 'Access denied')
      this.#remove(node, true)
      return [204]
    }
    if (method === 'POST' && (action === 'move' || action === 'copy')) {
      const { parentId, name, mode } = json(call, ['parentId', 'name', 'mode'])
      const parent = this.#folder(parentId)
      const existing = this.#resolve(parent, String(name), mode, action === 'move' ? node : undefined)
      if (existing) this.#remove(existing, true)
      if (action === 'move') { node.parentId = parent.id; node.name = String(name); return [204] }
      const copy = (source: Node, to: string, as: string): Node => {
        const target = this.add(to, as, source.folder, source.data)
        for (const child of this.children(source.id)) if (child !== target) copy(child, target.id, child.name)
        return target
      }
      return [200, this.#json(copy(node, parent.id, String(name)))]
    }
    if (method === 'GET' && action === 'versions') {
      const entry = (v: Version) => ({ id: node.id, version: v.version, name: node.name, size: v.data.length, modified: v.modified, uploaded: v.uploaded, uploadedBy: 'alice' })
      return [200, [entry({ ...node, version: 0 }), ...node.versions.map(entry)]]
    }
    if (method === 'DELETE' && action === 'versions' && version) {
      const index = node.versions.findIndex(v => v.version === Number(version))
      if (index < 0) throw new Refused(404, 'Version not found')
      node.versions.splice(index, 1)
      return [204]
    }
    throw new Violation('Unknown request')
  }

  #upload(call: Call, route: string[]): [number, unknown?] {
    const { method, query, body, headers } = call
    if (method === 'POST' && route.length === 2 && route[1] === 'resumable') {
      const metadata = json(call, ['id', 'fileName', 'parentId', 'fileSize', 'modified', 'created', 'accessed', 'attributes', 'flags', 'lockID', 'conflictHandling'])
      if (metadata.fileName !== encodeURIComponent(decodeURIComponent(String(metadata.fileName)))) throw new Violation('The file name is not encoded')
      if (!Number.isSafeInteger(metadata.fileSize)) throw new Violation('Invalid file size')
      const existing = this.#target(metadata)
      if (existing && metadata.conflictHandling === 0) throw new Refused(409, 'File exists')
      const id = randomUUID()
      this.uploads.set(id, { metadata, chunks: [], received: 0 })
      return [200, `${this.origin}/api/${this.version}/upload/resumable/${id}`]
    }
    const id = route[2] ?? ''
    const upload = this.uploads.get(id)
    if (route[1] !== 'resumable' || !upload) throw new Refused(404, 'Unknown upload')
    if (method === 'DELETE') { this.uploads.delete(id); return [204] }
    if (method !== 'PUT') throw new Violation('Unknown request')
    if (headers['content-type'] !== 'application/octet-stream' || headers['content-length'] === undefined) throw new Violation('Invalid headers of a part')
    const total = Number(upload.metadata.fileSize)
    expectKeys(query, ['offset', 'total'])
    if (Number(query.offset) !== upload.received || Number(query.total) !== total) throw new Violation(`Part at ${query.offset} of ${query.total}, expected ${upload.received} of ${total}`)
    upload.received += body.length
    if (upload.received > total) throw new Violation('More content than announced')
    if (upload.received < total && body.length !== PART) throw new Violation(`Part with ${body.length} bytes`)
    upload.chunks.push(body)
    if (upload.received < total) return [308]
    this.uploads.delete(id)
    return [200, this.#json(this.#store(upload))]
  }
  #target(metadata: Record<string, unknown>): Node | undefined {
    const existing = this.child(this.#folder(metadata.parentId).id, decodeURIComponent(String(metadata.fileName)))
    if (existing?.folder) throw new Refused(409, 'A folder has this name')
    if (existing?.lockId && existing.lockId !== metadata.lockID) throw new Refused(423, 'File is locked')
    return existing
  }
  #store({ metadata, chunks }: Upload): Node {
    const existing = this.#target(metadata)
    const node = existing ?? this.add(String(metadata.parentId), decodeURIComponent(String(metadata.fileName)), false)
    if (existing) {
      existing.versions.unshift({ version: existing.nextVersion++, data: existing.data, modified: existing.modified, uploaded: existing.uploaded })
      existing.versions.splice(VERSION_LIMIT)
    }
    node.data = Buffer.concat(chunks)
    node.uploaded = new Date().toISOString()
    if (metadata.modified) node.modified = String(metadata.modified)
    if (metadata.created) node.created = String(metadata.created)
    return node
  }

  #shares(call: Call, second: string, third: string): [number, unknown?] {
    const settings = [
      'password', 'accessLimit', 'accessUntil', 'allowDownload', 'allowUpload', 'uploadHideContents', 'authMethod', 'allowOfficeOnline', 'allowOfficeOnlineEdit',
      'bankIDContacts', 'hideSharerName', 'uploadNotificationEmails', 'allowComments',
    ]
    if (call.method === 'GET' && second === 'fileid' && third) {
      const { share } = this.#node(third)
      // The client only asks for files that are marked as shared.
      if (!share) throw new Violation('The file has no link')
      return [200, share]
    }
    if (call.method === 'POST' && !second) {
      const { fileId, ...rest } = json(call, ['fileId', ...settings])
      const node = this.#node(String(fileId))
      if (node.share) throw new Violation('The file has a link already')
      const id = randomUUID()
      node.share = { id, itemId: node.id, url: `https://web7.storegate.test/share/${id.slice(0, 7)}`, ...rest }
      return [200, checkShare(node, node.share)]
    }
    if (call.method === 'PUT' && second) {
      const node = [...this.nodes.values()].find(n => n.share?.id === second)
      if (!node) throw new Refused(404, 'Not shared')
      node.share = json(call, ['id', 'itemId', 'url', ...settings])
      return [200, checkShare(node, node.share)]
    }
    throw new Violation('Unknown request')
  }
}

function checkShare(node: Node, share: Record<string, unknown>): Record<string, unknown> {
  if (share.allowUpload && !node.folder) throw new Violation('Uploads need a folder')
  if ((share.authMethod === 1) !== (share.password !== '')) throw new Violation('Password and protection do not match')
  return share
}
function expectKeys(value: object, expected: string[]): void {
  const actual = Object.keys(value).sort().join()
  if (actual !== [...expected].sort().join()) throw new Violation(`Expected ${expected.join()} but got ${actual}`)
}
function json(call: Call, keys: string[]): Record<string, unknown> {
  if (!/^application\/json/.test(call.headers['content-type'] ?? '')) throw new Violation('Expected a JSON body')
  const value = JSON.parse(call.body.toString('utf8')) as Record<string, unknown>
  expectKeys(value, keys)
  return value
}
