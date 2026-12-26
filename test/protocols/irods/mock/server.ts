import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import tls from 'node:tls'
import type { CodecOptions, Struct } from './codec.ts'
import { decode, encode, keywords } from './codec.ts'
import { select } from './query.ts'
import type { DataObject, Replica, User } from './store.ts'
import { ACCESS, checksumOf, nameOf, now, parentOf, RESOURCES, Status, Store } from './store.ts'

export interface MockOptions {
  version?: string
  zone?: string
  policy?: 'CS_NEG_REQUIRE' | 'CS_NEG_DONT_CARE' | 'CS_NEG_REFUSE'
  tls?: { key: string; cert: string }
  /** Accept the liberties of the official Python client. */
  lenient?: boolean
  /** Hide catalog entries without read permission. */
  strictAccess?: boolean
  /** Script of the PAM stack for `pam_interactive`. */
  dialog?: DialogStep[]
  /** Refuse to share replicas, like another server behind a load balancer. */
  unknownTokens?: boolean
  /** Changes what the server answers. */
  tamper?: (api: string, reply: Reply) => Reply
}
/** `expect` is the answer the step wants, `state` what the client must have stored by then. */
export interface DialogStep { operation: string; message?: Record<string, unknown>; expect?: string; state?: unknown }

/** `created` replicas have the expected `size`; `written` is -1 before the first byte. */
interface Descriptor { path: string; object: DataObject; replica: Replica; writable: boolean; position: number; shared: boolean; created: boolean; written: number; size: number; keywords: Record<string, string> }
export interface Reply { code?: number; struct?: string; body?: Struct; stream?: Buffer }
type Handler = (peer: Peer, input: Struct, stream: Buffer) => Reply | Promise<Reply>

/** Behaves like an iRODS server as far as its public documentation and headers describe it. */
export class MockIrods {
  readonly store: Store
  readonly options: MockOptions
  readonly version: number[]
  readonly peers = new Set<Peer>()
  /** Violations of the protocol; every test expects none. */
  readonly violations: string[] = []
  /** Names of all API calls. */
  readonly calls: string[] = []
  /** Startup packs. */
  readonly logins: Struct[] = []
  /** Issued by PAM, with expiry in epoch seconds. */
  readonly tokens = new Map<string, { user: User; expires: number }>()
  /** Runs before a call is processed. */
  before: ((api: string, input: Struct) => void | Promise<void>) | undefined
  readonly #server: net.Server

  constructor(options: MockOptions = {}) {
    this.options = options
    this.version = (options.version ?? '4.3.2').split('.').map(Number)
    this.store = new Store(options.zone ?? 'tempZone')
    this.store.addUser('alice', { password: 'secret', pam: 'p;a=s\\s word' })
    this.store.addUser('bob', { password: 'bob' })
    this.store.addUser('carol', { password: 'carol', zone: 'otherZone' })
    this.store.addUser('anonymous', { password: '' })
    this.#server = net.createServer(socket => {
      const peer = new Peer(this, socket)
      this.peers.add(peer)
      peer.run().finally(() => this.peers.delete(peer))
    })
  }

  async start(): Promise<this> { this.#server.listen(0, '127.0.0.1'); await once(this.#server, 'listening'); return this }
  get port(): number { return (this.#server.address() as net.AddressInfo).port }
  async stop(): Promise<void> {
    for (const p of this.peers) p.destroy()
    this.#server.close()
    await once(this.#server, 'close')
  }

  atLeast(...wanted: number[]): boolean {
    for (const [i, n] of wanted.entries()) if (this.version[i] !== n) return this.version[i]! > n
    return true
  }
  get descriptors(): Descriptor[] { return [...this.peers].flatMap(p => [...p.descriptors.values()]) }
  get statements(): number { return [...this.peers].reduce((n, p) => n + p.statements.size, 0) }
  file(path: string): Buffer | undefined { const r = this.store.objects.get(path)?.replicas[0]; return r?.content.subarray(0, r.size) }
}

export class Peer {
  readonly server: MockIrods
  readonly descriptors = new Map<number, Descriptor>()
  readonly statements = new Map<number, string[][]>()
  user: User | undefined
  authenticated = false
  secure = false
  challenge = ''
  dialog = 0
  #socket!: net.Socket
  #codec: CodecOptions = {}
  #chunks: Buffer[] = []
  #buffered = 0
  #ended = false
  #wake: () => void = () => undefined

  constructor(server: MockIrods, socket: net.Socket) {
    this.server = server
    this.#listen(socket)
  }

  destroy(): void { this.#socket.destroy() }

  async run(): Promise<void> {
    try {
      if (await this.#start()) await this.#serve()
      // Close politely: over TLS the client expects a closing alert.
      this.#socket.end()
      while (!this.#ended) await new Promise<void>(resolve => { this.#wake = resolve })
    } catch (e) {
      if (!(e instanceof Disconnected)) this.server.violations.push(String(e instanceof Error ? e.message : e))
    } finally {
      for (const fd of [...this.descriptors.keys()]) abandon(this, fd)
      this.destroy()
    }
  }

  async #start(): Promise<boolean> {
    const { options, version, logins } = this.server
    const hello = await this.#receive()
    if (hello.type !== 'RODS_CONNECT') throw new Error(`expected RODS_CONNECT, got ${hello.type}`)
    const pack = decode('StartupPack_PI', hello.body, { lenient: true })
    logins.push(pack)
    if (pack.irodsProt !== 1) throw new Error('only the XML protocol is simulated')
    const peerVersion = String(pack.relVersion).replace('rods', '').split('.').map(Number)
    const modern = (v: number[]) => v[0]! > 4 || v[1]! > 2 || (v[1] === 2 && v[2]! >= 9)
    this.#codec = { legacyQuotes: !modern(version) || !modern(peerVersion), lenient: options.lenient ?? false }
    this.user = this.server.store.users.find(u => u.name === pack.proxyUser && u.zone === pack.proxyRcatZone && u.type !== 'rodsgroup')
    if (String(pack.option).includes('request_server_negotiation')) {
      this.#send('RODS_CS_NEG_T', 0, encode('CS_NEG_PI', { status: 1, result: options.policy ?? 'CS_NEG_DONT_CARE' }))
      const answer = await this.#receive()
      if (answer.type !== 'RODS_CS_NEG_T') throw new Error(`expected RODS_CS_NEG_T, got ${answer.type}`)
      const { status, result } = decode('CS_NEG_PI', answer.body)
      if (status !== 1) return false
      const agreed = /^cs_neg_result_kw=(CS_NEG_USE_SSL|CS_NEG_USE_TCP);$/.exec(result)?.[1]
      if (!agreed) throw new Error(`invalid negotiation result ${result}`)
      const encrypted = agreed === 'CS_NEG_USE_SSL'
      if (options.policy === (encrypted ? 'CS_NEG_REFUSE' : 'CS_NEG_REQUIRE')) throw new Error(`client chose ${agreed} against ${options.policy}`)
      this.#sendVersion(0)
      if (encrypted) await this.#secure()
      return true
    }
    if (options.policy === 'CS_NEG_REQUIRE') { this.#sendVersion(-1815000); return false }
    this.#sendVersion(0)
    return true
  }

  #sendVersion(status: number): void {
    this.#send('RODS_VERSION', 0, encode('Version_PI', { status, relVersion: `rods${this.server.version.join('.')}`, apiVersion: 'd', reconnPort: 0, reconnAddr: '', cookie: 400 }))
  }

  async #secure(): Promise<void> {
    const { tls: certificate } = this.server.options
    if (!certificate) { this.destroy(); throw new Disconnected() }
    this.#socket.removeAllListeners('readable')
    this.#listen(new tls.TLSSocket(this.#socket, { isServer: true, ...certificate }))
    const parameters = await this.#receive(true)
    if (parameters.type !== 'AES-256-CBC' || parameters.lengths.join() !== '32,8,16') throw new Error(`invalid encryption parameters ${parameters.type} ${parameters.lengths}`)
    const secret = await this.#receive()
    if (secret.type !== 'SHARED_SECRET' || secret.lengths.join() !== '32,0,0') throw new Error('invalid shared secret')
    this.secure = true
  }

  async #serve(): Promise<void> {
    for (;;) {
      const message = await this.#receive()
      if (message.type === 'RODS_DISCONNECT') return
      if (message.type !== 'RODS_API_REQ') throw new Error(`unexpected ${message.type}`)
      const api = APIS[message.info]
      this.server.calls.push(api?.name ?? String(message.info))
      try {
        if (!api) throw new Status(-12000)
        if (!api.open && !this.authenticated) throw new Status(-13000)
        const input = api.input ? decode(api.input, message.body, this.#codec) : {}
        if (!api.input && message.body) throw new Error(`${api.name} takes no input`)
        await this.server.before?.(api.name, input)
        const answer = await api.run(this, input, message.stream)
        const reply = this.server.options.tamper?.(api.name, answer) ?? answer
        this.#send('RODS_API_REPLY', reply.code ?? 0, reply.struct ? encode(reply.struct, reply.body ?? {}, this.#codec) : '', reply.stream)
      } catch (e) {
        if (e instanceof Disconnected) throw e
        const code = e instanceof Status ? e.code : -130000
        if (!(e instanceof Status)) this.server.violations.push(`${api?.name}: ${e instanceof Error ? e.message : String(e)}`)
        const detail = e instanceof Status && e.message !== String(e.code) ? encode('RError_PI', { count: 1, RErrMsg_PI: [{ status: code, msg: e.message }] }, this.#codec) : ''
        this.#send('RODS_API_REPLY', code, '', undefined, detail)
      }
    }
  }

  async #receive(headerOnly = false): Promise<{ type: string; info: number; body: string; stream: Buffer; lengths: number[] }> {
    const length = (await this.#read(4)).readInt32BE()
    if (length <= 0 || length > 1088) throw new Error(`invalid header length ${length}`)
    const h = decode('MsgHeader_PI', (await this.#read(length)).toString())
    const lengths = [h.msgLen, h.errorLen, h.bsLen]
    if (headerOnly) return { type: h.type, info: h.intInfo, body: '', stream: Buffer.alloc(0), lengths }
    const body = await this.#read(h.msgLen)
    await this.#read(h.errorLen)
    return { type: h.type, info: h.intInfo, body: h.type === 'SHARED_SECRET' ? '' : body.toString(), stream: await this.#read(h.bsLen), lengths }
  }

  async #read(size: number): Promise<Buffer> {
    while (this.#buffered < size) {
      if (this.#ended) throw new Disconnected()
      await new Promise<void>(resolve => { this.#wake = resolve })
    }
    const all = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks)
    this.#chunks = all.length > size ? [all.subarray(size)] : []
    this.#buffered -= size
    return all.subarray(0, size)
  }

  /** One listener for the lifetime of the socket: adding one while a partial message is buffered fires at once, forever. */
  #listen(socket: net.Socket): void {
    this.#socket = socket
    const ended = () => { if (this.#socket === socket) { this.#ended = true; this.#wake() } }
    socket.on('error', () => undefined).on('end', ended).on('close', ended).on('readable', () => {
      if (this.#socket !== socket) return
      for (let chunk = socket.read() as Buffer | null; chunk; chunk = socket.read() as Buffer | null) { this.#chunks.push(chunk); this.#buffered += chunk.length }
      this.#wake()
    })
  }

  #send(type: string, info: number, body = '', stream: Buffer = Buffer.alloc(0), error = ''): void {
    const header = Buffer.from(encode('MsgHeader_PI', { type, msgLen: Buffer.byteLength(body), errorLen: Buffer.byteLength(error), bsLen: stream.length, intInfo: info }))
    const length = Buffer.alloc(4)
    length.writeInt32BE(header.length)
    this.#socket.write(Buffer.concat([length, header, Buffer.from(body), Buffer.from(error), stream]))
  }

  /** Progress of a recursive removal, which the client has to acknowledge. */
  async progress(path: string, count: number): Promise<void> {
    this.#send('RODS_API_REPLY', 99999996, encode('CollOprStat_PI', { filesCnt: count, totalFileCnt: 0, bytesWritten: 0, lastObjPath: path }))
    if ((await this.#read(4)).readInt32BE() !== 99999997) throw new Error('progress was not acknowledged')
  }
}

class Disconnected extends Error {}

// ---- authentication

function respond(challenge: string, password: string): string {
  const input = Buffer.concat([Buffer.from(challenge), Buffer.from(password)], 64 + 50)
  return Buffer.from([...createHash('md5').update(input).digest()].map(b => b === 0 ? 1 : b)).toString('base64')
}

function verify(peer: Peer, response: string): void {
  const { user, server } = peer
  if (!user) throw new Status(-827000)
  if (!peer.challenge) throw new Error('response without challenge')
  const tokens = [...server.tokens].filter(([, t]) => t.user === user)
  const token = tokens.find(([password]) => respond(peer.challenge, password) === response)?.[1]
  if (token && token.expires < now()) throw new Status(-840000)
  if (!token && respond(peer.challenge, user.password ?? '') !== response) throw new Status(-826000)
  peer.challenge = ''
  peer.authenticated = true
}

function issue(peer: Peer, password: string, hours = 0): string {
  if (!peer.secure) throw new Status(-2103000)
  if (!peer.user) throw new Status(-827000)
  if (peer.user.pam === undefined || peer.user.pam !== password) throw new Status(-993000)
  return token(peer, hours)
}
function token(peer: Peer, hours = 0): string {
  const value = randomBytes(16).toString('hex')
  peer.server.tokens.set(value, { user: peer.user!, expires: now() + (hours * 3600 || 121) })
  return value
}

function challenge(peer: Peer): string { return peer.challenge = randomBytes(32).toString('hex') }

function authenticate(peer: Peer, request: Struct): Struct {
  if (!peer.server.atLeast(4, 3, 0)) throw new Status(-12000)
  if (request.user_name !== peer.user?.name || request.zone_name !== peer.user?.zone) throw new Status(-827000)
  const step = `${request.scheme}/${request.next_operation}`
  switch (step) {
    case 'native/auth_agent_auth_request': return { ...request, request_result: challenge(peer) }
    case 'native/auth_agent_auth_response': verify(peer, request.digest); return request
    case 'pam_password/auth_agent_auth_request': return { ...request, request_result: issue(peer, request.a_pw, Number(request.a_ttl ?? 0)) }
    case 'pam_interactive/auth_agent_auth_request':
      if (!peer.secure) throw new Status(-169000)
      peer.dialog = 0
      return request
    case 'pam_interactive/auth_agent_auth_response': {
      const steps = peer.server.options.dialog ?? []
      const previous = steps[peer.dialog - 1]
      if (previous?.expect !== undefined && request.resp !== previous.expect) return { ...request, next_operation: 'not_authenticated' }
      const next = steps[peer.dialog++]
      if (next?.state && JSON.stringify(next.state) !== JSON.stringify(request.pstate)) throw new Error(`unexpected state ${JSON.stringify(request.pstate)}`)
      if (!next) return { ...request, next_operation: 'authenticated', request_result: token(peer) }
      return { ...request, next_operation: next.operation, msg: next.message ?? {} }
    }
  }
  throw new Error(`unknown authentication step ${step}`)
}

// ---- files

const GOOD = 1

function openObject(peer: Peer, input: Struct): Reply {
  const { store, options } = peer.server
  const user = peer.user!
  const path = input.objPath as string
  const kv = keywords(input)
  const writable = (input.openFlags & 3) !== 0
  const create = (input.openFlags & 64) !== 0
  const truncate = (input.openFlags & 512) !== 0
  if (truncate && !writable) throw new Status(-404000)
  if (kv.destRescName && !RESOURCES.includes(kv.destRescName)) throw new Status(-78000)
  if (store.collections.has(path)) throw new Status(create ? -833000 : -358000)
  let object = store.objects.get(path)
  if (!object) {
    if (!create) throw new Status(-358000, `Data object or replica does not exist [error_code=-808000, path=${path}].`)
    const parent = store.collections.get(parentOf(path))
    if (!parent) throw new Status(-814000)
    store.require(parent, user, 'create_object')
    object = store.addObject(path, user)
  } else store.require(object, user, writable ? 'modify_object' : 'read_object')

  const sharing = kv.replicaToken !== undefined
  const modern = peer.server.atLeast(4, 2, 9)
  const { replicas } = object
  let replica: Replica | undefined
  if (sharing) {
    if (truncate) throw new Error('additional descriptor truncates')
    replica = replicas.find(r => r.status === 2 && r.token === kv.replicaToken && r.resource === kv.resc_hier)
    if (!replica || options.unknownTokens) throw new Status(-405000)
  } else {
    // Replicas that are locked or being written get no vote when the server chooses one.
    if (replicas.some(r => r.status > GOOD)) throw new Status(replicas.some(r => r.status <= GOOD) ? -406000 : -1803000)
    replica = kv.destRescName && create ? replicas.find(r => r.resource === kv.destRescName) : replicas.find(r => r.status === GOOD) ?? replicas[0]
  }
  const created = !replica
  replica ??= { number: replicas.length, resource: kv.destRescName ?? RESOURCES[0]!, status: GOOD, checksum: '', modified: now(), created: now(), content: Buffer.alloc(0), size: 0, stored: 0 }
  if (created) replicas.push(replica)
  if (writable && !sharing) {
    if (modern) {
      for (const r of replicas) { r.before = r === replica && created ? 0 : r.status; r.status = r === replica ? 2 : 4 }
      replica.token = randomBytes(12).toString('hex')
    }
    // The catalog reflects the truncation at once.
    if (truncate) Object.assign(replica, { size: 0, stored: 0, checksum: modern ? '' : replica.checksum })
  }
  let fd = 3
  while (peer.descriptors.has(fd)) fd++
  // The expected size only counts for new replicas.
  peer.descriptors.set(fd, { path, object, replica, writable, position: 0, shared: sharing, created, written: -1, size: created ? input.dataSize : truncate ? 0 : -1, keywords: kv })
  return { code: fd }
}

function descriptor(peer: Peer, fd: number): Descriptor {
  const d = peer.descriptors.get(fd)
  if (!d) throw new Status(-19000)
  return d
}

function write(d: Descriptor, data: Buffer): void {
  const { replica } = d
  const end = d.position + data.length
  if (end > replica.content.length) { const larger = Buffer.alloc(Math.max(end, replica.content.length * 2)); replica.content.copy(larger, 0, 0, replica.stored); replica.content = larger }
  if (d.position > replica.stored) replica.content.fill(0, replica.stored, d.position)
  data.copy(replica.content, d.position)
  d.position = end
  d.written = Math.max(d.written, 0) + data.length
  replica.stored = Math.max(replica.stored, end)
}

/** Unlocks the object. The other replicas become stale, or what they were before. */
function publish({ object, replica }: Descriptor, status: number, others: 'stale' | 'restored'): void {
  for (const r of object.replicas) {
    if (r !== replica) r.status = others === 'stale' ? 0 : r.before ?? r.status
    delete r.before
  }
  delete replica.token
  Object.assign(replica, { status, size: replica.stored })
}

/**
 * `DATA_OBJ_CLOSE` after `rsDataObjClose.cpp`: declares the replica to be good. Only the expected size of new replicas and a
 * checksum from the client can prevent that.
 */
function closeDescriptor(peer: Peer, fd: number): Reply {
  const d = descriptor(peer, fd)
  const { replica } = d
  peer.descriptors.delete(fd)
  if (!d.writable) return {}
  if (peer.server.descriptors.some(o => o !== d && o.replica === replica && o.writable)) peer.server.violations.push(`${d.path} was finalized while other descriptors are open`)
  if (!peer.server.atLeast(4, 2, 9)) return closeOld(d)
  replica.checksum = ''
  if (d.size > 0 && d.size !== replica.stored) { publish(d, 0, 'restored'); return { code: replica.stored } }
  const wanted = d.keywords.verifyChksum ?? d.keywords.regChksum
  if (wanted !== undefined) {
    replica.checksum = checksumOf(replica.content.subarray(0, replica.stored), wanted || undefined)
    if (d.keywords.verifyChksum && replica.checksum !== wanted) { publish(d, 0, 'restored'); throw new Status(-314000) }
  }
  if (d.created || d.written > 0) { replica.modified = now(); publish(d, GOOD, 'stale') }
  else publish(d, replica.before ?? GOOD, 'restored')
  return {}
}

/** Versions before 4.2.9 have no locks, and know the size and checksum only after a regular close. */
function closeOld(d: Descriptor): Reply {
  const { replica, object } = d
  if (d.written < 0) return {}
  if (d.size > 0 && d.size !== replica.stored) throw new Status(-27000)
  const content = replica.content.subarray(0, replica.stored)
  const { verifyChksum, regChksum } = d.keywords
  // A registered checksum is replaced, and the one of the client is not looked at.
  if (replica.checksum) replica.checksum = checksumOf(content, verifyChksum || undefined)
  else if (verifyChksum || regChksum !== undefined) {
    const checksum = checksumOf(content, verifyChksum || regChksum || undefined)
    if (verifyChksum && checksum !== verifyChksum) throw new Status(-314000)
    replica.checksum = checksum
  }
  for (const other of object.replicas) other.status = other === replica ? GOOD : 0
  Object.assign(replica, { size: replica.stored, modified: now() })
  return {}
}

/** What an agent does with descriptors when its client is gone (`close_all_l1_descriptors`): nobody knows whether the file is complete. */
function abandon(peer: Peer, fd: number): void {
  const d = descriptor(peer, fd)
  peer.descriptors.delete(fd)
  if (!d.writable || !peer.server.atLeast(4, 2, 9)) return
  Object.assign(d.replica, { checksum: '', modified: now() })
  publish(d, 0, 'restored')
}

async function removeCollection(peer: Peer, input: Struct): Promise<Reply> {
  const { store } = peer.server
  const link = store.collections.get(input.collName)
  if (link?.type === 'mountPoint') { link.target = 'emptied'; return {} }
  // Links are resolved first, so that the collection behind them is removed.
  const path = (link?.type === 'linkPoint' ? link.target! : input.collName) as string
  const kv = keywords(input)
  const collection = store.collections.get(path)
  if (!collection) throw new Status(-814000)
  store.require(collection, peer.user!, 'own')
  const { collections, objects } = store.below(path)
  if (kv.recursiveOpr === undefined && collections.length + objects.length) throw new Status(-821000)
  if (parentOf(path) === `/${store.zone}/home` && collections.length + objects.length) throw new Status(-354000)
  if (kv.forceFlag === undefined) { store.toTrash(path, peer.user!); return {} }
  let count = 0
  for (const [p] of objects) { store.objects.delete(p); if (++count % 10 === 0) await peer.progress(p, 10) }
  for (const c of [collection, ...collections]) store.collections.delete(c.path)
  return {}
}

/** Any replica that is locked or being written makes other changes of the object impossible. */
function requireUnlocked(object: DataObject): void { if (object.replicas.some(r => r.status === 2 || r.status === 4)) throw new Status(-406000) }

/** `rsDataObjRename.cpp`: first the new name in the old collection, then the new collection. The force flag has no effect for these types. */
function rename(peer: Peer, input: Struct): Reply {
  const { store } = peer.server
  const user = peer.user!
  const [source, target] = input.DataObjInp_PI as [Struct, Struct]
  const from = source.objPath as string
  const to = target.objPath as string
  const isFile = source.oprType === 11
  if (source.oprType !== target.oprType || (!isFile && source.oprType !== 12)) throw new Error(`invalid operation ${source.oprType}`)
  if (from === to) throw new Status(-339000)
  const entity = isFile ? store.objects.get(from) : store.collections.get(from)
  if (!entity) throw new Status(isFile ? -808000 : -814000)
  store.require(entity, user, 'own')
  const taken = (path: string) => { const code = store.exists(path); if (code) throw new Status(code) }
  if (nameOf(from) !== nameOf(to)) taken(`${parentOf(from)}/${nameOf(to)}`)
  if (parentOf(from) !== parentOf(to)) {
    const parent = store.collections.get(parentOf(to))
    if (!parent) throw new Status(-814000)
    store.require(parent, user, 'modify_object')
    taken(to)
  }
  if (to.startsWith(`${from}/`)) throw new Status(-837000)
  store.move(from, to)
  return {}
}

function copy(peer: Peer, input: Struct): Reply {
  const { store } = peer.server
  const [source, target] = input.DataObjInp_PI as [Struct, Struct]
  if (source.oprType !== 10 || target.oprType !== 9) throw new Error('invalid copy operation')
  const from = store.objects.get(source.objPath)
  if (!from) throw new Status(-317000)
  store.require(from, peer.user!, 'read_object')
  requireUnlocked(from)
  const kv = keywords(target)
  if (store.collections.has(target.objPath)) throw new Status(-317000)
  const existing = store.objects.get(target.objPath)
  if (existing) {
    if (kv.forceFlag === undefined) throw new Status(-312000)
    if (kv.destRescName && !existing.replicas.some(r => r.resource === kv.destRescName) && peer.server.atLeast(4, 3, 2)) throw new Status(-1803000)
  }
  const parent = store.collections.get(parentOf(target.objPath))
  if (!parent) throw new Status(-814000)
  store.require(parent, peer.user!, 'create_object')
  const object = existing ?? store.addObject(target.objPath, peer.user!)
  const original = from.replicas.find(r => r.status === GOOD) ?? from.replicas[0]!
  const resource = kv.destRescName ?? object.replicas[0]?.resource ?? RESOURCES[0]!
  object.replicas = [
    ...object.replicas.filter(r => r.resource !== resource).map(r => ({ ...r, status: 0 })),
    { ...original, number: object.replicas.length, resource, status: GOOD, modified: now(), created: now(), content: Buffer.from(original.content) },
  ]
  return {}
}

// ---- catalog

function genQuery(peer: Peer, input: Struct): Reply {
  const { server, statements } = peer
  if (input.continueInx > 0) {
    const rest = statements.get(input.continueInx)
    if (!rest) throw new Status(-824000)
    if (input.maxRows <= 0) { statements.delete(input.continueInx); return {} }
    return page(peer, input, input.InxIvalPair_PI.inx, rest, input.continueInx)
  }
  const { columns, rows } = select(server.store, input, { underscores: server.atLeast(4, 3, 0), strictFor: server.options.strictAccess ? peer.user : undefined })
  let id = 1
  while (statements.has(id)) id++
  return page(peer, input, columns, rows, id)
}

function page(peer: Peer, input: Struct, columns: number[], rows: string[][], id: number): Reply {
  peer.statements.delete(id)
  if (!rows.length) throw new Status(-808000)
  const size = Math.min(input.maxRows, 256)
  const current = rows.slice(0, size)
  // The end is only noticed by a read that comes up short, so a full last page is followed by `no rows`.
  const more = current.length === size
  if (more) peer.statements.set(id, rows.slice(size))
  if (peer.statements.size > 50) throw new Status(-860000)
  return {
    struct: 'GenQueryOut_PI',
    body: {
      rowCnt: current.length, attriCnt: columns.length, continueInx: more ? id : 0, totalRowCount: 0,
      SqlResult_PI: columns.map((attriInx, c) => ({ attriInx, reslen: Math.max(...current.map(r => Buffer.byteLength(r[c]!))) + 1, value: current.map(r => r[c]!) })),
    },
  }
}

function modifyAvu(peer: Peer, input: Struct): Reply {
  const { store } = peer.server
  const { arg0: operation, arg1: type, arg2: path, arg3: attribute, arg4: value, arg5: units = '' } = input
  const entity = type === '-d' ? store.objects.get(path) : type === '-C' ? store.collections.get(path) : undefined
  if (!entity) throw new Status(type === '-C' ? -814000 : -817000)
  store.require(entity, peer.user!, 'modify_object')
  if (!attribute || !value) throw new Status(-816000)
  const same = entity.avus.findIndex(a => a.attribute === attribute && a.value === value && a.units === units)
  if (operation === 'add') {
    if (same >= 0) throw new Status(-809000)
    entity.avus.push({ id: store.nextId(), attribute, value, units })
  } else if (operation === 'set') {
    entity.avus = [...entity.avus.filter(a => a.attribute !== attribute), { id: store.nextId(), attribute, value, units }]
  } else if (operation === 'rm') {
    if (same < 0) throw new Status(-819000)
    entity.avus.splice(same, 1)
  } else throw new Status(-816000)
  return {}
}

function modifyAccess(peer: Peer, input: Struct): Reply {
  const { store } = peer.server
  const { path, accessLevel: level, userName, zone } = input
  const collection = store.collections.get(path)
  const entity = collection ?? store.objects.get(path)
  if (!entity) throw new Status(-814000)
  store.require(entity, peer.user!, 'own')
  if (level === 'inherit' || level === 'noinherit') {
    if (!collection) throw new Status(-816000)
    collection.inherit = level === 'inherit'
    return {}
  }
  const name = { read: 'read_object', write: 'modify_object' }[level as string] ?? level
  const simple = ['null', 'read', 'write', 'own'].includes(level)
  if (!(name in ACCESS) || (!simple && !peer.server.atLeast(4, 3, 0))) throw new Status(-816000)
  const user = store.users.find(u => u.name === userName && u.zone === (zone || store.zone))
  if (!user) throw new Status(-827000)
  if (level === 'null') entity.acl.delete(user.id)
  else entity.acl.set(user.id, ACCESS[name]!)
  return {}
}

function touch(peer: Peer, input: Struct): void {
  const { store } = peer.server
  const { logical_path: path, options = {}, ...rest } = input
  const { no_create, replica_number: number, seconds_since_epoch: seconds, ...unknown } = options
  if (Object.keys(rest).length || Object.keys(unknown).length || (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 0))) throw new Status(-130000)
  const collection = store.collections.get(path)
  if (collection) {
    if (number !== undefined) throw new Status(-402000)
    store.require(collection, peer.user!, 'modify_object')
    collection.modified = seconds ?? now()
    return
  }
  const object = store.objects.get(path)
  if (!object) {
    if (no_create) return
    if (number !== undefined) throw new Status(-358000)
    // Like the command of the same name.
    openObject(peer, { objPath: path, openFlags: 0o101, dataSize: -1, KeyValPair_PI: {} })
    return
  }
  store.require(object, peer.user!, 'modify_object')
  const good = object.replicas.filter(r => r.status === GOOD).sort((a, b) => b.modified - a.modified)
  const replica = number === undefined ? good[0] : object.replicas.find(r => r.number === number)
  if (!replica) throw new Status(-164000)
  replica.modified = seconds ?? now()
}

// ---- dispatch

const json = (value: unknown): Reply => { const buf = Buffer.from(JSON.stringify(value) + '\0'); return { struct: 'BinBytesBuf_PI', body: { buflen: buf.length, buf } } }
const parse = (input: Struct): Struct => JSON.parse(input.buf.toString().replace(/\0$/, ''))
const from = (...version: number[]) => (run: Handler): Handler => (peer, input, stream) => { if (!peer.server.atLeast(...version)) throw new Status(-12000); return run(peer, input, stream) }

const APIS: Record<number, { name: string; input?: string; open?: boolean; run: Handler }> = {
  601: { name: 'DATA_OBJ_CREATE', input: 'DataObjInp_PI', run: (peer, input) => {
    if (peer.server.store.objects.has(input.objPath) && keywords(input).forceFlag === undefined) throw new Status(-312000)
    return openObject(peer, { ...input, openFlags: 0o1101 })
  } },
  602: { name: 'DATA_OBJ_OPEN', input: 'DataObjInp_PI', run: openObject },
  615: { name: 'DATA_OBJ_UNLINK', input: 'DataObjInp_PI', run: (peer, input) => {
    const { store } = peer.server
    const object = store.objects.get(input.objPath)
    if (!object) throw new Status(-808000)
    store.require(object, peer.user!, 'delete_object')
    requireUnlocked(object)
    if (keywords(input).forceFlag === undefined) store.toTrash(input.objPath, peer.user!)
    else store.objects.delete(input.objPath)
    return {}
  } },
  627: { name: 'DATA_OBJ_RENAME', input: 'DataObjCopyInp_PI', run: rename },
  629: { name: 'DATA_OBJ_CHKSUM', input: 'DataObjInp_PI', run: (peer, input) => {
    const { store } = peer.server
    const object = store.objects.get(input.objPath)
    if (!object) throw new Status(-808000)
    const replica = object.replicas.find(r => r.status === GOOD)
    if (!replica) throw new Status(-166000)
    if (!replica.checksum || keywords(input).forceChksum !== undefined) {
      store.require(object, peer.user!, 'modify_object')
      replica.checksum = checksumOf(replica.content.subarray(0, replica.size))
    }
    return { struct: 'STR_PI', body: { myStr: replica.checksum } }
  } },
  673: { name: 'DATA_OBJ_CLOSE', input: 'OpenedDataObjInp_PI', run: (peer, input) => closeDescriptor(peer, input.l1descInx) },
  674: { name: 'DATA_OBJ_LSEEK', input: 'OpenedDataObjInp_PI', run: (peer, input) => {
    const d = descriptor(peer, input.l1descInx)
    d.position = [0, d.position, d.replica.stored][input.whence]! + input.offset
    return { struct: 'fileLseekOut_PI', body: { offset: d.position } }
  } },
  675: { name: 'DATA_OBJ_READ', input: 'OpenedDataObjInp_PI', run: (peer, input) => {
    const d = descriptor(peer, input.l1descInx)
    const stream = d.replica.content.subarray(d.position, Math.min(d.replica.size, d.position + input.len))
    d.position += stream.length
    return { code: stream.length, stream }
  } },
  676: { name: 'DATA_OBJ_WRITE', input: 'OpenedDataObjInp_PI', run: (peer, input, stream) => {
    const d = descriptor(peer, input.l1descInx)
    if (!d.writable) throw new Status(-19000)
    if (stream.length !== input.len) throw new Error(`write of ${input.len} bytes with ${stream.length} bytes`)
    write(d, stream)
    return { code: stream.length }
  } },
  679: { name: 'RM_COLL', input: 'CollInpNew_PI', run: removeCollection },
  681: { name: 'COLL_CREATE', input: 'CollInpNew_PI', run: (peer, input) => {
    const { store } = peer.server
    const path = input.collName as string
    const recursive = keywords(input).recursiveOpr !== undefined
    if (store.objects.has(path)) throw new Status(-834000)
    if (store.collections.has(path)) { if (recursive) return {}; throw new Status(-809000) }
    const missing = [path]
    while (recursive && !store.collections.has(parentOf(missing[0]!))) missing.unshift(parentOf(missing[0]!))
    const parent = store.collections.get(parentOf(missing[0]!))
    if (!parent) throw new Status(-814000)
    store.require(parent, peer.user!, 'modify_object')
    for (const p of missing) store.addCollection(p, peer.user!)
    return {}
  } },
  696: { name: 'DATA_OBJ_COPY', input: 'DataObjCopyInp_PI', run: copy },
  700: { name: 'GET_MISC_SVR_INFO', open: true, run: peer => ({
    struct: 'MiscSvrInfo_PI', body: { serverType: 1, serverBootTime: now(), relVersion: `rods${peer.server.version.join('.')}`, apiVersion: 'd', rodsZone: peer.server.store.zone },
  }) },
  702: { name: 'GEN_QUERY', input: 'GenQueryInp_PI', run: genQuery },
  703: { name: 'AUTH_REQUEST', open: true, run: peer => ({ struct: 'authRequestOut_PI', body: { challenge: Buffer.from(challenge(peer)) } }) },
  704: { name: 'AUTH_RESPONSE', input: 'authResponseInp_PI', open: true, run: (peer, input) => {
    const [name, zone = peer.server.store.zone] = input.username.split('#')
    if (name !== peer.user?.name || zone !== peer.user?.zone) throw new Status(-827000)
    verify(peer, input.response.toString('base64'))
    return {}
  } },
  706: { name: 'MOD_AVU_METADATA', input: 'ModAVUMetadataInp_PI', run: modifyAvu },
  707: { name: 'MOD_ACCESS_CONTROL', input: 'modAccessControlInp_PI', run: modifyAccess },
  725: { name: 'PAM_AUTH_REQUEST', input: 'pamAuthRequestInp_PI', open: true, run: (peer, input) => ({ struct: 'pamAuthRequestOut_PI', body: { irodsPamPassword: issue(peer, input.pamPassword, input.timeToLive) } }) },
  1201: { name: 'AUTH_PLUG_REQ', input: 'authPlugReqInp_PI', open: true, run: (peer, input) => {
    if (input.auth_scheme_.toLowerCase() !== 'pam') throw new Status(-300000)
    const pairs = Object.fromEntries([...(input.context_ as string).matchAll(/([^=;]+)=((?:\\.|[^;\\])*);?/g)].map(m => [m[1]!, m[2]!.replace(/\\(.)/g, '$1')]))
    if (pairs.a_user !== peer.user?.name) throw new Status(-827000)
    return { struct: 'authPlugReqOut_PI', body: { result_: issue(peer, pairs.a_pw!, Number(pairs.a_ttl)) } }
  } },
  20000: { name: 'GET_FILE_DESCRIPTOR_INFO', input: 'BinBytesBuf_PI', run: from(4, 2, 9)((peer, input) => {
    const { replica } = descriptor(peer, parse(input).fd)
    return json({ replica_token: replica.token ?? '', data_object_info: { resource_hierarchy: replica.resource, replica_number: replica.number } })
  }) },
  20004: { name: 'REPLICA_CLOSE', input: 'BinBytesBuf_PI', run: from(4, 2, 9)((peer, input) => {
    const { fd, update_size, update_status } = parse(input)
    if (!descriptor(peer, fd).shared || update_size !== false || update_status !== false) throw new Error('only shared descriptors are closed this way')
    peer.descriptors.delete(fd)
    return {}
  }) },
  20007: { name: 'TOUCH', input: 'BinBytesBuf_PI', run: from(4, 2, 9)((peer, input) => { touch(peer, parse(input)); return {} }) },
  110000: { name: 'AUTHENTICATION', input: 'BinBytesBuf_PI', open: true, run: (peer, input) => json(authenticate(peer, parse(input))) },
}
