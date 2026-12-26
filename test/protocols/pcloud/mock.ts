import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { Connector } from '../../../src/core/contracts/index.ts'
import { toBackendError } from '../../../src/core/errors.ts'

/*
 * Stateful pCloud built from https://docs.pcloud.com. It answers for both regions and for the download servers, told
 * apart by the Host header. Parameters that the documentation does not list for a method are recorded in `violations`.
 * The upload sessions follow pCloud's Swift and PHP SDKs and its C client. Ids and hashes need more than 53 bits, which the documentation
 * demands clients to support.
 */

const FILE = ['fileid', 'path'], FOLDER = ['folderid', 'path'], TARGET = ['topath', 'tofolderid', 'toname'], DATES = ['mtime', 'ctime']
const LINK = ['expire', 'maxdownloads', 'maxtraffic', 'shortlink', 'linkpassword']
const PARAMETERS: Record<string, string[]> = {
  getdigest: [], logout: [],
  // OAuth 2.0 clients also send the last two (RFC 6749 section 4.1.3), which pCloud does not mention.
  oauth2_token: ['client_id', 'client_secret', 'code', 'grant_type', 'redirect_uri'],
  userinfo: ['getauth', 'logout', 'username', 'password', 'passworddigest', 'digest', 'device', 'deviceid', 'authexpire', 'authinactiveexpire', 'code'],
  tfa_login: ['getauth', 'token', 'code', 'trustdevice', 'device', 'deviceid', 'authexpire', 'authinactiveexpire'],
  listfolder: [...FOLDER, 'recursive', 'showdeleted', 'nofiles', 'noshares'],
  createfolder: [...FOLDER, 'name'], createfolderifnotexists: [...FOLDER, 'name'],
  renamefolder: [...FOLDER, ...TARGET], deletefolder: FOLDER, deletefolderrecursive: FOLDER,
  copyfolder: [...FOLDER, 'tofolderid', 'topath', 'noover', 'skipexisting', 'copycontentonly'],
  stat: FILE, deletefile: FILE, renamefile: [...FILE, ...TARGET], copyfile: [...FILE, 'revisionid', ...TARGET, 'noover', ...DATES],
  checksumfile: [...FILE, 'revisionid'], getfilelink: [...FILE, 'revisionid', 'forcedownload', 'contenttype', 'maxspeed', 'skipfilename'],
  uploadfile: [...FOLDER, 'filename', 'nopartial', 'progresshash', 'renameifexists', ...DATES],
  listrevisions: FILE, revertrevision: [...FILE, 'revisionid'],
  trash_list: ['folderid', 'nofiles', 'recursive'], trash_restore: ['fileid', 'folderid', 'restoreto', 'metadata'], trash_clear: ['fileid', 'folderid'],
  getfilepublink: [...FILE, ...LINK], getfolderpublink: [...FOLDER, ...LINK], createuploadlink: [...FOLDER, 'comment', 'expire', 'maxspace', 'maxfiles'],
  upload_create: ['filesize'], upload_info: ['uploadid'], upload_delete: ['uploadid'], upload_write: ['uploadid', 'uploadoffset'],
  upload_save: ['uploadid', 'folderid', 'name', 'renameifexists', 'ifhash', ...DATES],
}
/** Parameters that may be passed to every method. */
const GLOBAL = ['timeformat', 'auth', 'access_token']
const SESSION_ONLY = /^(trash_|listrevisions$|revertrevision$)/
const MESSAGES: Record<number, string> = {
  1000: 'Log in required.', 1001: 'No full path or name/folderid provided.', 1002: 'No full path or folderid provided.', 1004: 'No fileid or path provided.',
  1016: 'No full topath or toname/tofolderid provided.', 1018: "Invalid 'fileid' provided.", 1035: "Please provide 'comment'.", 2000: 'Log in failed.', 2001: 'Invalid file/folder name.',
  2002: 'A component of parent directory does not exist.', 2003: 'Access denied. You do not have permissions to preform this operation.', 2004: 'File or folder alredy exists.',
  2005: 'Directory does not exist.', 2007: 'Cannot delete the root folder.', 2008: 'User is over quota.', 2009: 'File not found.', 2041: 'Connection broken.', 2043: 'Cannot move a folder to a subfolder of itself.',
  2012: "Invalid 'code' provided.", 2023: 'You are trying to place shared folder into another shared folder.', 2321: 'Wrong location.', 1900: 'Upload not found.', 2067: 'Upload not found.', 2094: "Invalid 'access_token' provided.", 4000: 'Too many login tries from this IP address.', 5000: 'Internal error. Try again later.', 5002: 'Internal error, no servers available. Try again later.',
}

class ApiFailure extends Error { readonly result: number; constructor(result: number) { super(MESSAGES[result]); this.result = result } }
const fail = (result: number): never => { throw new ApiFailure(result) }
const sha = (algorithm: string, data: Buffer | string) => createHash(algorithm).update(data).digest('hex')
const now = () => Math.floor(Date.now() / 1000)
/** 64 bit number, written to JSON without quotes. */
const raw = (value: bigint | string) => (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(String(value))
const hashOf = (data: Buffer) => createHash('sha256').update(data).digest().readBigUInt64BE() | (1n << 63n)

interface Revision { id: string; data: Buffer; created: number }
export interface Node {
  id: string; name: string; folder: boolean; parent: Node | undefined; created: number; modified: number
  data: Buffer; revisions: Revision[]; deleted: boolean; children: Node[]
  /** Permissions of a folder that somebody else shares. */
  shared?: { canread: boolean; canmodify: boolean; candelete: boolean }
}
interface Upload { data: Buffer }
type Query = Record<string, string>
interface Recorded { host: string; method: string; http: string; query: Query; form: Query; authorization: string | undefined; length: number }

export class PCloudMock {
  readonly region: 'us' | 'eu'
  readonly email = 'Me@Example.net'
  readonly password = 'päss word'
  oauthToken = 'test-token'
  /** Two-factor authentication: a token to exchange, or the demand to repeat the login with the code. */
  tfa: 'token' | 'repeat' | undefined
  /** Methods that OAuth tokens may not call. */
  oauthRestricted = true
  quota = 10_000_000_000
  /** Results to answer before the method runs, first in, first out. */
  readonly failures: { method: string; result: number }[] = []
  /** Result to answer instead of running the method; undefined runs it. */
  intercept: ((method: string, query: Query) => number | undefined) | undefined
  /** Methods that run, but whose answer gets lost with the connection; first in, first out. */
  readonly lost: string[] = []
  /** Download servers that are down. */
  readonly brokenHosts = new Set<string>()
  ignoreRanges = false
  /** Closes the connection in the middle of a download. */
  breakDownloads = false
  /** Falls silent in the middle of a download. */
  stallDownloads = false
  /** Connections that wait for the rest of a stalled transfer. */
  readonly stalled = new Set<IncomingMessage>()
  readonly requests: Recorded[] = []
  readonly violations: string[] = []
  readonly sessions = new Set<string>()
  readonly links: { target: Node; password?: string; expire?: number; comment?: string }[] = []
  readonly uploads = new Map<string, Upload>()
  readonly root: Node
  readonly #digests = new Set<string>()
  readonly #nodes = new Map<string, Node>()
  readonly #downloads = new Map<string, Buffer>()
  readonly #server = createServer((request, response) => { void this.#handle(request, response) })
  #lastId = 2n ** 60n

  constructor(region: 'us' | 'eu' = 'us') {
    this.region = region
    this.root = this.#create('/', true, undefined)
    this.#nodes.set('0', this.root)
    this.root.id = '0'
  }

  async start(): Promise<this> { this.#server.listen(0, '127.0.0.1'); await once(this.#server, 'listening'); return this }
  async stop(): Promise<void> { this.#server.closeAllConnections(); this.#server.close(); await once(this.#server, 'close') }
  readonly connector: Connector = {
    connect: ({ host, port, tls }) => new Promise((resolve, reject) => {
      if (!tls || port !== 443) this.violations.push(`${host}:${port} without TLS`)
      if (this.brokenHosts.has(host)) return reject(toBackendError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })))
      const socket = connect((this.#server.address() as AddressInfo).port, '127.0.0.1')
      socket.once('connect', () => resolve(socket)).once('error', e => reject(toBackendError(e)))
    }),
    upgrade: async () => { throw new Error('not used') },
  }

  // ---- state

  #create(name: string, folder: boolean, parent: Node | undefined, data = Buffer.alloc(0)): Node {
    const node: Node = { id: String(++this.#lastId), name, folder, parent, created: now(), modified: now(), data, revisions: [], deleted: false, children: [] }
    parent?.children.push(node)
    this.#nodes.set(node.id, node)
    return node
  }
  #child(parent: Node, name: string, folder: boolean): Node | undefined { return parent.children.find(c => c.name === name && c.folder === folder && !c.deleted) }
  /** Adds a file or folder without going through the API. */
  add(path: string, data?: string): Node {
    const { parent, name } = this.#place(path)
    return data === undefined ? this.#create(name, true, parent) : this.#store(parent, name, Buffer.from(data), {})
  }
  find(path: string, folder = false): Node | undefined {
    let node: Node | undefined = this.root
    const names = path.split('/').filter(Boolean)
    names.forEach((name, i) => { node = node && this.#child(node, name, folder || i < names.length - 1) })
    return node
  }
  /** Existing parent folder and valid name of a path. */
  #place(path: string): { parent: Node; name: string } {
    if (!path.startsWith('/') || path.endsWith('/')) fail(2010)
    const i = path.lastIndexOf('/')
    return { parent: this.find(path.slice(0, i), true) ?? fail(2002), name: this.#name(path.slice(i + 1)) }
  }
  #name(name: string): string {
    if (!name || /[/\\\0]/.test(name) || Buffer.byteLength(name) >= 1024) fail(2001)
    return name
  }
  #file(q: Query): Node {
    if (q.fileid === undefined && q.path === undefined) fail(1004)
    const node = q.fileid !== undefined ? this.#nodes.get(q.fileid) : this.find(q.path!)
    return node && !node.folder && !node.deleted ? node : fail(2009)
  }
  #folder(q: Query): Node {
    if (q.folderid === undefined && q.path === undefined) fail(1002)
    const node = q.folderid !== undefined ? this.#nodes.get(q.folderid) : this.find(q.path!, true)
    return node?.folder && !node.deleted ? node : fail(2005)
  }
  #target(q: Query, source: Node): { parent: Node; name: string } {
    if (q.topath !== undefined) return this.#place(q.topath)
    if (q.tofolderid === undefined && q.toname === undefined) fail(1037)
    return { parent: q.tofolderid !== undefined ? this.#folder({ folderid: q.tofolderid }) : source.parent!, name: this.#name(q.toname ?? source.name) }
  }
  #store(parent: Node, name: string, data: Buffer, q: Query): Node {
    if (parent.shared && !parent.shared.canmodify) fail(2003)
    if (this.#used() + data.length > this.quota) fail(2008)
    if (q.ctime !== undefined && q.mtime === undefined) this.violations.push('ctime without mtime')
    const old = this.#child(parent, name, false)
    const node = old ?? this.#create(name, false, parent)
    if (old && !old.data.equals(data)) old.revisions.push({ id: String(++this.#lastId), data: old.data, created: old.modified })
    node.data = data
    node.modified = q.mtime !== undefined ? Number(q.mtime) : now()
    if (q.ctime !== undefined) node.created = Number(q.ctime)
    return node
  }
  #used(): number { return [...this.#nodes.values()].reduce((sum, n) => sum + n.data.length, 0) }
  #delete(node: Node): void { node.deleted = true; node.children.forEach(c => this.#delete(c)) }
  /** Contents of a revision, or the current one. */
  #data(q: Query): { node: Node; data: Buffer } {
    const node = this.#file(q)
    return { node, data: q.revisionid === undefined ? node.data : (node.revisions.find(r => r.id === q.revisionid) ?? fail(2009)).data }
  }

  #metadata(node: Node, options: { depth?: number; deleted?: boolean; files?: boolean } = {}): Record<string, unknown> {
    const { depth = 0, deleted = false, files = true } = options
    return {
      name: node.name, isfolder: node.folder, created: node.created, modified: node.modified, icon: node.folder ? 'folder' : 'file', thumb: false,
      id: (node.folder ? 'd' : 'f') + node.id, isshared: node.shared !== undefined, ismine: node.shared === undefined, ...node.shared,
      ...(node.parent && { parentfolderid: raw(node.parent.id) }), ...(node.deleted && { isdeleted: true }),
      ...(node.folder ? { folderid: raw(node.id) } : { fileid: raw(node.id), size: node.data.length, hash: raw(hashOf(node.data)), contenttype: 'application/octet-stream', category: 0 }),
      ...(node.folder && depth > 0 && {
        contents: node.children.filter(c => (deleted || !c.deleted) && (files || c.folder)).map(c => this.#metadata(c, { ...options, depth: depth - 1 })),
      }),
    }
  }
  #checksums(data: Buffer): Record<string, string> {
    return { sha1: sha('sha1', data), ...(this.region === 'eu' ? { sha256: sha('sha256', data) } : { md5: sha('md5', data) }) }
  }

  // ---- methods

  #run(method: string, q: Query, body: Buffer, request: IncomingMessage): Record<string, unknown> {
    switch (method) {
      case 'userinfo': return { email: this.email, userid: 1234, emailverified: true, language: 'en', premium: false, quota: this.quota, usedquota: this.#used() }
      case 'logout': return { auth_deleted: this.sessions.delete(q.auth ?? '') }
      case 'listfolder': return { metadata: this.#metadata(this.#folder(q), { depth: q.recursive ? Infinity : 1, deleted: Boolean(q.showdeleted), files: !q.nofiles }) }
      case 'createfolder': case 'createfolderifnotexists': {
        if (q.path === undefined && (q.folderid === undefined || q.name === undefined)) fail(1001)
        const { parent, name } = q.path !== undefined ? this.#place(q.path) : { parent: this.#folder(q), name: this.#name(q.name!) }
        const old = this.#child(parent, name, true)
        if (old && method === 'createfolder') fail(2004)
        return { metadata: this.#metadata(old ?? this.#create(name, true, parent)) }
      }
      case 'renamefolder': {
        const node = this.#folder(q)
        if (node === this.root) fail(2042)
        const { parent, name } = this.#target(q, node)
        for (let p: Node | undefined = parent; p; p = p.parent) if (p === node) fail(2043)
        if (this.#child(parent, name, true)) fail(2004)
        return { metadata: this.#metadata(this.#move(node, parent, name)) }
      }
      case 'renamefile': {
        const node = this.#file(q), { parent, name } = this.#target(q, node)
        const old = this.#child(parent, name, false)
        if (old && old !== node) { this.#nodes.delete(old.id); parent.children.splice(parent.children.indexOf(old), 1); node.revisions.push(...old.revisions, { id: String(++this.#lastId), data: old.data, created: old.modified }) }
        return { metadata: { ...this.#metadata(this.#move(node, parent, name)), ...(old && { deletedfileid: raw(old.id) }) } }
      }
      case 'deletefolderrecursive': {
        const node = this.#folder(q)
        if (node === this.root) fail(2007)
        this.#delete(node)
        return { deletedfiles: 1, deletedfolders: 1 }
      }
      case 'deletefile': {
        const node = this.#file(q)
        if (node.parent?.shared && !node.parent.shared.candelete) fail(2003)
        this.#delete(node)
        return { metadata: this.#metadata(node) }
      }
      case 'copyfile': {
        const { node, data } = this.#data(q), { parent, name } = this.#target(q, node)
        if (q.noover && this.#child(parent, name, false)) fail(2004)
        return { metadata: this.#metadata(this.#store(parent, name, data, q)) }
      }
      case 'copyfolder': {
        const node = this.#folder(q)
        if (q.tofolderid === undefined && q.topath === undefined) fail(1016)
        const into = this.#folder(q.tofolderid !== undefined ? { folderid: q.tofolderid } : { path: q.topath! })
        for (let p: Node | undefined = into; p; p = p.parent) if (p === node) fail(p === into ? 2206 : 2207)
        const target = q.copycontentonly ? into : this.#child(into, node.name, true) ?? this.#create(node.name, true, into)
        this.#copyContents(node, target, Boolean(q.noover))
        return { metadata: this.#metadata(target) }
      }
      case 'stat': return { metadata: this.#metadata(this.#file(q)) }
      case 'checksumfile': { const { node, data } = this.#data(q); return { ...this.#checksums(data), metadata: this.#metadata(node) } }
      case 'getfilelink': {
        const { node, data } = this.#data(q)
        const path = `/${randomUUID()}/${q.skipfilename ? '' : encodeURIComponent(node.name)}`
        this.#downloads.set(path, data)
        return { path, expires: now() + 6 * 3600, hosts: ['c63.pcloud.com', 'c1.pcloud.com'] }
      }
      case 'uploadfile': {
        const folder = q.path === undefined && q.folderid === undefined ? this.root : this.#folder(q)
        let data = body, name = q.filename
        if (request.method === 'POST') {
          const form = /^--(\S+)\r\nContent-Disposition: form-data; name="[^"]*"; filename="([^"]*)"\r\n(?:[^\r\n]+\r\n)*\r\n([^]*)\r\n--\1--\r\n$/.exec(body.toString('latin1'))
          if (!form || request.headers['content-type'] !== `multipart/form-data; boundary=${form[1]}`) this.violations.push('malformed form')
          name = Buffer.from(form![2]!, 'latin1').toString('utf8').replaceAll('%22', '"')
          data = Buffer.from(form![3]!, 'latin1')
        } else if (body.length === 0) return { fileids: [], metadata: [], checksums: [] }
        const node = this.#store(folder, this.#name(name ?? ''), data, q)
        return { fileids: [raw(node.id)], metadata: [this.#metadata(node)], checksums: [this.#checksums(data)] }
      }
      case 'listrevisions': {
        const node = this.#file(q)
        const all = [...node.revisions, { id: String(++this.#lastId), data: node.data, created: node.modified }]
        return { revisions: all.map(r => ({ revisionid: raw(r.id), size: r.data.length, hash: raw(hashOf(r.data)), created: r.created })), metadata: this.#metadata(node) }
      }
      case 'revertrevision': { const { node, data } = this.#data(q); return { metadata: this.#metadata(this.#store(node.parent!, node.name, data, {})) } }
      case 'trash_list': {
        const id = q.folderid ?? '0'
        const items = id === '0' ? [...this.#nodes.values()].filter(n => n.deleted && !n.parent?.deleted) : (this.#nodes.get(id) ?? fail(2005)).children
        return { metadata: { name: '/', isfolder: true, folderid: raw(id), isdeleted: true, contents: items.filter(n => !q.nofiles || n.folder).map(n => this.#metadata(n)) } }
      }
      case 'trash_restore': case 'trash_clear': {
        const id = q.fileid ?? q.folderid ?? fail(1053)
        const node = this.#nodes.get(id)
        if (!node?.deleted || node.folder !== (q.folderid !== undefined)) return fail(q.folderid !== undefined ? 2005 : 2009)
        const each = (n: Node, fn: (n: Node) => void) => { fn(n); n.children.forEach(c => each(c, fn)) }
        if (method === 'trash_restore') { each(node, n => { n.deleted = false }); return { metadata: this.#metadata(node) } }
        each(node, n => this.#nodes.delete(n.id))
        node.parent!.children.splice(node.parent!.children.indexOf(node), 1)
        return {}
      }
      case 'getfilepublink': case 'getfolderpublink': case 'createuploadlink': {
        const target = method === 'getfilepublink' ? this.#file(q) : this.#folder(q)
        if (method === 'getfolderpublink' && target === this.root) fail(2015)
        if (method === 'createuploadlink' && !q.comment) fail(1035)
        if (q.expire !== undefined && !/^\d{10}$/.test(q.expire)) fail(1013)
        this.links.push({ target, ...(q.linkpassword && { password: q.linkpassword }), ...(q.expire && { expire: Number(q.expire) }), ...(q.comment && { comment: q.comment }) })
        const code = `code${this.links.length}`
        return method === 'createuploadlink' ? { uploadlinkid: this.links.length, code, mail: 'x@u.pcloud.com', link: `https://my.pcloud.com/#page=puplink&code=${code}` } : { linkid: this.links.length, code, link: `https://my.pcloud.com/#page=publink&code=${code}` }
      }
      case 'upload_create': { const id = String(++this.#lastId); this.uploads.set(id, { data: Buffer.alloc(0) }); return { uploadid: raw(id) } }
      case 'upload_delete': { if (!this.uploads.delete(q.uploadid ?? '')) fail(2067); return {} }
      case 'upload_info': { const { data } = this.uploads.get(q.uploadid ?? '') ?? fail(2067); return { size: data.length, ...this.#checksums(data) } }
      case 'upload_write': {
        const upload = this.uploads.get(q.uploadid ?? '') ?? fail(2067), offset = Number(q.uploadoffset)
        if (request.method !== 'PUT' || !(offset >= 0)) this.violations.push('upload_write without PUT or offset')
        if (offset > upload.data.length) this.violations.push('upload_write leaves a gap')
        const data = Buffer.alloc(Math.max(upload.data.length, offset + body.length))
        upload.data.copy(data); body.copy(data, offset)
        upload.data = data
        return {}
      }
      case 'upload_save': {
        const { data } = this.uploads.get(q.uploadid ?? '') ?? fail(2067)
        if (q.folderid === undefined) this.violations.push('upload_save without folderid')
        const node = this.#store(this.#folder(q), this.#name(q.name ?? ''), data, q)
        this.uploads.delete(q.uploadid!)
        return { metadata: this.#metadata(node) }
      }
      default: throw new Error(`Method ${method} is not simulated`)
    }
  }
  #move(node: Node, parent: Node, name: string): Node {
    node.parent!.children.splice(node.parent!.children.indexOf(node), 1)
    parent.children.push(node)
    return Object.assign(node, { parent, name })
  }
  #copyContents(from: Node, to: Node, keep: boolean): void {
    for (const c of from.children.filter(x => !x.deleted)) {
      if (c.folder) this.#copyContents(c, this.#child(to, c.name, true) ?? this.#create(c.name, true, to), keep)
      else { if (keep && this.#child(to, c.name, false)) fail(2004); this.#store(to, c.name, c.data, {}) }
    }
  }

  // ---- login

  /** Returns the answer of a login, or undefined when the request is authorised in another way. */
  #authenticate(method: string, q: Query, authorization: string | undefined, local: boolean): Record<string, unknown> | undefined {
    const session = () => { const auth = randomUUID(); this.sessions.add(auth); return { auth, email: this.email } }
    if (method === 'oauth2_token') return local && q.code === 'the-code' ? { access_token: this.oauthToken, token_type: 'bearer', uid: 1234 } : fail(2012)
    if (method === 'getdigest') { const digest = randomUUID(); this.#digests.add(digest); return { digest, expires: now() + 30 } }
    if (method === 'tfa_login') return local && q.token === 'tfa-token' && q.code === '123456' ? session() : fail(2012)
    if (q.username !== undefined) {
      if (!this.#digests.delete(q.digest ?? '')) this.violations.push('unknown digest')
      if (q.password !== undefined) this.violations.push('password sent')
      // https://docs.pcloud.com/methods/intro/authentication.html
      const expected = sha('sha1', this.password + sha('sha1', q.username.toLowerCase()) + q.digest)
      if (!local || q.username.toLowerCase() !== this.email.toLowerCase() || q.passworddigest !== expected) fail(2000)
      if (this.tfa === 'token') return { result: 2297, error: 'Two-factor authentication required.', token: 'tfa-token', tfatype: 1 }
      if (this.tfa === 'repeat' && q.code !== '123456') return { result: 1022, error: "Please provide 'code'." }
      return session()
    }
    if (authorization !== undefined) {
      if (!local || authorization !== `Bearer ${this.oauthToken}`) fail(2094)
      if (this.oauthRestricted && SESSION_ONLY.test(method)) fail(1000)
    } else if (q.auth !== undefined) { if (!local || !this.sessions.has(q.auth)) fail(2000) } else fail(1000)
    return undefined
  }

  // ---- transport

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url!, 'http://mock'), host = request.headers.host!
    try {
      if (/^c\d+\.pcloud\.com$/.test(host)) return this.#download(url, request, response)
      const chunks: Buffer[] = []
      this.#track(request)
      for await (const chunk of request) chunks.push(chunk as Buffer)
      this.stalled.delete(request)
      const body = Buffer.concat(chunks)
      const method = url.pathname.slice(1)
      const query = Object.fromEntries(url.searchParams)
      const form = request.headers['content-type'] === 'application/x-www-form-urlencoded' ? Object.fromEntries(new URLSearchParams(body.toString())) : {}
      this.requests.push({ host, method, http: request.method!, query, form, authorization: request.headers.authorization, length: body.length })
      const local = host === (this.region === 'eu' ? 'eapi.pcloud.com' : 'api.pcloud.com')
      if (!local && host !== 'api.pcloud.com' && host !== 'eapi.pcloud.com') this.violations.push(`unknown host ${host}`)
      const allowed = PARAMETERS[method]
      if (!allowed) { this.violations.push(`unknown method ${method}`); response.writeHead(404).end(); return }
      const q = { ...query, ...form }
      for (const name of Object.keys(q)) if (!allowed.includes(name) && !GLOBAL.includes(name)) this.violations.push(`${method} has no parameter ${name}`)
      if (q.timeformat !== 'timestamp' && method !== 'oauth2_token') this.violations.push(`${method} would answer with textual dates`)
      if (query.auth && request.headers.authorization) this.violations.push('two tokens')
      if ((method.startsWith('upload')) && request.headers['transfer-encoding']) this.violations.push('upload without Content-Length')
      this.#answer(response, () => {
        const i = this.failures.findIndex(f => f.method === method)
        if (i >= 0) fail(this.failures.splice(i, 1)[0]!.result)
        const result = this.intercept?.(method, q)
        if (result) fail(result)
        return this.#authenticate(method, q, request.headers.authorization, local) ?? this.#run(method, q, body, request)
      }, this.lost[0] === method)
    } catch (e) {
      if (!request.destroyed) this.violations.push(String(e))
      response.destroy()
    }
  }
  #track(request: IncomingMessage): void { this.stalled.add(request); request.once('close', () => { if (!request.complete) this.stalled.delete(request) }); request.socket.once('close', () => this.stalled.delete(request)) }
  #answer(response: ServerResponse, run: () => Record<string, unknown>, lost: boolean): void {
    let answer: Record<string, unknown>
    try { answer = { result: 0, ...run() } } catch (e) {
      if (!(e instanceof ApiFailure)) throw e
      answer = { result: e.result, error: e.message }
      response.setHeader('x-error', String(e.result))
    }
    if (lost) { this.lost.shift(); response.destroy(); return }
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(answer))
  }
  #download(url: URL, request: IncomingMessage, response: ServerResponse): void {
    const data = this.#downloads.get(url.pathname)
    if (request.headers.authorization || url.searchParams.has('auth')) this.violations.push('token sent to a download server')
    if (!data) return void response.writeHead(410).end()
    if (this.stallDownloads) { this.#track(request); response.writeHead(200, { 'content-length': data.length }); response.write(data.subarray(0, 1000)); return }
    if (this.breakDownloads) { response.writeHead(200, { 'content-length': data.length }); response.write(data.subarray(0, 1000), () => response.destroy()); return }
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    if (!range || this.ignoreRanges) return void response.writeHead(200, { 'content-length': data.length }).end(data)
    const start = Number(range[1]), end = Math.min(range[2] ? Number(range[2]) : Infinity, data.length - 1)
    if (start >= data.length) return void response.writeHead(416, { 'content-range': `bytes */${data.length}` }).end()
    response.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${data.length}` }).end(data.subarray(start, end + 1))
  }
}
