import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { readAll } from '../../../src/core/util/streams.ts'
import operations from './operations.json' with { type: 'json' }

type Body = { required: string[]; properties: string[] } | { array: { required: string[]; properties: string[] } }
interface Operation { id: string; query: string[]; status: number; content?: string; body?: Body }
/** Taken from the OpenAPI document of the vendor, https://api.deepbox.swiss/api-docs/deepbox-api */
const OPERATIONS = Object.entries(operations as Record<string, Operation>).map(([key, operation]) => {
  const [method = '', path = ''] = key.split(' ')
  const names = [...path.matchAll(/\{(\w+)\}/g)].map(m => m[1]!)
  return { ...operation, method, names, pattern: new RegExp(`^${path.replace(/\{\w+\}/g, '([0-9a-f-]{36})')}$`) }
})
/** The document describes these uploads as JSON, which cannot carry files. The inbox takes the same form with a correct description. */
const FORMS = new Set(['addContent', 'addContent_1'])

export type Policy = Record<string, boolean>
export interface Node {
  nodeId: string; parent: string | undefined; name: string; mimeType: string; folder: boolean; data: Buffer; created: string; modified: string
  policy: Policy; hidden: boolean; deletedFrom?: string
}
export interface Box { deepBox: string; id: string; name: string; policy: Policy; roots: Record<'queue' | 'files' | 'trash', Node> }
export interface Call { id: string; method: string; path: string; query: Record<string, string>; ids: Record<string, string>; json?: any; form?: Form; headers: http.IncomingHttpHeaders }
interface Form { field: string; filename: string; contentType: string; data: Buffer }
class Refused extends Error {
  readonly status: number
  readonly body: Record<string, unknown> | undefined
  constructor(status: number, message: string, body?: Record<string, unknown>) { super(message); this.status = status; this.body = body }
}

const ALLOWED: Policy = Object.fromEntries(['canListChildren', 'canAddChildren', 'canMoveWithinBox', 'canMoveOutOfBox', 'canDelete', 'canPurge', 'canRevert', 'canDownload', 'canDirectDownload', 'canRename', 'canRevision', 'canWriteSystemMetadata', 'canReadNodeInfo'].map(k => [k, true]))

/** Stateful DeepBox API that refuses everything its OpenAPI document does not describe, plus the storage behind pre-signed addresses. */
export class MockDeepBox {
  readonly nodes = new Map<string, Node>()
  readonly deepBoxes: { deepBoxNodeId: string; name: string }[] = []
  readonly boxes: Box[] = []
  readonly calls: Call[] = []
  readonly violations: string[] = []
  readonly signed = new Map<string, string>()
  readonly downloads = new Map<string, { nodeId: string; polls: number }>()
  tokens = new Set(['test-token'])
  /** Largest page the server returns. */
  maxLimit = 300
  ignoreRange = false
  /** Another server that delivers the contents. */
  storageOrigin: string | undefined
  infected = new Set<string>()
  before: ((call: Call) => number | undefined) | undefined
  /** Requests that are executed, but whose answer gets lost. */
  drop: ((call: Call) => boolean) | undefined
  /** Result of the virus scan of prepared downloads. */
  issue: { level: string; messageId: string; info?: string } | undefined
  readonly #servers: http.Server[] = []

  async start(): Promise<this> {
    for (const handler of [this.#api, this.#storage]) {
      const server = http.createServer((request, response) => { void handler.call(this, request, response) })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      this.#servers.push(server)
    }
    return this
  }
  async stop(): Promise<void> {
    for (const server of this.#servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  }
  #port(index: number): number { return (this.#servers[index]!.address() as AddressInfo).port }
  get port(): number { return this.#port(0) }
  get storagePort(): number { return this.#port(1) }

  addDeepBox(name: string): string { const deepBoxNodeId = randomUUID(); this.deepBoxes.push({ deepBoxNodeId, name }); return deepBoxNodeId }
  addBox(deepBox: string, name: string, policy: Policy = { canListQueue: true, canAddQueue: true, canListFilesRoot: true, canAddFilesRoot: true, canAccessTrash: true }): Box {
    const root = (kind: string) => this.add(undefined, kind, true, { mimeType: `application/vnd.deepbox-system.${kind}` })
    const box: Box = { deepBox, id: randomUUID(), name, policy, roots: { queue: root('queue'), files: root('files'), trash: root('trash') } }
    this.boxes.push(box)
    return box
  }
  add(parent: string | undefined, name: string, folder: boolean, extra: Partial<Node> = {}): Node {
    const now = new Date().toISOString()
    const node: Node = {
      nodeId: randomUUID(), parent, name, folder, mimeType: folder ? 'application/vnd.deepbox.folder' : 'application/octet-stream', data: Buffer.alloc(0),
      created: now, modified: now, policy: { ...ALLOWED }, hidden: false, ...extra,
    }
    this.nodes.set(node.nodeId, node)
    return node
  }
  children(id: string): Node[] { return [...this.nodes.values()].filter(n => n.parent === id).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) }
  named(id: string, name: string): Node[] { return this.children(id).filter(n => n.name === name) }
  requests(...ids: string[]): Call[] { return this.calls.filter(c => ids.includes(c.id)) }

  #json(node: Node): Record<string, unknown> {
    const user = { displayName: 'Alice', initials: 'A', subjectType: 'user' }
    return {
      nodeId: node.nodeId, name: node.name, displayName: node.name, mimeType: node.mimeType, type: node.folder ? 'folder' : 'file', ownerUser: user,
      created: { time: node.created, user }, modified: { time: node.modified, user }, ...(node.deletedFrom && { deleted: { time: node.modified, user } }),
      ...(!node.folder && { size: node.data.length }), policy: node.policy, hidden: node.hidden, tags: [],
    }
  }
  #segments(node: Node): Record<string, unknown>[] {
    const parent = node.parent === undefined ? undefined : this.nodes.get(node.parent)
    return [...(parent ? this.#segments(parent) : [{ nodeId: this.boxes.find(b => Object.values(b.roots).includes(node))?.id }]), { nodeId: node.nodeId, name: node.name, displayName: node.name, mimeType: node.mimeType, type: 'folder', policy: node.policy }]
  }
  #node(id: string, right?: string): Node {
    const node = this.nodes.get(id)
    if (!node) throw new Refused(404, 'Resource not found')
    if (right && !node.policy[right]) throw new Refused(403, 'Insufficient permissions to access the resource')
    return node
  }
  #box(call: Call, right?: string): Box {
    const box = this.boxes.find(b => b.id === call.ids.boxNodeId && b.deepBox === call.ids.deepBoxNodeId)
    if (!box) throw new Refused(404, 'Resource not found')
    if (right && !box.policy[right]) throw new Refused(403, 'Insufficient permissions to access the resource')
    return box
  }
  rootOf(node: Node): Node { return node.parent === undefined ? node : this.rootOf(this.nodes.get(node.parent)!) }

  async #api(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url!, 'http://localhost')
    const send = (status: number, value?: unknown) => {
      if (value === undefined) return void response.writeHead(status, { 'content-length': 0 }).end()
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    }
    try {
      const body = await readAll(request)
      const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
      if (token === undefined || !this.tokens.has(token)) throw new Refused(401, '', { timestamp: '', status: 401, error: 'Unauthorized', path: url.pathname })
      const call = this.#validate(request, url, body)
      this.calls.push(call)
      const status = this.before?.(call)
      if (status !== undefined) throw new Refused(status, `Status ${status}`)
      const operation = OPERATIONS.find(o => o.id === call.id)!
      const result = this.#run(call)
      if (this.drop?.(call)) return void response.destroy()
      send(operation.status, result)
    } catch (e) {
      if (!(e instanceof Refused)) { response.destroy(); return }
      if (e.status === 418) this.violations.push(`${request.method} ${request.url}: ${e.message}`)
      send(e.status, e.body ?? { timestamp: '2025-05-21T15:48:30.000+00:00', status: e.status, error: 'Error', message: e.message })
    }
  }

  /** Compares a request with the API description. Status 418 marks a mistake of the client. */
  #validate(request: http.IncomingMessage, url: URL, body: Buffer): Call {
    const operation = OPERATIONS.find(o => o.method === request.method && o.pattern.test(url.pathname))
    if (!operation) throw new Refused(418, 'Unknown operation')
    const query = Object.fromEntries(url.searchParams)
    for (const name of Object.keys(query)) if (!operation.query.includes(name)) throw new Refused(418, `Unknown parameter ${name}`)
    const values = operation.pattern.exec(url.pathname)!.slice(1)
    const call: Call = { id: operation.id, method: operation.method, path: url.pathname, query, ids: Object.fromEntries(operation.names.map((n, i) => [n, values[i]!])), headers: request.headers }
    const type = request.headers['content-type'] ?? ''
    if (!operation.body) { if (body.length) throw new Refused(418, 'Unexpected body'); return call }
    const list = 'array' in operation.body
    const schema = 'array' in operation.body ? operation.body.array : operation.body
    if (operation.content === 'multipart/form-data' || FORMS.has(operation.id)) {
      call.form = parseForm(type, body)
      if (!schema.properties.includes(call.form.field)) throw new Refused(418, `Unknown form field ${call.form.field}`)
      return call
    }
    if (!type.startsWith('application/json')) throw new Refused(418, `Unexpected content type ${type}`)
    call.json = JSON.parse(body.toString('utf8'))
    if (Array.isArray(call.json) !== list) throw new Refused(418, 'Unexpected kind of body')
    for (const entry of list ? call.json as object[] : [call.json as object]) {
      for (const name of Object.keys(entry)) if (!schema.properties.includes(name)) throw new Refused(418, `Unknown property ${name}`)
      for (const name of schema.required) if (!(name in entry)) throw new Refused(418, `Missing property ${name}`)
    }
    return call
  }

  #run(call: Call): unknown {
    const { id, ids, query, json, form } = call
    const page = <T>(entries: T[], maximum = 300): { entries: T[]; pagination: object } => {
      const [offset, limit] = [Number(query.offset ?? 0), Number(query.limit ?? 50)]
      if (limit > maximum || limit < 0 || offset < 0) throw new Refused(418, 'Invalid page')
      const used = Math.min(limit, this.maxLimit)
      return { entries: entries.slice(offset, offset + used), pagination: { offset, limit: used } }
    }
    const content = (folder: Node) => {
      if (!folder.folder) throw new Refused(400, 'Not a folder')
      const { entries, pagination } = page(this.children(folder.nodeId).filter(n => !n.hidden || query.includeHidden === 'true'))
      return { nodes: entries.map(n => this.#json(n)), pagination, path: { segments: this.#segments(folder) } }
    }
    const store = (parent: Node) => {
      // Names are not unique in DeepBox: every upload creates a new node.
      if (form!.field !== 'files') throw new Refused(418, 'Wrong form field')
      return [this.#json(this.add(parent.nodeId, form!.filename, false, { data: form!.data, mimeType: form!.contentType }))]
    }
    const target = (): Node => {
      const parent = this.#node(String(json.targetParentNodeId), 'canAddChildren')
      if (!parent.folder) throw new Refused(400, 'Not a folder')
      return parent
    }
    const remove = (node: Node): void => { for (const child of this.children(node.nodeId)) remove(child); this.nodes.delete(node.nodeId) }
    const node = () => {
      const n = this.#node(ids.nodeId!)
      if (n.parent === undefined) throw new Refused(418, 'Change of a base folder')
      return n
    }
    switch (id) {
      case 'listDeepBoxes': { const { entries, pagination } = page(this.deepBoxes); return { deepBoxes: entries, pagination } }
      case 'listBoxes': {
        const { entries, pagination } = page(this.boxes.filter(b => b.deepBox === ids.deepBoxNodeId))
        return { boxes: entries.map(b => ({ deepBoxNodeId: b.deepBox, boxNodeId: b.id, name: b.name, boxPolicy: b.policy, companyId: randomUUID(), roots: { r1: b.roots.queue.nodeId, r2: b.roots.files.nodeId, r3: b.roots.trash.nodeId } })), pagination }
      }
      case 'listQueue': return content(this.#box(call, 'canListQueue').roots.queue)
      case 'listFiles': return content(this.#box(call, 'canListFilesRoot').roots.files)
      case 'listTrash': return content(this.#box(call, 'canAccessTrash').roots.trash)
      case 'listFiles_1': case 'listTrash_1': {
        const box = this.#box(call)
        const folder = this.#node(ids.nodeId!, 'canListChildren')
        if (this.rootOf(folder) !== box.roots[id === 'listFiles_1' ? 'files' : 'trash']) throw new Refused(404, 'Resource not found')
        return content(folder)
      }
      case 'listNodeContent': return content(this.#node(ids.nodeId!, 'canListChildren'))
      case 'addQueue': return store(this.#box(call, 'canAddQueue').roots.queue)
      case 'addContent': return store(this.#box(call, 'canAddFilesRoot').roots.files)
      case 'addContent_1': return store(this.#node(ids.nodeId!, 'canAddChildren'))
      case 'addFolders': case 'addFolders_1': {
        const parent = id === 'addFolders' ? this.#node(ids.nodeId!, 'canAddChildren') : this.#box(call, 'canAddFilesRoot').roots.files
        return (json as { name: string }[]).map(f => ({ node: this.#json(this.add(parent.nodeId, f.name, true)), children: [] }))
      }
      case 'getNodeInfo': {
        const n = this.#node(ids.nodeId!, 'canReadNodeInfo')
        return { deepBoxNodeId: randomUUID(), boxNodeId: randomUUID(), node: this.#json(n), path: { segments: this.#segments(n) }, inheritedAccessDatas: {} }
      }
      case 'updateNode': {
        const n = node()
        const { name, createdTime, modifiedTime } = json as Record<string, string | undefined>
        if (name !== undefined && !n.policy.canRename) throw new Refused(403, 'Insufficient permissions')
        if ((createdTime || modifiedTime) && !n.policy.canWriteSystemMetadata) throw new Refused(403, 'Insufficient permissions')
        Object.assign(n, { ...(name !== undefined && { name }), ...(createdTime && { created: createdTime }), ...(modifiedTime && { modified: modifiedTime }) })
        return undefined
      }
      case 'replaceCurrentRevision': {
        const n = this.#node(ids.nodeId!, 'canRevision')
        if (n.folder) throw new Refused(400, 'Not a file')
        Object.assign(n, { data: form!.data, modified: new Date().toISOString() })
        return this.#json(n)
      }
      case 'deletePurgeNode': {
        const n = node()
        const purge = query.purge === 'true'
        if (!n.policy[purge ? 'canPurge' : 'canDelete']) throw new Refused(403, 'Insufficient permissions')
        if (purge) return void remove(n)
        if (n.deletedFrom) throw new Refused(400, 'Deleted already')
        n.deletedFrom = n.parent!
        n.parent = this.boxes.find(b => Object.values(b.roots).includes(this.rootOf(n)))!.roots.trash.nodeId
        return undefined
      }
      case 'revertNode': {
        const n = this.#node(ids.nodeId!, 'canRevert')
        if (!n.deletedFrom) throw new Refused(400, 'Not deleted')
        n.parent = n.deletedFrom
        delete n.deletedFrom
        return { segments: this.#segments(n) }
      }
      case 'moveNode': {
        const n = node()
        const parent = target()
        const boxOf = (x: Node) => this.boxes.find(b => Object.values(b.roots).includes(this.rootOf(x)))!
        const [from, to] = [boxOf(n), boxOf(parent)]
        if (n.folder && from.deepBox !== to.deepBox) throw new Refused(400, 'Folders cannot be moved to a different deepbox')
        const trash = this.rootOf(parent) === to.roots.trash
        const right = n.deletedFrom ? 'canRevert' : trash ? 'canDelete' : from === to ? 'canMoveWithinBox' : 'canMoveOutOfBox'
        if (!n.policy[right]) throw new Refused(403, 'Insufficient permissions')
        if (trash) n.deletedFrom = n.parent!
        else delete n.deletedFrom
        n.parent = parent.nodeId
        return undefined
      }
      case 'copyNode': {
        const n = node()
        if (n.folder) throw new Refused(400, 'Only files can be copied')
        return this.#json(this.add(target().nodeId, n.name, false, { data: n.data, mimeType: n.mimeType }))
      }
      case 'downloadUrl': {
        const n = this.#node(ids.nodeId!, 'canDirectDownload')
        if (n.folder) throw new Refused(400, 'Only for files')
        if (this.infected.has(n.nodeId)) throw new Refused(400, '', { level: 'error', messageId: 'avScan.virusFound', context: n.name, info: null })
        return this.#sign(n)
      }
      case 'requestDownload': {
        const [nodeId = ''] = json.nodes as string[]
        this.#node(nodeId, 'canDownload')
        const downloadId = randomUUID()
        this.downloads.set(downloadId, { nodeId, polls: 0 })
        return { downloadId, status: 'queued', progress: 0, logEntries: [] }
      }
      case 'downloadStatus': {
        const download = this.downloads.get(ids.downloadId!)
        if (!download) throw new Refused(404, 'Resource not found')
        const downloadId = ids.downloadId!
        if (download.polls++ === 0) return { downloadId, status: 'in-progress', progress: 50, logEntries: [] }
        if (this.infected.has(download.nodeId)) return { downloadId, status: 'ready-with-issues', logEntries: [{ level: 'error', messageId: 'avScan.virusFound' }] }
        if (this.issue) return { downloadId, status: 'ready-with-issues', logEntries: [this.issue] }
        return { downloadId, status: 'ready', progress: 100, downloadUrl: this.#sign(this.#node(download.nodeId)), logEntries: [] }
      }
      case 'createAddress': {
        const n = this.#node(ids.nodeId!)
        if (!n.folder) throw new Refused(400, 'Unsupported node type')
        return {
          addressId: randomUUID(), emailAvailable: json.emailAvailable, frontendAvailable: json.frontendAvailable, nodeDisplayName: n.name, nodeMimeType: n.mimeType,
          created: { time: n.created }, validUntil: json.validUntil ?? null, ...(json.frontendAvailable && { addressFrontendUrl: `https://drop.deepbox.test/${n.nodeId}` }),
        }
      }
      default: throw new Refused(418, `Not simulated: ${id}`)
    }
  }

  #sign(node: Node): string {
    const key = randomUUID()
    this.signed.set(key, node.nodeId)
    return `${this.storageOrigin ?? `http://127.0.0.1:${this.storagePort}`}/bucket/${key}?X-Signature=${key}`
  }
  async #storage(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (request.headers.authorization !== undefined) this.violations.push('Access token sent to the storage')
    const data = this.nodes.get(this.signed.get(/^\/bucket\/([^?]+)/.exec(request.url!)?.[1] ?? '') ?? '')?.data
    if (!data) return void response.writeHead(403).end()
    const range = this.ignoreRange ? undefined : /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    if (!range) return void response.writeHead(200, { 'content-length': data.length }).end(data)
    const from = Number(range[1])
    if (from >= data.length) return void response.writeHead(416, { 'content-length': 0 }).end()
    const to = Math.min(range[2] ? Number(range[2]) : Infinity, data.length - 1)
    response.writeHead(206, { 'content-length': to - from + 1, 'content-range': `bytes ${from}-${to}/${data.length}` }).end(data.subarray(from, to + 1))
  }
}

/** RFC 7578 with one part. The name is taken literally, except for the escapes that browsers use. */
function parseForm(type: string, body: Buffer): Form {
  const boundary = /^multipart\/form-data; boundary=(\S+)$/.exec(type)?.[1]
  if (!boundary) throw new Refused(418, `Unexpected content type ${type}`)
  const start = `--${boundary}\r\n`, end = `\r\n--${boundary}--\r\n`
  const split = body.indexOf('\r\n\r\n')
  if (body.subarray(0, start.length).toString() !== start || body.subarray(-end.length).toString() !== end || split < 0) throw new Refused(400, 'Malformed form')
  const head = body.subarray(start.length, split).toString('utf8')
  const match = /^Content-Disposition: form-data; name="([^"]+)"; filename="([^"\r\n]*)"\r\nContent-Type: ([^\r\n]+)$/.exec(head)
  if (!match) throw new Refused(418, `Unexpected part header ${head}`)
  return { field: match[1]!, filename: match[2]!, contentType: match[3]!, data: body.subarray(split + 4, body.length - end.length) }
}
