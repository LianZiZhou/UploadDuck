import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHasher } from '../../../src/core/util/checksum.ts'
import { readAll } from '../../../src/core/util/streams.ts'

/**
 * Stateful Microsoft Graph v1.0, written from the reference (driveItem, uploadSession, site, group, JSON batching,
 * long-running actions). It refuses whatever the reference does not describe, so that a wrong request fails a test.
 * Files are served and uploaded on a second origin, as in the real service, which refuses bearer tokens.
 */
export interface MockItem {
  id: string
  name: string
  drive: MockDrive
  parent?: MockItem
  type: 'folder' | 'file' | 'package' | 'remote'
  data: Buffer
  remote?: MockItem
  created: string
  modified: string
  fileCreated?: string
  fileModified?: string
  etag: number
  mimeType?: string
  versions: { id: string; data: Buffer; modified: string }[]
  checkedOut?: boolean
  permissions: { id: string; type: string; scope: string; password?: string; expires?: string }[]
}
export interface MockDrive { id: string; name: string; driveType: 'personal' | 'business' | 'documentLibrary'; root: MockItem; webUrl: string; items: Map<string, MockItem>; recycled: MockItem[]; purged: string[]; quota: { total: number; used: number } }
export interface MockSite { id: string; name: string; displayName: string; webUrl: string; drives: MockDrive[]; sites: MockSite[]; hidden?: boolean; isPersonalSite?: boolean }
export interface MockGroup { id: string; displayName: string; groupTypes: string[]; drives: MockDrive[] }
interface Upload { id: string; parent?: MockItem; name?: string; existing?: MockItem; behavior: string; info?: { createdDateTime?: string; lastModifiedDateTime?: string }; total?: number; chunks: Buffer[]; received: number }
interface Copy { polls: number; result?: string; error?: { code: string; message: string } }
interface Reply { status: number; body?: unknown; headers?: Record<string, string> }
export interface Logged { origin: 'graph' | 'files'; method: string; path: string; headers: http.IncomingHttpHeaders; body: string; batched?: boolean }

const UNIT = 327_680
const MAX_RANGE = 60 * 1024 * 1024
const RESERVED = /["*:<>?/\\|]|^ | $|\.$|^~\$|_vti_|^(\.lock|con|prn|aux|nul|com\d|lpt\d|desktop\.ini)$/i
/** Properties of a driveItem that `$select` may name. */
const PROPERTIES = new Set('id,name,size,eTag,cTag,createdDateTime,lastModifiedDateTime,createdBy,lastModifiedBy,fileSystemInfo,file,folder,package,bundle,root,remoteItem,parentReference,webUrl,publication,shared,description,deleted,image,photo,searchResult,sharepointIds,specialFolder,@microsoft.graph.downloadUrl'.split(','))

class Failure extends Error {
  readonly reply: Reply
  constructor(status: number, code: string, message = code, headers: Record<string, string> = {}, inner?: string) {
    super(message)
    this.reply = { status, headers, body: { error: { code, message, innerError: { ...(inner && { code: inner }), 'request-id': randomUUID(), date: new Date().toISOString() } } } }
  }
}
const notFound = () => new Failure(404, 'itemNotFound', 'The resource could not be found.')
const badRequest = (message: string) => new Failure(400, 'invalidRequest', message)

export function quickXor(data: Buffer): string { const h = createHasher('quickxor'); h.update(data); return Buffer.from(h.digest(), 'hex').toString('base64') }

export class GraphMock {
  readonly token = 'graph-token-1'
  readonly log: Logged[] = []
  readonly drives = new Map<string, MockDrive>()
  readonly me: MockDrive
  readonly user = { id: randomUUID(), displayName: 'Megan Bowen', mail: 'megan@contoso.com', userPrincipalName: 'megan@contoso.com' }
  groups: MockGroup[] = []
  /** Without GroupMember.Read.All the reference describes groups that only have an id. `refused` is for policies. */
  groupAccess: 'full' | 'limited' | 'refused' = 'full'
  rootSite: MockSite | undefined
  sites: MockSite[] = []
  uploads = new Map<string, Upload>()
  pageSize = 200
  acceptedToken = this.token
  /** Polls that report `inProgress` before a copy is done. */
  copyPolls = 1
  /** OneDrive (personal) redirects the monitor to the result. */
  monitorRedirects = false
  ignoreRanges = false
  /** Changes stored content like SharePoint does with Office documents. */
  tamper: ((data: Buffer) => Buffer) | undefined
  /** Omits parentReference.path in search results, like OneDrive for Business. */
  searchWithoutPath = false
  ignorePassword = false
  supportsPermanentDelete = true
  /** Closes the connection of downloads after this many bytes. */
  cutDownload: number | undefined
  /** Return a reply to replace the regular one, 'drop' to close the connection or 'hang' to leave it open without a reply. `after` runs once the request took effect. */
  intercept: ((r: Logged) => Reply | 'drop' | 'hang' | undefined) | undefined
  after: ((r: Logged) => 'drop' | undefined) | undefined
  #copies = new Map<string, Copy>()
  #ids = 0
  #graph: http.Server | undefined
  #files: http.Server | undefined
  graphOrigin = ''
  filesOrigin = ''

  constructor(driveType: MockDrive['driveType'] = 'business') { this.me = this.addDrive('OneDrive', driveType) }

  async start(): Promise<this> {
    this.#graph = await listen((req, res) => this.#serve('graph', req, res))
    this.#files = await listen((req, res) => this.#serve('files', req, res))
    this.graphOrigin = `http://127.0.0.1:${(this.#graph.address() as AddressInfo).port}`
    this.filesOrigin = `http://127.0.0.1:${(this.#files.address() as AddressInfo).port}`
    return this
  }
  async stop(): Promise<void> {
    for (const server of [this.#graph, this.#files]) if (server) await new Promise<void>(r => { server.close(() => r()); server.closeAllConnections() })
  }
  get port(): number { return Number(new URL(this.graphOrigin).port) }

  // ---- fixtures
  addDrive(name: string, driveType: MockDrive['driveType'] = 'documentLibrary'): MockDrive {
    const id = (driveType === 'personal' ? 'cid' : 'b!') + randomUUID().replaceAll('-', '')
    const drive = { id, name, driveType, webUrl: `https://contoso.sharepoint.com/${encodeURIComponent(name)}`, items: new Map(), recycled: [], purged: [], quota: { total: 1_000_000_000, used: 0 } } as unknown as MockDrive
    drive.root = this.#item(drive, undefined, 'root', 'folder')
    this.drives.set(id, drive)
    return drive
  }
  add(parent: MockItem, name: string, data?: string | Buffer, type: MockItem['type'] = data === undefined ? 'folder' : 'file'): MockItem {
    const item = this.#item(parent.drive, parent, name, type)
    if (data !== undefined) item.data = Buffer.from(data as string)
    return item
  }
  shortcut(parent: MockItem, name: string, remote: MockItem): MockItem {
    const item = this.#item(parent.drive, parent, name, 'remote')
    item.remote = remote
    return item
  }
  find(drive: MockDrive, path: string): MockItem | undefined {
    let item: MockItem | undefined = drive.root
    for (const s of path.split('/').filter(Boolean)) item = item && this.#child(item, s)
    return item
  }
  site(name: string, webUrl: string, collection: string = randomUUID()): MockSite {
    return { id: `contoso.sharepoint.com,${collection},${randomUUID()}`, name, displayName: `${name} title`, webUrl, drives: [], sites: [] }
  }
  requests(pattern: RegExp): Logged[] { return this.log.filter(r => pattern.test(`${r.method} ${r.path}`)) }

  #item(drive: MockDrive, parent: MockItem | undefined, name: string, type: MockItem['type']): MockItem {
    const now = new Date().toISOString()
    const item: MockItem = { id: `01ITEM${++this.#ids}`, name, drive, ...(parent && { parent }), type, data: Buffer.alloc(0), created: now, modified: now, etag: 1, versions: [], permissions: [] }
    drive.items.set(item.id, item)
    return item
  }
  #children(item: MockItem): MockItem[] { return [...item.drive.items.values()].filter(i => i.parent === item) }
  /** Names are compared without case. */
  #child(item: MockItem, name: string): MockItem | undefined { return this.#children(item).find(i => i.name.toLowerCase() === name.toLowerCase()) }
  #detach(item: MockItem): void { for (const c of this.#children(item)) this.#detach(c); item.drive.items.delete(item.id) }

  // ---- representation
  #path(item: MockItem): string { return item.parent ? `${this.#path(item.parent)}/${encodeURIComponent(item.name)}` : `/drives/${item.drive.id}/root:` }
  #reference(item: MockItem): object | undefined {
    return { driveId: item.drive.id, driveType: item.drive.driveType, ...(item.parent && { id: item.parent.id, path: this.#path(item.parent) }) }
  }
  #json(item: MockItem, select?: Set<string>): Record<string, unknown> {
    const facets = (i: MockItem): Record<string, unknown> => ({
      size: i.data.length, createdDateTime: i.created, lastModifiedDateTime: i.modified,
      createdBy: { user: { id: this.user.id, displayName: this.user.displayName } }, webUrl: `https://contoso.sharepoint.com/${encodeURIComponent(i.name)}`,
      fileSystemInfo: { createdDateTime: i.fileCreated ?? i.created, lastModifiedDateTime: i.fileModified ?? i.modified },
      ...(i.type === 'folder' && { folder: { childCount: this.#children(i).length } }),
      ...(i.type === 'package' && { package: { type: 'oneNote' } }),
      ...(i.type === 'file' && { file: { mimeType: i.mimeType ?? 'application/octet-stream', hashes: { quickXorHash: quickXor(i.data) } } }),
    })
    const all: Record<string, unknown> = {
      id: item.id, name: item.name, eTag: `"{${item.id}},${item.etag}"`, parentReference: this.#reference(item), ...(!item.parent && { root: {} }),
      ...(item.remote
        ? { size: 0, webUrl: 'https://contoso.sharepoint.com/shortcut', remoteItem: { id: item.remote.id, name: item.remote.name, parentReference: this.#reference(item.remote), ...facets(item.remote) } }
        : facets(item)),
      // Not part of the default properties.
      ...(select?.has('publication') && item.type === 'file' && { publication: { level: item.checkedOut ? 'checkout' : 'published', versionId: '1.0' } }),
      ...(item.type === 'file' && { '@microsoft.graph.downloadUrl': `${this.filesOrigin}/download/${item.id}` }),
    }
    return select ? Object.fromEntries(Object.entries(all).filter(([k]) => select.has(k))) : all
  }
  #select(query: URLSearchParams): Set<string> | undefined {
    const text = query.get('$select')
    if (text === null) return undefined
    const names = text.split(',')
    for (const n of names) if (!PROPERTIES.has(n)) throw new Failure(400, 'BadRequest', `Parsing OData Select and Expand failed: Could not find a property named '${n}'`)
    return new Set(names)
  }
  #drive(d: MockDrive): object {
    return { id: d.id, name: d.name, driveType: d.driveType, webUrl: d.webUrl, createdDateTime: '2024-01-02T03:04:05Z', lastModifiedDateTime: '2024-01-02T03:04:05Z', quota: { ...d.quota, remaining: d.quota.total - d.quota.used, deleted: 0, state: 'normal' } }
  }
  #siteJson({ drives: _d, sites: _s, hidden: _h, ...site }: MockSite): object { return { isPersonalSite: false, createdDateTime: '2023-05-06T07:08:09Z', ...site } }
  #allSites(): MockSite[] {
    const walk = (sites: MockSite[]): MockSite[] => sites.flatMap(s => [s, ...walk(s.sites)])
    return walk([...(this.rootSite ? [this.rootSite] : []), ...this.sites])
  }

  // ---- transport
  async #serve(origin: Logged['origin'], req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const raw = await readAll(req).catch(() => undefined)
    if (!raw) return
    const url = req.url ?? '/'
    const entry: Logged = { origin, method: req.method ?? 'GET', path: url, headers: req.headers, body: origin === 'graph' && /json/.test(req.headers['content-type'] ?? '') ? raw.toString() : `<${raw.length} bytes>` }
    this.log.push(entry)
    let reply: Reply
    try {
      const replaced = this.intercept?.(entry)
      if (replaced === 'hang') return
      if (replaced === 'drop') return void req.socket.destroy()
      reply = replaced ?? (origin === 'graph' ? this.#authorized(entry, raw) : this.#file(entry, raw))
    } catch (e) {
      if (!(e instanceof Failure)) { console.error('Mock failure', e); reply = { status: 500, body: { error: { code: 'generalException', message: String(e) } } } }
      else reply = e.reply
    }
    if (this.after?.(entry) === 'drop') return void req.socket.destroy()
    const body = reply.body === undefined ? undefined : Buffer.isBuffer(reply.body) ? reply.body : Buffer.from(JSON.stringify(reply.body))
    if (this.cutDownload !== undefined && /^\/download\//.test(url)) { res.writeHead(reply.status, { 'content-length': String(body!.length) }); return void res.write(body!.subarray(0, this.cutDownload), () => res.destroy()) }
    res.writeHead(reply.status, { ...(body && !Buffer.isBuffer(reply.body) && { 'content-type': 'application/json' }), 'content-length': String(body?.length ?? 0), ...reply.headers })
    res.end(body)
  }

  #authorized(r: Logged, raw: Buffer): Reply {
    if (r.headers.authorization !== `Bearer ${this.acceptedToken}`) throw new Failure(401, 'InvalidAuthenticationToken', 'Access token has expired or is not yet valid.')
    if (r.headers['transfer-encoding']) throw new Failure(411, 'lengthRequired', 'A Content-Length header is required on the request.')
    const prefix = '/v1.0'
    if (!r.path.startsWith(prefix + '/')) throw new Failure(400, 'BadRequest', 'Invalid version')
    const path = r.path.slice(prefix.length)
    if (path === '/$batch') return this.#batch(r, raw)
    return this.#route(r.method, path, r.headers, raw)
  }

  #batch(r: Logged, raw: Buffer): Reply {
    if (r.method !== 'POST' || !/^application\/json/.test(r.headers['content-type'] ?? '')) throw badRequest('Batch requests are JSON')
    const { requests } = JSON.parse(raw.toString()) as { requests: { id: string; method: string; url: string; headers?: Record<string, string>; body?: unknown }[] }
    if (!requests?.length || requests.length > 20) throw badRequest('A batch has 1 to 20 requests')
    if (new Set(requests.map(q => q.id.toLowerCase())).size !== requests.length) throw badRequest('Request ids have to be unique')
    const responses = requests.map(q => {
      if (typeof q.id !== 'string' || !q.url.startsWith('/')) throw badRequest('Invalid request in batch')
      if (q.body !== undefined && !Object.keys(q.headers ?? {}).some(k => k.toLowerCase() === 'content-type')) throw badRequest('Content-Type is required with a body')
      const entry: Logged = { origin: 'graph', method: q.method, path: `/v1.0${q.url}`, headers: {}, body: JSON.stringify(q.body ?? ''), batched: true }
      this.log.push(entry)
      let reply: Reply
      try {
        const replaced = this.intercept?.(entry)
        reply = typeof replaced === 'object' ? replaced : this.#route(q.method, q.url, Object.fromEntries(Object.entries(q.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])), Buffer.from(q.body === undefined ? '' : JSON.stringify(q.body)))
      } catch (e) { if (!(e instanceof Failure)) throw e; reply = e.reply }
      return { id: q.id, status: reply.status, headers: reply.headers ?? {}, ...(reply.body !== undefined && { body: reply.body }) }
    })
    // The order of the responses is not guaranteed.
    return { status: 200, body: { responses: responses.reverse() } }
  }

  /** Collections are paged with an opaque link. */
  #page<T>(path: string, query: URLSearchParams, all: T[], render: (entry: T) => unknown): Reply {
    const skip = Number(query.get('$skiptoken') ?? 0)
    const size = Math.min(this.pageSize, Number(query.get('$top') ?? this.pageSize))
    const next = new URLSearchParams(query)
    next.set('$skiptoken', String(skip + size))
    return { status: 200, body: { value: all.slice(skip, skip + size).map(render), ...(skip + size < all.length && { '@odata.nextLink': `${this.graphOrigin}/v1.0${path}?${next}` }) } }
  }

  // ---- resources
  #route(method: string, target: string, headers: http.IncomingHttpHeaders, raw: Buffer): Reply {
    const [path = '', search = ''] = target.split(/\?(.*)/s)
    const query = new URLSearchParams(search)
    const json = (): Record<string, any> => {
      if (!/^application\/json/.test(headers['content-type'] ?? '')) throw new Failure(400, 'BadRequest', 'Content-Type has to be application/json')
      return JSON.parse(raw.toString() || '{}')
    }
    const get = () => { if (method !== 'GET') throw new Failure(405, 'Request_BadRequest', 'Specified HTTP method is not allowed for the request target.') }
    let m: RegExpExecArray | null
    if (path === '/me') { get(); return { status: 200, body: this.user } }
    if (path === '/me/drive') { get(); return { status: 200, body: this.#drive(this.me) } }
    if (path === '/me/memberOf/microsoft.graph.group') {
      get()
      if (this.groupAccess === 'refused') throw new Failure(403, 'Authorization_RequestDenied', 'Insufficient privileges to complete the operation.')
      if (headers.consistencylevel !== 'eventual' || query.get('$count') !== 'true') throw new Failure(400, 'Request_UnsupportedQuery', 'Unsupported Query.')
      return this.#page(path, query, this.groups, ({ drives: _, ...g }) => this.groupAccess === 'full' ? g : { id: g.id, displayName: null, groupTypes: null })
    }
    if (path === '/sites') {
      get()
      // Without a search the collection is only available to applications.
      if (!query.get('search')) throw new Failure(403, 'accessDenied', 'Access denied')
      return this.#page(path, query, this.#allSites().filter(s => !s.hidden), s => this.#siteJson(s))
    }
    if ((m = /^\/sites\/([^/:]+)(?::(\/[^:]*))?(\/sites|\/drives)?$/.exec(path))) { get(); return this.#siteRoute(path, query, decodeURIComponent(m[1]!), m[2], m[3]) }
    if ((m = /^\/groups\/([^/]+)\/drives$/.exec(path))) {
      get()
      const group = this.groups.find(g => g.id === decodeURIComponent(m![1]!))
      if (!group) throw new Failure(404, 'Request_ResourceNotFound', 'Resource does not exist')
      if (!group.groupTypes.includes('Unified')) throw new Failure(404, 'ResourceNotFound', 'Resource is not found.')
      return this.#page(path, query, group.drives, d => this.#drive(d))
    }
    if ((m = /^\/drives\/([^/]+)(.*)$/s.exec(path))) return this.#driveRoute(method, path, decodeURIComponent(m[1]!), m[2]!, query, headers, raw, json)
    throw new Failure(400, 'BadRequest', `Resource not found for the segment '${path}'.`)
  }

  #siteRoute(path: string, query: URLSearchParams, id: string, relative: string | undefined, collection: string | undefined): Reply {
    const all = this.#allSites()
    const site = id === 'root' || (id === 'contoso.sharepoint.com' && !relative) ? this.rootSite
      : relative ? all.find(s => new URL(s.webUrl).pathname === decodeURIComponent(relative)) : all.find(s => s.id === id)
    if (!site) throw new Failure(404, 'itemNotFound', 'Requested site could not be found')
    if (collection === '/sites') return this.#page(path, query, site.sites, s => this.#siteJson(s))
    if (collection === '/drives') return this.#page(path, query, site.drives, d => this.#drive(d))
    return { status: 200, body: this.#siteJson(site) }
  }

  #driveRoute(method: string, path: string, driveId: string, rest: string, query: URLSearchParams, headers: http.IncomingHttpHeaders, raw: Buffer, json: () => Record<string, any>): Reply {
    const drive = this.drives.get(driveId)
    if (!drive) throw new Failure(404, 'itemNotFound', 'The drive could not be found')
    if (rest === '') { if (method !== 'GET') throw new Failure(405, 'notAllowed'); return { status: 200, body: this.#drive(drive) } }
    // `/items/{id}` or `/root`, optionally `:/{relative path}:`, then the relationship or action.
    const m = /^\/(?:items\/([^/:]+)|(root))(?::\/((?:[^:])+):?)?(\/.*)?$/s.exec(rest)
    if (!m) throw badRequest(`Cannot parse ${rest}`)
    const start = m[2] || m[1] === 'root' ? drive.root : drive.items.get(decodeURIComponent(m[1]!))
    if (!start) throw notFound()
    const names = m[3]?.split('/').map(decodeURIComponent) ?? []
    let parent: MockItem | undefined = start
    for (const n of names.slice(0, -1)) {
      // Paths do not lead through shortcuts to other drives.
      if (parent?.remote) throw notFound()
      parent = parent && this.#child(parent, n)
    }
    if (names.length && parent?.remote) throw notFound()
    const name = names.at(-1)
    const item = name === undefined ? start : parent && this.#child(parent, name)
    const action = m[4] ?? ''
    const existing = (): MockItem => { if (!item) throw notFound(); return item }
    const newName = (n: unknown): string => {
      if (typeof n !== 'string' || !n || RESERVED.test(n)) throw new Failure(400, 'invalidRequest', 'The provided name cannot contain the following characters', {}, 'invalidName')
      return n
    }
    const only = (expected: string) => { if (method !== expected) throw new Failure(405, 'notAllowed', `${method} is not allowed`) }
    const noBody = () => { if (raw.length) throw badRequest('No request body expected') }
    const locked = (i: MockItem) => { if (i.checkedOut && this.lockedByOther) throw new Failure(423, 'resourceLocked', 'The file is locked') }

    if (action === '') {
      if (method === 'GET') return { status: 200, body: this.#json(existing(), this.#select(query)) }
      if (method === 'DELETE') {
        const i = existing()
        if (!i.parent) throw new Failure(400, 'invalidRequest', 'The root folder cannot be deleted')
        locked(i)
        this.#detach(i)
        drive.recycled.push(i)
        return { status: 204 }
      }
      if (method === 'PATCH') return this.#update(existing(), json(), newName)
      throw new Failure(405, 'notAllowed')
    }
    if (action === '/children') {
      const folder = existing()
      if (folder.remote) throw badRequest('Use the drive of the remote item')
      if (folder.type === 'file') throw badRequest('The item is not a folder')
      if (method === 'GET') { const select = this.#select(query); return this.#page(path, query, this.#children(folder), i => this.#json(i, select)) }
      only('POST')
      const body = json()
      if (!body.folder || typeof body.folder !== 'object') throw badRequest('Only folders can be created')
      const childName = newName(body.name)
      if (this.#child(folder, childName)) {
        if (body['@microsoft.graph.conflictBehavior'] === 'fail') throw new Failure(409, 'nameAlreadyExists', 'Name already exists')
        throw badRequest('Unexpected conflict behavior')
      }
      return { status: 201, body: this.#json(this.#item(drive, folder, childName, 'folder')) }
    }
    if (action === '/content') {
      if (method === 'GET') {
        const i = existing()
        if (i.type !== 'file') throw badRequest('Only files can be downloaded')
        if (headers.range) throw badRequest('The Range header belongs to the download URL')
        return { status: 302, headers: { location: `${this.filesOrigin}/download/${i.id}?tempauth=secret-download` } }
      }
      only('PUT')
      if (!headers['content-type']) throw badRequest('Content-Type is required')
      if (raw.length > 250 * 1024 * 1024) throw new Failure(413, 'fragmentTooLarge')
      if (item?.type === 'folder') throw new Failure(409, 'nameAlreadyExists', 'A folder has this name')
      if (item) locked(item)
      const created = !item
      const stored = this.#store(item, parent!, item ? item.name : newName(name), raw)
      return { status: created ? 201 : 200, body: this.#json(stored) }
    }
    if (action === '/createUploadSession') {
      only('POST')
      const { item: body = {}, ...others } = raw.length ? json() : { item: {} }
      for (const k of Object.keys(others)) if (k !== 'deferCommit') throw badRequest(`Unknown property ${k}`)
      for (const k of Object.keys(body)) if (!['@microsoft.graph.conflictBehavior', 'description', 'fileSize', 'fileSystemInfo', 'name'].includes(k)) throw badRequest(`Unknown property ${k}`)
      if (body.fileSize !== undefined && drive.driveType !== 'personal') throw badRequest('fileSize is only available for OneDrive (personal)')
      if (body.fileSize > drive.quota.total - drive.quota.used) throw new Failure(507, 'quotaLimitReached', 'Insufficient Space Available')
      if (item) locked(item)
      const id = randomUUID()
      this.uploads.set(id, {
        id, ...(item ? { existing: item } : { parent: parent!, name: newName(name) }), behavior: body['@microsoft.graph.conflictBehavior'] ?? 'fail', ...(body.fileSystemInfo && { info: body.fileSystemInfo }), chunks: [], received: 0,
      })
      return { status: 200, body: { uploadUrl: `${this.filesOrigin}/up/${id}?tempauth=secret-upload`, expirationDateTime: new Date(Date.now() + 1e8).toISOString(), nextExpectedRanges: ['0-'] } }
    }
    if (action === '/copy') {
      only('POST')
      const i = existing()
      const body = json()
      const behavior = query.get('@microsoft.graph.conflictBehavior')
      if (behavior !== null && drive.driveType === 'personal') throw new Failure(400, 'notSupported', 'conflictBehavior is not supported for OneDrive Consumer')
      if (!i.parent) throw badRequest('Cannot copy the root folder.')
      const target = this.drives.get(body.parentReference?.driveId)?.items.get(body.parentReference?.id)
      if (!target) throw notFound()
      const id = randomUUID()
      const copyName = body.name === undefined ? i.name : newName(body.name)
      const clash = this.#child(target, copyName)
      const copy: Copy = { polls: this.copyPolls }
      if (clash && !(behavior === 'replace' && clash.type === 'file' && i.type === 'file')) copy.error = { code: 'nameAlreadyExists', message: 'Name already exists' }
      else { if (clash) this.#detach(clash); copy.result = this.#clone(i, target, copyName).id }
      this.#copies.set(id, copy)
      return { status: 202, headers: { location: `${this.filesOrigin}/monitor/${id}` } }
    }
    if (action === '/permanentDelete') {
      only('POST'); noBody()
      // Contrary to the reference: https://learn.microsoft.com/en-us/answers/questions/1661933/onedrive-permanently-delete-item
      if (drive.driveType === 'personal') throw badRequest('The API is not supported for personal accounts')
      if (!this.supportsPermanentDelete) throw new Failure(501, 'notSupported', 'Operation not supported')
      const i = existing()
      if (!i.parent) throw badRequest('The root folder cannot be deleted')
      if (i.remote) throw badRequest('Unexpected permanent deletion of a shortcut')
      this.#detach(i)
      drive.purged.push(i.name)
      return { status: 204 }
    }
    if (action === '/checkout' || action === '/checkin') {
      only('POST')
      if (drive.driveType === 'personal') throw new Failure(400, 'notSupported')
      const i = existing()
      if (action === '/checkout') { noBody(); if (i.checkedOut) throw new Failure(423, 'resourceLocked', 'The file is checked out'); i.checkedOut = true }
      else { if (typeof json().comment !== 'string') throw badRequest('comment'); if (!i.checkedOut) throw badRequest('The file is not checked out'); i.checkedOut = false }
      return { status: 204 }
    }
    if (action === '/createLink') return this.#createLink(existing(), method, json())
    let a: RegExpExecArray | null
    if ((a = /^\/permissions\/([^/]+)$/.exec(action))) {
      only('DELETE')
      const i = existing(), n = i.permissions.findIndex(p => p.id === a![1])
      if (n < 0) throw notFound()
      i.permissions.splice(n, 1)
      return { status: 204 }
    }
    if ((a = /^\/versions(?:\/([^/]+)(\/content|\/restoreVersion)?)?$/.exec(action))) return this.#versions(existing(), method, a[1], a[2], headers)
    if ((a = /^\/search\(q='((?:[^']|'')*)'\)$/.exec(action))) {
      only('GET')
      const q = decodeURIComponent(a[1]!).replaceAll("''", "'").toLowerCase()
      const top = existing()
      const below = (i: MockItem): boolean => i.parent !== undefined && (i.parent === top || below(i.parent))
      const select = this.#select(query)
      return this.#page(path, query, [...drive.items.values()].filter(i => below(i) && i.name.toLowerCase().includes(q)), i => {
        const body = this.#json(i, select) as { parentReference: { path?: string } }
        if (this.searchWithoutPath) body.parentReference = { ...body.parentReference, path: undefined }
        return body
      })
    }
    throw badRequest(`Unknown action ${action}`)
  }
  /** Checked out files are locked for this user. */
  lockedByOther = false

  #update(item: MockItem, body: Record<string, any>, newName: (n: unknown) => string): Reply {
    for (const k of Object.keys(body)) if (!['name', 'parentReference', 'fileSystemInfo', 'description'].includes(k)) throw badRequest(`Property ${k} is read-only`)
    if (!item.parent) throw badRequest('The root folder cannot be changed')
    let parent = item.parent
    if (body.parentReference) {
      const { id, driveId } = body.parentReference
      if (id === 'root') throw badRequest('The actual id of the root folder is required')
      if (driveId !== undefined && driveId !== item.drive.id) throw badRequest('Items cannot be moved between drives')
      const p = item.drive.items.get(id)
      if (!p || p.type !== 'folder') throw notFound()
      for (let q: MockItem | undefined = p; q; q = q.parent) if (q === item) throw badRequest('A folder cannot be moved into itself')
      parent = p
    }
    const name = body.name === undefined ? item.name : newName(body.name)
    const clash = this.#child(parent, name)
    if (clash && clash !== item) throw new Failure(409, 'nameAlreadyExists', 'An item with the same name already exists')
    item.parent = parent
    item.name = name
    if (body.fileSystemInfo?.lastModifiedDateTime) item.fileModified = timestamp(body.fileSystemInfo.lastModifiedDateTime)
    if (body.fileSystemInfo?.createdDateTime) item.fileCreated = timestamp(body.fileSystemInfo.createdDateTime)
    item.etag++
    return { status: 200, body: this.#json(item) }
  }

  #store(existing: MockItem | undefined, parent: MockItem, name: string, data: Buffer, info?: Upload['info']): MockItem {
    const item = existing ?? this.#item(parent.drive, parent, name, 'file')
    if (existing) item.versions.unshift({ id: `${item.versions.length + 1}.0`, data: item.data, modified: item.modified })
    item.data = this.tamper ? this.tamper(data) : data
    item.modified = new Date().toISOString()
    // The date resets to the current time when the content changes and no other date is given.
    item.fileModified = info?.lastModifiedDateTime ? timestamp(info.lastModifiedDateTime) : item.modified
    if (info?.createdDateTime) item.fileCreated = timestamp(info.createdDateTime)
    item.etag++
    return item
  }

  #clone(item: MockItem, parent: MockItem, name: string): MockItem {
    const copy = this.#item(parent.drive, parent, name, item.type)
    copy.data = item.data
    if (item.remote) copy.remote = item.remote
    for (const c of this.#children(item)) if (c !== copy) this.#clone(c, copy, c.name)
    return copy
  }

  #createLink(item: MockItem, method: string, body: Record<string, any>): Reply {
    if (method !== 'POST') throw new Failure(405, 'notAllowed')
    const personal = item.drive.driveType === 'personal'
    if (!['view', 'edit', ...(personal ? ['embed'] : [])].includes(body.type)) throw badRequest('type')
    if (![undefined, 'anonymous', ...(personal ? [] : ['organization', 'users'])].includes(body.scope)) throw badRequest('scope')
    if (body.password !== undefined && !personal && !this.ignorePassword) throw new Failure(400, 'notSupported', 'Passwords are only available for OneDrive Personal')
    if (body.expirationDateTime !== undefined && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(body.expirationDateTime)) throw badRequest('expirationDateTime')
    const render = (p: MockItem['permissions'][number]) => ({
      id: p.id, roles: [p.type === 'edit' ? 'write' : 'read'], hasPassword: p.password !== undefined, ...(p.expires && { expirationDateTime: p.expires }), link: { type: p.type, scope: p.scope, webUrl: `https://1drv.ms/${p.id}` },
    })
    const password = this.ignorePassword ? undefined : body.password as string | undefined
    const old = item.permissions.find(p => p.type === body.type && p.scope === (body.scope ?? 'anonymous') && p.password === password && p.expires === body.expirationDateTime)
    if (old) return { status: 200, body: render(old) }
    const created = { id: randomUUID(), type: body.type as string, scope: (body.scope ?? 'anonymous') as string, ...(password !== undefined && { password }), ...(body.expirationDateTime && { expires: body.expirationDateTime as string }) }
    item.permissions.push(created)
    return { status: 201, body: render(created) }
  }

  #versions(item: MockItem, method: string, id: string | undefined, action: string | undefined, headers: http.IncomingHttpHeaders): Reply {
    if (item.type !== 'file') throw badRequest('Only files have versions')
    const current = { id: `${item.versions.length + 1}.0`, data: item.data, modified: item.modified }
    const all = [current, ...item.versions]
    const render = (v: typeof current) => ({ id: v.id, size: v.data.length, lastModifiedDateTime: v.modified, lastModifiedBy: { user: { displayName: this.user.displayName } } })
    if (id === undefined) return { status: 200, body: { value: all.map(render) } }
    const version = all.find(v => v.id === decodeURIComponent(id))
    if (!version) throw notFound()
    if (!action) return { status: 200, body: render(version) }
    if (version === current) throw badRequest('Not supported for the current version')
    if (action === '/content') return { status: 302, headers: { location: `${this.filesOrigin}/download/${item.id}/${id}?tempauth=secret-download` } }
    if (method !== 'POST') throw new Failure(405, 'notAllowed')
    if (!/^application\/json/.test(headers['content-type'] ?? '')) throw badRequest('Content-Type')
    this.#store(item, item.parent!, item.name, version.data)
    return { status: 204 }
  }

  // ---- downloads, uploads and monitors
  #file(r: Logged, raw: Buffer): Reply {
    if (r.headers.authorization) throw new Failure(401, 'unauthenticated', 'Pre-authenticated URLs do not accept a bearer token')
    const url = new URL(r.path, this.filesOrigin)
    const [, kind, id = '', version] = url.pathname.split('/')
    if (kind === 'monitor') {
      const copy = this.#copies.get(id)
      if (!copy || r.method !== 'GET') throw notFound()
      if (copy.polls-- > 0) return { status: 202, body: { operation: 'ItemCopy', percentageComplete: 27.8, status: 'inProgress' } }
      if (copy.error) return { status: 200, body: { status: 'failed', error: copy.error } }
      if (this.monitorRedirects) return { status: 303, headers: { location: `${this.graphOrigin}/v1.0/drives/x/items/${copy.result}` } }
      return { status: 202, body: { percentageComplete: 100, resourceId: copy.result, status: 'completed' } }
    }
    if (kind === 'download') {
      if (r.method !== 'GET' || url.searchParams.get('tempauth') !== 'secret-download') throw new Failure(401, 'unauthenticated')
      const item = [...this.drives.values()].map(d => d.items.get(id)).find(Boolean)
      const data = version === undefined ? item?.data : item?.versions.find(v => v.id === version)?.data
      if (!data) throw notFound()
      const range = /^bytes=(\d+)-(\d*)$/.exec(r.headers.range ?? '')
      if (r.headers.range && !range) throw badRequest('Range')
      if (!range || this.ignoreRanges) return { status: 200, body: data }
      const from = Number(range[1]), to = Math.min(range[2] ? Number(range[2]) : Infinity, data.length - 1)
      if (from >= data.length) throw new Failure(416, 'invalidRange')
      return { status: 206, body: data.subarray(from, to + 1), headers: { 'content-range': `bytes ${from}-${to}/${data.length}` } }
    }
    if (kind !== 'up' || url.searchParams.get('tempauth') !== 'secret-upload') throw notFound()
    const upload = this.uploads.get(id)
    if (!upload) throw new Failure(404, 'itemNotFound', 'The upload session was not found')
    const status = () => ({ expirationDateTime: new Date(Date.now() + 1e8).toISOString(), nextExpectedRanges: [`${upload.received}-`] })
    if (r.method === 'GET') return { status: 200, body: status() }
    if (r.method === 'DELETE') { this.uploads.delete(id); return { status: 204 } }
    if (r.method !== 'PUT') throw new Failure(405, 'notAllowed')
    if (r.headers['transfer-encoding'] || r.headers['content-length'] === undefined) throw new Failure(411, 'lengthRequired')
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers['content-range'] ?? '')
    if (!range) throw badRequest('Content-Range')
    const [from, to, total] = range.slice(1).map(Number) as [number, number, number]
    if (to - from + 1 !== raw.length) throw badRequest('Content-Length and Content-Range differ')
    if (raw.length >= MAX_RANGE) throw new Failure(413, 'fragmentTooLarge')
    if (upload.total !== undefined && upload.total !== total) throw badRequest('Declared a different file size')
    if (from < upload.received) throw new Failure(416, 'invalidRange', 'Uploaded fragment overlaps with existing data.')
    if (from > upload.received) throw new Failure(416, 'fragmentOutOfOrder')
    // Other sizes may fail after the last range was sent. Refusing them at once makes the mistake visible.
    if (to + 1 !== total && raw.length % UNIT) throw badRequest('Fragments have to be a multiple of 320 KiB')
    upload.total = total
    upload.chunks.push(raw)
    upload.received += raw.length
    if (upload.received < total) return { status: 202, body: status() }
    const clash = upload.existing ?? this.#child(upload.parent!, upload.name!)
    if (clash && upload.behavior === 'fail') throw new Failure(409, 'nameAlreadyExists', 'Another file exists with the same name as the uploaded session.')
    if (clash && upload.behavior !== 'replace') throw badRequest('Unexpected conflict behavior')
    this.uploads.delete(id)
    const item = this.#store(clash, upload.parent ?? clash!.parent!, upload.name ?? clash!.name, Buffer.concat(upload.chunks), upload.info)
    return { status: clash ? 200 : 201, body: this.#json(item) }
  }
}

function timestamp(text: unknown): string {
  if (typeof text !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(text)) throw badRequest('Invalid date')
  return text
}

function listen(handler: http.RequestListener): Promise<http.Server> {
  return new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)) })
}
