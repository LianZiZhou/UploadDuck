import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import type { Connector } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { readAll } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/dropbox/descriptor.ts'
import { check, spec } from './spec.ts'

/**
 * Stateful stand-in for the Dropbox API v2. Requests, results and errors are validated against the specification
 * published by Dropbox (`spec.json`); the behaviour follows the descriptions in it and the developer guides.
 */

type Json = Record<string, any>
type Union = { '.tag': string } & Json
interface Entry { id: string; path: string; type: 'file' | 'folder'; data: Buffer; hash: string; client: string; server: string; rev: string; extra: Json }
interface Revision { entry?: Entry }
interface UploadSession { concurrent: boolean; parts: Map<number, Buffer>; size: number; closed: boolean; committed: boolean }
interface Call { route: string; arg: any; headers: http.IncomingHttpHeaders; size: number }
interface Reply { status: number; headers?: Record<string, string>; json?: unknown; text?: string }
interface Context { base: string; body: Buffer; headers: http.IncomingHttpHeaders; closedBefore: boolean; res: http.ServerResponse }

const MIB = 1024 * 1024
const BLOCK = 4 * MIB
const USER = 'dbid:AAH4f99T0taONIb-OurWxbNQ6ywGRopQngc'
const OTHER = 'dbid:AAH1Vcz-DVoRDeixtr_OA8oUGgiqhs4XPOQ'
const DISALLOWED = new Set(['desktop.ini', 'thumbs.db', '.ds_store', '.dropbox', '.dropbox.attr'])

class ApiError extends Error {
  readonly status: number
  readonly error: Json
  constructor(error: Json, status = 409) { super(JSON.stringify(error)); this.error = error; this.status = status }
}
class Rejected extends Error {}

/** Nests tags the way the API does: `fail('path', 'conflict', 'file')`. */
const nest = (...tags: string[]): Union => {
  const [tag, ...rest] = tags as [string, ...string[]]
  return { '.tag': tag, ...(rest.length > 0 && { [tag]: nest(...rest) }) }
}
const fail = (...tags: string[]): never => { throw new ApiError(nest(...tags)) }
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z')
const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'))
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const lower = (path: string) => path.normalize('NFC').toLowerCase()

/** Straight from the four steps of the documentation, on a complete buffer. */
export function referenceHash(data: Buffer): string {
  const digests: Buffer[] = []
  for (let i = 0; i < data.length; i += BLOCK) digests.push(createHash('sha256').update(data.subarray(i, i + BLOCK)).digest())
  return createHash('sha256').update(Buffer.concat(digests)).digest('hex')
}

export class DropboxMock {
  /** Accepted access token; others are expired. */
  token = 'test-token'
  scopes = [...descriptors[0]!.oauth!.scopes]
  accountType: 'basic' | 'pro' | 'business' = 'pro'
  fileLocking = true
  allocated = 2_000_000_000
  rootNamespace = '1000'
  homeNamespace = '1000'
  /** Member folder below the root of a team space. */
  homePath = ''
  allocation: Json | undefined
  pageSize = 2000
  /** `in_progress` replies before a job is complete; 0 completes move and copy batches without a job. */
  polls = 2
  ignoreRange = false
  /** Aborts downloads after this many bytes. */
  cutDownload: number | undefined
  /** Failures for the next entries of batches; `undefined` lets one pass. */
  entryFailures: (Union | undefined)[] = []
  /** Milliseconds by which appends are delayed. */
  appendDelay = 0
  calls: Call[] = []
  /** Violations of the specification by the mock itself. */
  bugs: string[] = []
  /** Hosts outside of the API that the client tried to reach. */
  strangers: string[] = []
  /** Runs when a request has arrived. */
  onCall: ((route: string) => void) | undefined
  activeAppends = 0
  maxActiveAppends = 0
  sessions = new Map<string, UploadSession>()

  #entries = new Map<string, Entry>()
  #history = new Map<string, Revision[]>()
  #changes: string[] = []
  #cursors = new Map<string, () => Json>()
  #jobs = new Map<string, { check: string; left: number; result: Json }>()
  #links = new Map<string, Json>()
  #replies: { route: string; reply: Reply }[] = []
  #lost: { route: string; after: number }[] = []
  #counter = 0
  readonly #server = http.createServer((req, res) => { void this.#serve(req, res) })

  async start(): Promise<void> { await new Promise<void>(r => this.#server.listen(0, '127.0.0.1', r)) }
  async stop(): Promise<void> { this.#server.closeAllConnections(); await new Promise(r => this.#server.close(r)) }

  /** Takes the place of name resolution and TLS for the two hosts of the API. */
  connector(): Connector {
    const inner = createConnector({ trust: { verify: async () => false }, timeout: 5000 })
    return {
      upgrade: inner.upgrade.bind(inner),
      connect: async options => {
        if (!['api.dropboxapi.com', 'content.dropboxapi.com'].includes(options.host) || options.port !== 443 || !options.tls) {
          this.strangers.push(options.host)
          throw new BackendError('resolve-failed', `Unexpected connection to ${options.host}:${options.port}`)
        }
        const { tls: _, ...rest } = options
        return inner.connect({ ...rest, host: '127.0.0.1', port: (this.#server.address() as AddressInfo).port })
      },
    }
  }

  /** Sends `reply` instead of processing the next request to `route`. */
  intercept(route: string, reply: Reply): void { this.#replies.push({ route, reply }) }
  /** Processes the next request to `route`, but closes the connection instead of replying. */
  loseResponse(route: string): void { this.loseAfter(route, 0) }
  /** The same for the request that follows `after` others. */
  loseAfter(route: string, after: number): void { this.#lost.push({ route, after }) }
  called(route: string): Call[] { return this.calls.filter(c => c.route === route) }

  // ---- direct access for tests; paths start at the root namespace

  put(path: string, data: string | Buffer, extra: Json = {}): Entry { return this.#write(path, Buffer.from(data as string), { extra }) }
  folder(path: string, extra: Json = {}): Entry { this.#parents(path + '/x'); const e = this.#entries.get(lower(path))!; Object.assign(e.extra, extra); return e }
  get(path: string): Entry | undefined { return this.#entries.get(lower(path)) }
  files(): Entry[] { return [...this.#entries.values()].filter(e => e.type === 'file') }
  drop(path: string): void { this.#remove(this.get(path)!) }
  lockByOther(path: string): void { this.get(path)!.extra['file_lock_info'] = { is_lockholder: false, lockholder_name: 'Other', lockholder_account_id: OTHER, created: now() } }

  // ---- transport

  async #serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const route = (req.url ?? '').replace(/^\/2\//, '')
    const append = route === 'files/upload_session/append_v2'
    if (append) this.maxActiveAppends = Math.max(this.maxActiveAppends, ++this.activeAppends)
    try {
      const header = req.headers['dropbox-api-arg']
      const session = append && typeof header === 'string' ? this.sessions.get((JSON.parse(header) as Json)['cursor']?.session_id) : undefined
      const closedBefore = session?.closed ?? false
      const body = await readAll(req, 200 * MIB)
      if (append && this.appendDelay) await new Promise(r => setTimeout(r, this.appendDelay))
      const reply = this.#process(req, route, body, closedBefore, res)
      const lost = this.#lost.findIndex(l => l.route === route && l.after-- === 0)
      if (lost >= 0) { this.#lost.splice(lost, 1); req.socket.destroy(); return }
      if (reply) this.#reply(res, reply)
    } catch (e) {
      if (res.destroyed || req.destroyed && !req.complete) return
      this.bugs.push(String((e as Error).stack ?? e))
      this.#reply(res, { status: 500, text: String(e) })
    } finally {
      if (append) this.activeAppends--
    }
  }

  #reply(res: http.ServerResponse, reply: Reply): void {
    const body = reply.text ?? JSON.stringify(reply.json ?? null)
    res.writeHead(reply.status, {
      'content-type': reply.text === undefined ? 'application/json' : 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(body), 'x-dropbox-request-id': randomBytes(16).toString('hex'), ...reply.headers,
    })
    res.end(body)
  }

  #process(req: http.IncomingMessage, route: string, body: Buffer, closedBefore: boolean, res: http.ServerResponse): Reply | undefined {
    const { headers } = req
    const definition = spec.routes[route]
    const host = definition?.host === 'content' ? 'content.dropboxapi.com' : 'api.dropboxapi.com'
    if (!definition || !req.url?.startsWith('/2/') || headers.host !== host) return { status: 404, text: `Unknown API function: "${route}"` }
    if (req.method !== 'POST') return { status: 400, text: `Error in call to API function "${route}": Your request's HTTP request method is "${req.method}". This function only accepts the HTTP request method "POST".` }
    const reject = (problem: string): Reply => ({ status: 400, text: `Error in call to API function "${route}": ${problem}` })

    const content = definition.host === 'content'
    const upload = content && route !== 'files/download'
    const type = headers['content-type']
    let arg: any
    try {
      if (content) {
        const header = headers['dropbox-api-arg']
        if (typeof header !== 'string') return reject('Must provide HTTP header "Dropbox-API-Arg" or URL parameter "arg".')
        if (/[^\x20-\x7e]/.test(header)) return reject('HTTP header "Dropbox-API-Arg": not HTTP header safe')
        arg = JSON.parse(header)
      } else arg = JSON.parse(body.toString('utf8'))
    } catch { return reject('could not decode input as JSON') }
    this.calls.push({ route, arg, headers, size: body.length })
    this.onCall?.(route)
    if (upload ? type !== 'application/octet-stream' : content ? type !== undefined : !/^application\/json(; ?charset=utf-8)?$/.test(type ?? '')) {
      return reject(`Bad HTTP "Content-Type" header: "${type}".`)
    }
    if (upload && headers['content-length'] === undefined) return reject('Missing "Content-Length" header')

    const scripted = this.#replies.findIndex(r => r.route === route)
    if (scripted >= 0) return this.#replies.splice(scripted, 1)[0]!.reply
    const summary = (e: Json): string => { const tag = e['.tag'] ?? 'other'; const inner = e[tag] ?? e['reason']; return tag + '/' + (inner?.['.tag'] ? summary(inner) : '...') }
    const error = (status: number, value: Json, type: string): Reply => {
      const problem = check(type, value, 'error')
      if (problem) this.bugs.push(`${route}: ${problem}`)
      return { status, json: { error_summary: summary(value), error: value } }
    }
    if (headers.authorization !== `Bearer ${this.token}`) return error(401, nest('expired_access_token'), 'auth.AuthError')
    if (definition.scope && !this.scopes.includes(definition.scope)) return error(401, { '.tag': 'missing_scope', required_scope: definition.scope }, 'auth.AuthError')

    let base = this.homePath
    if (headers['dropbox-api-path-root'] !== undefined) {
      const root = JSON.parse(String(headers['dropbox-api-path-root'])) as Union
      const problem = check('common.PathRoot', root)
      if (problem) return reject(`HTTP header "Dropbox-API-Path-Root": ${problem}`)
      if (root['.tag'] === 'root' && root['root'] !== this.rootNamespace) return error(422, { '.tag': 'invalid_root', invalid_root: this.#rootInfo() }, 'common.PathRootError')
      if (root['.tag'] === 'root') base = ''
      else if (root['.tag'] !== 'home') return error(422, nest('no_permission'), 'common.PathRootError')
    }
    const problem = check(definition.arg, arg, content ? 'HTTP header "Dropbox-API-Arg"' : 'request body')
    if (problem) return reject(problem)
    try {
      if (upload && body.length > 150 * MIB) fail('payload_too_large')
      if (upload && arg['content_hash'] && arg['content_hash'] !== referenceHash(body)) fail('content_hash_mismatch')
      const result = this.#run(route, arg ?? {}, { base, body, headers, closedBefore, res })
      if (route === 'files/download') return undefined
      const wrong = check(definition.result, result, 'result')
      if (wrong) this.bugs.push(`${route}: ${wrong}`)
      return { status: 200, json: result }
    } catch (e) {
      if (e instanceof ApiError) return error(e.status, e.error, definition.error)
      if (e instanceof Rejected) return reject(e.message)
      throw e
    }
  }

  // ---- file system

  /** Resolves a path or id of a request to an absolute path. `member` is the error union of malformed paths. */
  #resolve(path: string, base: string, member: string): string {
    if (path.startsWith('id:')) return [...this.#entries.values()].find(e => e.id === path)?.path ?? fail(member, 'not_found')
    if (path !== '' && (/[\s/]$/.test(path) || path.slice(1).split('/').some(s => s === '' || s === '.' || s === '..'))) fail(member, 'malformed_path')
    return base + path
  }
  /** Existing entry. */
  #lookup(path: string, base: string, member: string): Entry {
    if (path === '') throw new Rejected('request body: path: The root folder is unsupported.')
    return this.#entries.get(lower(this.#resolve(path, base, member))) ?? fail(member, 'not_found')
  }
  #revision(rev: string): Entry | undefined { return [...this.#history.values()].flat().find(r => r.entry?.rev === rev)?.entry }

  #record(path: string, entry: Entry | undefined): void {
    const key = lower(path)
    this.#history.set(key, [...(this.#history.get(key) ?? []), entry ? { entry: { ...entry, extra: {} } } : {}])
    this.#changes.push(key)
  }
  #parents(path: string, member = 'path'): void {
    const parts = parentOf(path).split('/').slice(1)
    for (let i = 1; i <= parts.length; i++) {
      const folder = '/' + parts.slice(0, i).join('/')
      const existing = this.#entries.get(lower(folder))
      if (existing?.type === 'file') fail(member, 'conflict', 'file_ancestor')
      if (!existing) this.#insert({ id: this.#id(), path: folder, type: 'folder', data: Buffer.alloc(0), hash: '', client: '', server: '', rev: '', extra: {} })
    }
  }
  #insert(entry: Entry): Entry {
    // The parent keeps the case in which it was created.
    const parent = this.#entries.get(lower(parentOf(entry.path)))
    if (parent) entry.path = `${parent.path}/${nameOf(entry.path)}`
    this.#entries.set(lower(entry.path), entry)
    if (entry.type === 'file') this.#record(entry.path, entry)
    else this.#changes.push(lower(entry.path))
    return entry
  }
  #id(): string { return `id:a4ayc_80_OEAAAAAAAAA${(++this.#counter).toString().padStart(4, '0')}` }
  #rev(): string { return (0x5e0000000000 + ++this.#counter).toString(16) }

  #write(path: string, data: Buffer, o: { mode?: Union | string; client?: string; strict?: boolean; force?: boolean; extra?: Json; member?: string }): Entry {
    const { member = 'path' } = o
    if (DISALLOWED.has(lower(nameOf(path)))) fail(member, 'disallowed_name')
    this.#parents(path, member)
    const existing = this.#entries.get(lower(path))
    if (existing?.type === 'folder') fail(member, 'conflict', 'folder')
    const hash = referenceHash(data)
    if (existing && !o.force) {
      if (existing.hash === hash && !o.strict) return existing
      const mode = typeof o.mode === 'string' ? o.mode : o.mode?.['.tag'] ?? 'overwrite'
      if (mode === 'add' || (mode === 'update' && (o.mode as Union)['update'] !== existing.rev)) fail(member, 'conflict', 'file')
    }
    if (this.used() + data.length > this.allocated) fail(member, 'insufficient_space')
    return this.#insert({
      id: existing?.id ?? this.#id(), path: existing?.path ?? path, type: 'file', data, hash, client: o.client ?? now(), server: now(), rev: this.#rev(), extra: { ...o.extra },
    })
  }
  used(): number { let n = 0; for (const e of this.#entries.values()) n += e.data.length; return n }

  #below(entry: Entry): Entry[] { return [...this.#entries.values()].filter(e => e === entry || lower(e.path).startsWith(lower(entry.path) + '/')) }
  #children(folder: string): Entry[] { return [...this.#entries.values()].filter(e => lower(parentOf(e.path)) === lower(folder)) }
  #remove(entry: Entry): void {
    for (const e of this.#below(entry)) {
      this.#entries.delete(lower(e.path))
      if (e.type === 'file') this.#record(e.path, undefined)
      else this.#changes.push(lower(e.path))
    }
  }

  #relocate(kind: 'move' | 'copy', from: string, to: string, base: string): Entry {
    const source = this.#lookup(from, base, 'from_lookup')
    const target = this.#resolve(to, base, 'to')
    if (source.path === target) fail('duplicated_or_nested_paths')
    if (lower(target).startsWith(lower(source.path) + '/')) fail('cant_move_folder_into_itself')
    if (kind === 'copy' && source.extra['shared_folder_id']) fail('cant_copy_shared_folder')
    if (source.extra['read_only']) fail('from_write', 'no_write_permission')
    const existing = this.#entries.get(lower(target))
    if (existing) fail('to', 'conflict', existing.type)
    if (DISALLOWED.has(lower(nameOf(target)))) fail('to', 'disallowed_name')
    this.#parents(target, 'to')
    const moved = this.#below(source)
    if (kind === 'move') this.#remove(source)
    const length = source.path.length
    for (const e of moved) {
      this.#insert({ ...e, id: kind === 'move' ? e.id : this.#id(), path: target + e.path.slice(length), rev: e.type === 'file' ? this.#rev() : '', server: e.type === 'file' ? now() : '', extra: { ...e.extra } })
    }
    return this.#entries.get(lower(target))!
  }

  /** `.tag` is only present where the declared type is `Metadata`. */
  #metadata(e: Entry, base: string, tagged = true): Json {
    const inside = lower(e.path).startsWith(lower(base) + '/') || base === ''
    const display = e.path.slice(base.length)
    const { read_only: readOnly, shared_folder_id: shared, ...extra } = e.extra
    const common = { ...(tagged && { '.tag': e.type }), name: nameOf(e.path), ...(inside && { path_lower: lower(display), path_display: display }), id: e.id }
    if (e.type === 'folder') return { ...common, ...((readOnly || shared) && { sharing_info: { read_only: readOnly === true, ...(shared && { shared_folder_id: shared }) } }), ...extra }
    return {
      ...common, client_modified: e.client, server_modified: e.server, rev: e.rev, size: e.data.length, is_downloadable: true, content_hash: e.hash,
      ...(readOnly && { sharing_info: { read_only: true, parent_shared_folder_id: '84528192421' } }), ...extra,
    }
  }
  #deleted(path: string, base: string): Json { const p = path.slice(base.length); return { '.tag': 'deleted', name: nameOf(p), path_lower: lower(p), path_display: p } }
  #rootInfo(): Json {
    const team = this.rootNamespace !== this.homeNamespace
    return { '.tag': team ? 'team' : 'user', root_namespace_id: this.rootNamespace, home_namespace_id: this.homeNamespace, ...(team && { home_path: this.homePath }) }
  }

  // ---- paging and jobs

  #cursor(next: () => Json): string { const id = randomBytes(24).toString('base64url'); this.#cursors.set(id, next); return id }
  #continue(cursor: string): Json { return (this.#cursors.get(cursor) ?? fail('reset'))() }

  #list(folder: string, base: string, deleted: boolean, limit: number): Json {
    const since = this.#changes.length
    const keys = this.#children(folder).map(e => lower(e.path)).sort()
    if (deleted) for (const [key, revisions] of this.#history) if (parentOf(key) === lower(folder) && !revisions.at(-1)!.entry && !this.#entries.has(key)) keys.push(key)
    const render = (key: string): Json | undefined => {
      const e = this.#entries.get(key)
      if (e) return this.#metadata(e, base)
      return this.#deleted(this.#history.get(key)?.findLast(r => r.entry)?.entry?.path ?? key, base)
    }
    const size = Math.min(limit, this.pageSize)
    const page = (): Json => {
      const entries = keys.splice(0, size)
      // Once the listing is complete, the cursor reports everything that has changed since its start.
      if (keys.length === 0) for (const key of new Set(this.#changes.slice(since))) if (parentOf(key) === lower(folder)) entries.push(key)
      return { entries: entries.map(render), has_more: keys.length > 0, cursor: this.#cursor(page) }
    }
    return page()
  }

  #launch(route: string, result: Json, sync = false): Json {
    if (sync) return { '.tag': 'complete', ...result }
    const id = randomBytes(12).toString('hex')
    this.#jobs.set(id, { check: route.endsWith('_v2') ? route.replace(/_v2$/, '/check_v2') : `${route}/check`, left: this.polls, result })
    return { '.tag': 'async_job_id', async_job_id: id }
  }
  #poll(route: string, id: string): Json {
    const job = this.#jobs.get(id)
    if (job?.check !== route) return fail('invalid_async_job_id')
    return job.left-- > 0 ? { '.tag': 'in_progress' } : { '.tag': 'complete', ...job.result }
  }
  /** Runs one entry of a batch; failures become part of the result. */
  #entry(run: () => Json, wrap: (error: Json) => Json = e => e): Json {
    const injected = this.entryFailures.shift()
    try { return injected ? { '.tag': 'failure', failure: injected } : run() } catch (e) {
      if (e instanceof ApiError) return { '.tag': 'failure', failure: wrap(e.error) }
      throw e
    }
  }

  // ---- endpoints

  #run(route: string, arg: Json, c: Context): Json | null {
    const { base } = c
    switch (route) {
      case 'check/user': return { result: arg['query'] }
      case 'users/get_current_account': return this.#account()
      case 'users/get_space_usage': return { used: this.used(), allocation: this.allocation ?? { '.tag': 'individual', allocated: this.allocated } }
      case 'users/features/get_values':
        return { values: (arg['features'] as Union[]).map(f => ({ '.tag': f['.tag'], [f['.tag']]: { '.tag': 'enabled', enabled: f['.tag'] === 'file_locking' && this.fileLocking } })) }

      case 'files/list_folder': {
        const path = arg['path'] === '' ? base : this.#resolve(arg['path'], base, 'path')
        if (path !== '') { const e = this.#entries.get(lower(path)) ?? fail('path', 'not_found'); if (e.type !== 'folder') fail('path', 'not_folder') }
        return this.#list(path, base, arg['include_deleted'] === true, arg['limit'] ?? 2000)
      }
      case 'files/list_folder/continue': case 'files/search/continue_v2': return this.#continue(arg['cursor'])
      case 'files/get_metadata': {
        if (arg['path'].startsWith('rev:')) return this.#metadata(this.#revision(arg['path'].slice(4)) ?? fail('path', 'not_found'), base)
        return this.#metadata(this.#lookup(arg['path'], base, 'path'), base)
      }
      case 'files/download': return this.#download(arg, c)
      case 'files/create_folder_v2': {
        const path = this.#resolve(arg['path'], base, 'path')
        const existing = this.#entries.get(lower(path))
        if (existing) fail('path', 'conflict', existing.type)
        this.#parents(path + '/x')
        return { metadata: this.#metadata(this.#entries.get(lower(path))!, base, false) }
      }
      case 'files/move_v2': case 'files/copy_v2':
        return { metadata: this.#metadata(this.#relocate(route.includes('move') ? 'move' : 'copy', arg['from_path'], arg['to_path'], base), base) }
      case 'files/move_batch_v2': case 'files/copy_batch_v2': {
        const kind = route.includes('move') ? 'move' as const : 'copy' as const
        const entries = (arg['entries'] as Json[]).map(e => this.#entry(
          () => ({ '.tag': 'success', success: this.#metadata(this.#relocate(kind, e['from_path'], e['to_path'], base), base) }),
          error => ({ '.tag': 'relocation_error', relocation_error: error })))
        return this.#launch(route, { entries }, this.polls === 0)
      }
      case 'files/move_batch/check_v2': case 'files/copy_batch/check_v2': case 'files/delete_batch/check': return this.#poll(route, arg['async_job_id'])
      case 'files/delete_v2': return { metadata: this.#delete(arg['path'], base) }
      case 'files/delete_batch':
        return this.#launch(route, { entries: (arg['entries'] as Json[]).map(e => this.#entry(() => ({ '.tag': 'success', metadata: this.#delete(e['path'], base) }))) })

      case 'files/upload': {
        try { return this.#metadata(this.#commit(this.#resolve(arg['path'], base, 'path'), c.body, arg), base, false) } catch (e) {
          if (!(e instanceof ApiError)) throw e
          const id = `pid_upload_session:${randomBytes(12).toString('hex')}`
          this.sessions.set(id, { concurrent: false, parts: new Map([[0, c.body]]), size: c.body.length, closed: false, committed: false })
          throw new ApiError({ '.tag': 'path', reason: e.error['path'], upload_session_id: id })
        }
      }
      case 'files/upload_session/start': {
        const concurrent = (arg['session_type']?.['.tag'] ?? arg['session_type']) === 'concurrent'
        if (concurrent && c.body.length) fail('concurrent_session_data_not_allowed')
        if (concurrent && arg['close']) fail('concurrent_session_close_not_allowed')
        const id = `pid_upload_session:${randomBytes(24).toString('base64url')}`
        this.sessions.set(id, { concurrent, parts: new Map(c.body.length ? [[0, c.body]] : []), size: c.body.length, closed: arg['close'] === true, committed: false })
        return { session_id: id }
      }
      case 'files/upload_session/append_v2': return this.#append(arg, c)
      case 'files/upload_session/finish': return this.#finish(arg, c)

      case 'files/list_revisions': return this.#revisions(arg, base)
      case 'files/restore': {
        const entry = this.#revision(arg['rev']) ?? fail('invalid_revision')
        return this.#metadata(this.#write(this.#resolve(arg['path'], base, 'path_write'), entry.data, { client: entry.client, force: true, member: 'path_write' }), base, false)
      }
      case 'files/search_v2': return this.#search(arg, base)
      case 'files/get_temporary_link': {
        const e = this.#lookup(arg['path'], base, 'path')
        if (e.type !== 'file') fail('path', 'not_file')
        if (e.extra['is_downloadable'] === false) fail('unsupported_file')
        return { metadata: this.#metadata(e, base, false), link: `https://ucabc123456.dl.dropboxusercontent.com/cd/0/get/${e.rev}/file` }
      }
      case 'files/lock_file_batch': case 'files/unlock_file_batch': {
        const lock = route.includes('/lock')
        return { entries: (arg['entries'] as Json[]).map(a => this.#entry(() => this.#lock(this.#lookup(a['path'], base, 'path_lookup'), lock, base))) }
      }
      case 'sharing/create_shared_link_with_settings': return this.#share(this.#lookup(arg['path'], base, 'path'), arg['settings'], base)
      case 'sharing/list_shared_links': {
        const e = this.#lookup(arg['path'], base, 'path')
        const links = [...this.#links].filter(([id]) => { const l = [...this.#entries.values()].find(x => x.id === id); return l && (id === e.id || (!arg['direct_only'] && lower(e.path).startsWith(lower(l.path) + '/'))) })
        return { links: links.map(([, l]) => l), has_more: false }
      }
      case 'sharing/modify_shared_link_settings': {
        const link = [...this.#links.values()].find(l => l['url'] === arg['url']) ?? fail('shared_link_not_found')
        this.#settings(link, arg['settings'])
        return link
      }
      case 'file_requests/create': {
        const e = this.#entries.get(lower(this.#resolve(arg['destination'], base, 'validation_error'))) ?? fail('not_found')
        if (e.type !== 'folder') fail('not_a_folder')
        if (arg['deadline'] && this.accountType === 'basic') fail('no_permission')
        const id = randomBytes(10).toString('hex')
        return { id, url: `https://www.dropbox.com/request/${id}`, title: arg['title'], destination: arg['destination'], created: now(), ...(arg['deadline'] && { deadline: arg['deadline'] }), is_open: arg['open'] ?? true, file_count: 0 }
      }
      default: throw new Error(`Missing implementation of ${route}`)
    }
  }

  #account(): Json {
    return {
      account_id: USER, email: 'franz@dropbox.com', email_verified: true, disabled: false, locale: 'en', country: 'US', referral_link: 'https://db.tt/ZITNuhtI', is_paired: false,
      name: { given_name: 'Franz', surname: 'Ferdinand', familiar_name: 'Franz', display_name: 'Franz Ferdinand (Personal)', abbreviated_name: 'FF' },
      account_type: { '.tag': this.accountType }, root_info: this.#rootInfo(),
      ...(this.accountType === 'business' && {
        team_member_id: 'dbmid:AAHhy7WsR0x-u4ZCqiDl5Fz5zvuL3kmspwU',
        team: {
          id: 'dbtid:AAFdgehTzw7WlXhZJsbGCLePe8RvQGYDr-I', name: 'Acme, Inc.',
          office_addin_policy: { '.tag': 'disabled' }, top_level_content_policy: { '.tag': 'admin_only' },
          sharing_policies: {
            shared_folder_member_policy: { '.tag': 'team' }, shared_folder_join_policy: { '.tag': 'from_anyone' }, shared_link_create_policy: { '.tag': 'team_only' },
            group_creation_policy: { '.tag': 'admins_only' }, shared_folder_link_restriction_policy: { '.tag': 'anyone' },
            enforce_link_password_policy: { '.tag': 'optional' }, default_link_expiration_days_policy: { '.tag': 'none' }, shared_link_default_permissions_policy: { '.tag': 'default' },
          },
        },
      }),
    }
  }

  #delete(path: string, base: string): Json {
    const e = this.#lookup(path, base, 'path_lookup')
    if (e.extra['read_only']) fail('path_write', 'no_write_permission')
    const metadata = this.#metadata(e, base)
    this.#remove(e)
    return metadata
  }

  #download(arg: Json, c: Context): null {
    const rev = arg['path'].startsWith('rev:')
    const e = rev ? this.#revision(arg['path'].slice(4)) ?? fail('path', 'not_found') : this.#lookup(arg['path'], c.base, 'path')
    if (e.type !== 'file') fail('path', 'not_file')
    if (e.extra['is_downloadable'] === false) fail('unsupported_file')
    if (e.extra['restricted']) fail('path', 'restricted_content')
    const total = e.data.length
    const range = this.ignoreRange ? null : /^bytes=(\d+)-(\d*)$/.exec(c.headers.range ?? '')
    if (c.headers.range && !range && !this.ignoreRange) throw new Rejected(`Invalid Range header ${c.headers.range}`)
    const from = Number(range?.[1] ?? 0)
    if (range && from >= total) { this.#reply(c.res, { status: 416, text: '', headers: { 'content-range': `bytes */${total}` } }); return null }
    const to = Math.min(total, range?.[2] ? Number(range[2]) + 1 : total)
    const result = JSON.stringify(this.#metadata(e, c.base, false)).replace(/[^\x20-\x7e]/g, x => '\\u' + x.charCodeAt(0).toString(16).padStart(4, '0'))
    c.res.writeHead(range ? 206 : 200, {
      'content-type': 'application/octet-stream', 'content-length': to - from, 'accept-ranges': 'bytes', 'dropbox-api-result': result,
      ...(range && { 'content-range': `bytes ${from}-${to - 1}/${total}` }),
    })
    const data = e.data.subarray(from, to)
    if (this.cutDownload === undefined) c.res.end(data)
    else c.res.write(data.subarray(0, this.cutDownload), () => c.res.destroy())
    return null
  }

  #commit(path: string, data: Buffer, commit: Json): Entry {
    return this.#write(path, data, { mode: commit['mode'] ?? 'add', strict: commit['strict_conflict'], ...(commit['client_modified'] && { client: commit['client_modified'] }) })
  }
  #append(arg: Json, c: Context): null {
    const { session_id: id, offset } = arg['cursor'] as { session_id: string; offset: number }
    const s = this.sessions.get(id) ?? fail('not_found')
    const { length } = c.body
    if (s.concurrent) {
      // Requests that were on their way when the closing one arrived are still accepted.
      if (s.committed || c.closedBefore) fail('closed')
      if (offset % BLOCK) fail('concurrent_session_invalid_offset')
      if (length % BLOCK && !arg['close']) fail('concurrent_session_invalid_data_size')
      s.size = Math.max(s.size, offset + length)
    } else {
      if (s.closed) fail('closed')
      if (offset !== s.size) throw new ApiError({ '.tag': 'incorrect_offset', correct_offset: s.size })
      s.size += length
    }
    s.parts.set(offset, c.body)
    if (arg['close']) s.closed = true
    return null
  }
  #finish(arg: Json, c: Context): Json {
    const { session_id: id, offset } = arg['cursor'] as { session_id: string; offset: number }
    const s = this.sessions.get(id) ?? fail('lookup_failed', 'not_found')
    if (s.committed) fail('lookup_failed', 'closed')
    if (s.concurrent && c.body.length) fail('concurrent_session_data_not_allowed')
    if (s.concurrent && !s.closed) fail('concurrent_session_not_closed')
    if (!s.concurrent && offset !== s.size) throw new ApiError({ '.tag': 'lookup_failed', lookup_failed: { '.tag': 'incorrect_offset', correct_offset: s.size } })
    if (c.body.length) { s.parts.set(s.size, c.body); s.size += c.body.length }
    const parts = [...s.parts].sort(([a], [b]) => a - b)
    let end = 0
    for (const [at, data] of parts) { if (at !== end) fail('concurrent_session_missing_data'); end += data.length }
    if (s.concurrent && offset !== end) fail('concurrent_session_missing_data')
    const entry = this.#commit(this.#resolve(arg['commit']['path'], c.base, 'path'), Buffer.concat(parts.map(([, d]) => d)), arg['commit'])
    s.committed = true
    return this.#metadata(entry, c.base, false)
  }

  #revisions(arg: Json, base: string): Json {
    const key = lower(this.#resolve(arg['path'], base, 'path'))
    if (this.#entries.get(key)?.type === 'folder') fail('path', 'not_file')
    const all = this.#history.get(key) ?? fail('path', 'not_found')
    const live = all.flatMap(r => r.entry ? [r.entry] : []).reverse()
    const start = arg['before_rev'] === undefined ? 0 : live.findIndex(e => e.rev === arg['before_rev']) + 1
    if (arg['before_rev'] !== undefined && start === 0) fail('invalid_before_rev')
    const limit = Math.min(arg['limit'] ?? 10, this.pageSize)
    return { is_deleted: !all.at(-1)!.entry, entries: live.slice(start, start + limit).map(e => this.#metadata(e, base, false)), has_more: live.length > start + limit }
  }

  #search(arg: Json, base: string): Json {
    const options = arg['options'] ?? {}
    const scope = options['path'] ? this.#lookup(options['path'], base, 'path').path : base
    const words = lower(arg['query']).split(/\s+/).filter(Boolean)
    const found = [...this.#entries.values()].filter(e => lower(e.path).startsWith(lower(scope) + '/') && words.every(w => lower(nameOf(e.path)).includes(w)))
    const size = Math.min(options['max_results'] ?? 100, this.pageSize)
    const page = (from: number): Json => {
      // As documented, pages may repeat matches.
      const matches = found.slice(Math.max(0, from - 1), from + size).map(e => ({ metadata: { '.tag': 'metadata', metadata: this.#metadata(e, base) }, match_type: { '.tag': 'filename' } }))
      const more = from + size < found.length
      return { matches, has_more: more, ...(more && { cursor: this.#cursor(() => page(from + size)) }) }
    }
    return page(0)
  }

  #lock(e: Entry, lock: boolean, base: string): Json {
    if (e.type !== 'file') fail('cannot_be_locked')
    const held = e.extra['file_lock_info']
    if (held && !held.is_lockholder) {
      throw new ApiError({ '.tag': 'lock_conflict', lock: { content: { '.tag': 'single_user', created: held.created, lock_holder_account_id: held.lockholder_account_id } } })
    }
    const created = now()
    if (lock) e.extra['file_lock_info'] = { is_lockholder: true, lockholder_name: 'Franz Ferdinand', lockholder_account_id: USER, created }
    else delete e.extra['file_lock_info']
    return { '.tag': 'success', metadata: this.#metadata(e, base), lock: { content: lock ? { '.tag': 'single_user', created, lock_holder_account_id: USER } : { '.tag': 'unlocked' } } }
  }

  #settings(link: Json, settings: Json | undefined): void {
    if (!settings) return
    if (Object.keys(settings).length === 0) fail('settings_error', 'invalid_settings')
    const { link_password: password, require_password: required, expires, audience } = settings
    if ((required && !password) || (expires && Date.parse(expires) < Date.now())) fail('settings_error', 'invalid_settings')
    if (this.accountType === 'basic' && (required || expires)) fail('settings_error', 'not_authorized')
    if (required !== undefined && required !== null) link['link_permissions'].require_password = required
    if (expires) link['expires'] = expires
    if (audience) link['link_permissions'].effective_audience = { '.tag': audience['.tag'] ?? audience }
  }
  #share(e: Entry, settings: Json | undefined, base: string): Json {
    const existing = this.#links.get(e.id)
    if (existing) {
      // The metadata is left out when settings were requested.
      throw new ApiError(settings ? nest('shared_link_already_exists') : { '.tag': 'shared_link_already_exists', shared_link_already_exists: { '.tag': 'metadata', metadata: existing } })
    }
    const m = this.#metadata(e, base)
    const link: Json = {
      '.tag': e.type, url: `https://www.dropbox.com/scl/${e.type === 'file' ? 'fi' : 'fo'}/${randomBytes(8).toString('hex')}/${encodeURIComponent(nameOf(e.path))}?rlkey=abc&dl=0`,
      id: e.id, name: nameOf(e.path), path_lower: m['path_lower'],
      ...(e.type === 'file' && { client_modified: e.client, server_modified: e.server, rev: e.rev, size: e.data.length }),
      link_permissions: {
        can_revoke: true, visibility_policies: [], can_set_expiry: true, can_remove_expiry: true, allow_download: true, can_allow_download: true, can_disallow_download: true,
        allow_comments: true, team_restricts_comments: false, require_password: false, effective_audience: { '.tag': 'public' },
      },
    }
    this.#settings(link, settings)
    this.#links.set(e.id, link)
    return link
  }
}
