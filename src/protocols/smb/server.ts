import { randomBytes } from 'node:crypto'
import type { SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { sleep } from '../../core/util/async.ts'
import { Connection } from './connection.ts'
import type { ExchangeOptions, Operation, Reply } from './connection.ts'
import { close, Command, COMMAND_NAMES, empty, Fsctl, HEADER, HeaderFlag, ioctl, NO_FILE, parseCreate, parseError, parseIoctl, sessionSetup, treeConnect } from './messages.ts'
import { NtlmClient } from './ntlm.ts'
import type { Identity } from './ntlm.ts'
import { Cipher, Dialect, preauthHash, SessionKeys, Signing } from './security.ts'
import type { Settings } from './settings.ts'
import { initToken, MECHANISMS, offersNtlm, parseResponse, responseToken } from './spnego.ts'
import { SmbError, Status, statusName } from './status.ts'
import { padding, slice, utf16 } from './wire.ts'

const Capability = { DFS: 0x1, LARGE_MTU: 0x4, ENCRYPTION: 0x40 } as const
const SIGNING_ENABLED = 1
const SIGNING_REQUIRED = 2
const SessionFlag = { GUEST: 0x1, ANONYMOUS: 0x2, ENCRYPT: 0x4 } as const
const SHARE_ENCRYPT = 0x8000
const SHARE_CAP_DFS = 0x8
const Context = { PREAUTH: 1, ENCRYPTION: 2, NETNAME: 5, SIGNING: 8 } as const
const SHA512 = 1
/** Every server has to accept this much per request ([MS-SMB2] 3.2.5.2). */
const MIN_PAYLOAD = 65536
/** Larger transfers gain nothing but memory use. */
const MAX_PAYLOAD = 1024 * 1024

/** Connected share. */
export interface Tree {
  id: number
  share: string
  kind: 'disk' | 'pipe' | 'printer'
  /** File names have to carry server and share. */
  dfs: boolean
  encrypt: boolean
}

interface Negotiated {
  dialect: number
  capabilities: number
  securityMode: number
  serverGuid: Buffer
  cipher: number
  signing: number
  token: Buffer
  maxTransact: number
  maxRead: number
  maxWrite: number
  hash: Buffer
}

export interface CallOptions extends ExchangeOptions {
  /** Line for the transcript; omitted for bulk data. */
  note?: string
}

/** Milliseconds that closing a session may take. */
const ENDING_TIMEOUT = 3000
const LOGOFF_TIMEOUT = 1000
async function within(ms: number, work: Promise<unknown>): Promise<void> {
  const timer = new AbortController()
  await Promise.race([work, sleep(ms, timer.signal)]).catch(() => undefined)
  timer.abort()
}

/** Waits for work that several callers share: a caller may give up, the work goes on for the others. */
export function interruptible<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BackendError('canceled'))
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Fails when the server reported an error. */
export function expectStatus(reply: Reply, path: string, ...accepted: number[]): Reply {
  if (reply.status === Status.SUCCESS || accepted.includes(reply.status)) return reply
  throw new SmbError(reply.status, { path, data: parseError(reply.packet) })
}

/** File names can contain line breaks, which would look like other entries of the log. */
const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/g, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)

/**
 * Sessions whose connection was lost, by server and user. The server may not know that yet and still carry out what it has
 * received, such as writes to a file that is uploaded again. It ends them when the user logs in again.
 */
const lost = new Map<string, bigint[]>()
/** Servers with a session that is logged in and not logged off. */
const active = new Set<Server>()

/** A server with an authenticated session and its connected shares. */
export class Server {
  /** Name or address as given by the user or a DFS referral. */
  readonly host: string
  readonly #port: number
  readonly #context: SessionContext
  readonly #settings: Settings
  readonly #clientGuid = randomBytes(16)
  readonly #onClose: (e: BackendError) => void
  readonly #trees = new Map<string, Promise<Tree>>()
  #connection!: Connection
  #negotiated!: Negotiated
  #identity!: Identity
  #renewal: Promise<void> | undefined
  #validated = false
  /** Work that goes on after its caller has given up. */
  readonly #endings = new Set<Promise<void>>()

  constructor(host: string, port: number, context: SessionContext, settings: Settings, onClose: (e: BackendError) => void = () => undefined) {
    this.host = host
    this.#port = port
    this.#context = context
    this.#settings = settings
    this.#onClose = onClose
  }

  get closed(): boolean { return !this.#connection || this.#connection.closed }
  get connection(): Connection { return this.#connection }
  get encrypted(): boolean { return this.#connection.keys?.encrypts([]) ?? false }
  get supportsDfs(): boolean { return (this.#negotiated.capabilities & Capability.DFS) !== 0 }
  /** Tells servers apart. */
  get address(): string { return `${this.host}:${this.#port}` }
  /** Bytes per request. */
  get readSize(): number { return this.#connection.payloadLimit(Math.min(this.#negotiated.maxRead, MAX_PAYLOAD)) }
  get writeSize(): number { return this.#connection.payloadLimit(Math.min(this.#negotiated.maxWrite, MAX_PAYLOAD)) }
  get transactSize(): number { return this.#connection.payloadLimit(Math.min(this.#negotiated.maxTransact, MAX_PAYLOAD)) }

  /** Opens the connection and agrees on dialect and algorithms. */
  async connect(signal?: AbortSignal): Promise<void> {
    const socket = await this.#context.connector.connect({ host: this.host, port: this.#port, ...(signal && { signal }) })
    this.#trees.clear()
    this.#validated = false
    const onClose = (e: BackendError) => { this.#remember(); this.#onClose(e) }
    this.#connection = new Connection(socket, { log: this.#context.log, timeout: this.#settings.timeout, onClose })
    try {
      await this.#negotiate(signal)
    } catch (e) {
      const error = toBackendError(e, { fallback: 'interoperability' })
      this.#connection.destroy(error)
      if (error.code === 'connection-lost') throw new BackendError('connection-lost', 'The server closed the connection during protocol negotiation. It may only support the outdated SMB 1 protocol', { cause: e })
      throw error
    }
  }

  async #negotiate(signal?: AbortSignal): Promise<void> {
    const c = this.#connection
    this.#context.transcript('request', `NEGOTIATE ${this.host}`)
    const [reply] = await c.exchange([this.#negotiateRequest()], { signal, capture: true })
    const { packet, request } = expectStatus(reply!, this.host)
    const dialect = packet.readUInt16LE(HEADER + 4)
    if (!this.#settings.dialects.includes(dialect)) throw new BackendError('interoperability', `The server selected an unsupported protocol version (0x${dialect.toString(16)})`)
    const n: Negotiated = {
      dialect, capabilities: packet.readUInt32LE(HEADER + 24), securityMode: packet.readUInt16LE(HEADER + 2), serverGuid: Buffer.from(slice(packet, HEADER + 8, 16)),
      cipher: Cipher.NONE, signing: dialect >= Dialect.V300 ? Signing.AES_CMAC : Signing.HMAC_SHA256,
      token: Buffer.from(slice(packet, packet.readUInt16LE(HEADER + 56), packet.readUInt16LE(HEADER + 58))),
      maxTransact: packet.readUInt32LE(HEADER + 28), maxRead: packet.readUInt32LE(HEADER + 32), maxWrite: packet.readUInt32LE(HEADER + 36),
      hash: Buffer.alloc(64),
    }
    if (Math.min(n.maxTransact, n.maxRead, n.maxWrite) < MIN_PAYLOAD) throw new BackendError('interoperability', 'The server limits requests to an impossible size')
    if (dialect === Dialect.V311) {
      this.#readContexts(packet, n)
      n.hash = preauthHash(preauthHash(n.hash, request!), packet)
    } else if (dialect >= Dialect.V300 && n.capabilities & Capability.ENCRYPTION && this.#settings.ciphers.includes(Cipher.AES128_CCM)) n.cipher = Cipher.AES128_CCM
    c.multiCredit = dialect > Dialect.V202 && (n.capabilities & Capability.LARGE_MTU) !== 0
    this.#negotiated = n
    const name = { [Dialect.V202]: '2.0.2', [Dialect.V210]: '2.1', [Dialect.V300]: '3.0', [Dialect.V302]: '3.0.2', [Dialect.V311]: '3.1.1' }[dialect]
    this.#context.transcript('response', `SMB ${name}`)
  }

  #capabilities(): number {
    const { dialects, ciphers } = this.#settings
    return dialects.at(-1)! < Dialect.V300 ? 0 : Capability.DFS | Capability.LARGE_MTU | (ciphers.length ? Capability.ENCRYPTION : 0)
  }
  /** One of the two values, never both. */
  #securityMode(): number { return this.#settings.sign ? SIGNING_REQUIRED : SIGNING_ENABLED }

  #negotiateRequest(): Operation {
    const { dialects, ciphers, signing } = this.#settings
    const b = Buffer.alloc(36 + dialects.length * 2)
    b.writeUInt16LE(36, 0)
    b.writeUInt16LE(dialects.length, 2)
    b.writeUInt16LE(this.#securityMode(), 4)
    b.writeUInt32LE(this.#capabilities(), 8)
    // Dialects before 2.1 have no client identifier.
    if (dialects.at(-1)! > Dialect.V202) this.#clientGuid.copy(b, 12)
    dialects.forEach((d, i) => b.writeUInt16LE(d, 36 + i * 2))
    if (!dialects.includes(Dialect.V311)) return { command: Command.NEGOTIATE, body: b }

    const list = (values: number[]) => { const out = Buffer.alloc(2 + values.length * 2); [values.length, ...values].forEach((v, i) => out.writeUInt16LE(v, i * 2)); return out }
    const preauth = Buffer.concat([Buffer.from([1, 0, 32, 0, SHA512, 0]), randomBytes(32)])
    const contexts: [number, Buffer][] = [[Context.PREAUTH, preauth], ...(ciphers.length ? [[Context.ENCRYPTION, list(ciphers)] as [number, Buffer]] : []), [Context.NETNAME, utf16(this.host)], [Context.SIGNING, list(signing)]]
    const parts: Buffer[] = [b, Buffer.alloc(padding(b.length))]
    b.writeUInt32LE(HEADER + b.length + parts[1]!.length, 28)
    b.writeUInt16LE(contexts.length, 32)
    contexts.forEach(([type, data], i) => {
      const head = Buffer.alloc(8)
      head.writeUInt16LE(type, 0); head.writeUInt16LE(data.length, 2)
      parts.push(head, data, Buffer.alloc(i === contexts.length - 1 ? 0 : padding(data.length)))
    })
    return { command: Command.NEGOTIATE, body: Buffer.concat(parts) }
  }

  #readContexts(packet: Buffer, n: Negotiated): void {
    const count = packet.readUInt16LE(HEADER + 6)
    let hash = 0
    for (let i = 0, at = packet.readUInt32LE(HEADER + 60); i < count; i++) {
      const type = packet.readUInt16LE(at), length = packet.readUInt16LE(at + 2)
      const data = slice(packet, at + 8, length)
      if (type === Context.PREAUTH) hash = data.readUInt16LE(4)
      else if (type === Context.ENCRYPTION) n.cipher = data.readUInt16LE(2)
      else if (type === Context.SIGNING) n.signing = data.readUInt16LE(2)
      at += 8 + length + padding(length)
    }
    const { ciphers, signing } = this.#settings
    const valid = hash === SHA512 && (n.cipher === Cipher.NONE || ciphers.includes(n.cipher)) && (n.signing === Signing.AES_CMAC || signing.includes(n.signing))
    if (!valid) throw new BackendError('interoperability', 'The server selected algorithms that were not offered')
  }

  /** Logs in. After a failure the connection has to be opened again. */
  async login(identity: Identity, signal?: AbortSignal): Promise<void> {
    if (!offersNtlm(this.#negotiated.token)) throw new BackendError('unsupported', 'The server requires Kerberos authentication, which is not supported')
    this.#identity = identity
    try {
      await this.#authenticate(false, signal)
      active.add(this)
      lost.set(this.#account, (lost.get(this.#account) ?? []).filter(id => id !== this.#connection.sessionId))
    } catch (e) {
      this.#connection.destroy(toBackendError(e))
      throw e
    }
  }

  get #account(): string { return `${this.address} ${this.#identity.domain}\\${this.#identity.user}`.toLowerCase() }
  #remember(): void {
    if (!active.delete(this)) return
    const id = this.#connection.sessionId
    // A server that was started again may have given the same number to a newer session.
    if ([...active].some(s => s.#account === this.#account && s.#connection.sessionId === id)) return
    lost.set(this.#account, [...(lost.get(this.#account) ?? []).slice(-15), id])
  }

  async #authenticate(renew: boolean, signal?: AbortSignal): Promise<void> {
    const c = this.#connection, n = this.#negotiated, identity = this.#identity
    const previous = renew ? undefined : lost.get(this.#account)?.shift()
    const ntlm = new NtlmClient(identity, this.host)
    let token: Buffer = initToken(ntlm.negotiate())
    let hash = n.hash
    this.#context.transcript('request', `SESSION_SETUP ${identity.user === '' ? '(anonymous)' : identity.domain ? `${identity.domain}\\${identity.user}` : identity.user}`)
    for (;;) {
      const [reply] = await c.exchange([sessionSetup(token, this.#securityMode(), previous ?? 0n)], { signal, capture: true })
      const { status, packet, request, sessionId } = reply!
      const more = status === Status.MORE_PROCESSING_REQUIRED
      if (!more) this.#context.transcript('response', statusName(status))
      expectStatus(reply!, this.host, Status.MORE_PROCESSING_REQUIRED)
      if (!renew) c.sessionId = sessionId
      const response = parseResponse(slice(packet, packet.readUInt16LE(HEADER + 4), packet.readUInt16LE(HEADER + 6)))
      if (response.rejected) throw new SmbError(Status.LOGON_FAILURE)
      hash = preauthHash(hash, request!)
      if (more) {
        if (!response.token || ntlm.sessionKey.length) throw new BackendError('interoperability', 'Unexpected login message of the server')
        hash = preauthHash(hash, packet)
        token = ntlm.authenticate(response.token)
        token = responseToken(token, ntlm.sign(MECHANISMS))
        continue
      }
      if (!renew) this.#secure(packet, ntlm, hash, response.mechListMic)
      return
    }
  }

  /** Logs in again on the same session, which ends when that fails: further attempts could lock the account. */
  async #renew(): Promise<void> {
    try {
      await this.#authenticate(true)
    } catch (e) {
      const error = new BackendError('connection-lost', `The session has expired and could not be renewed: ${toBackendError(e).message}`, { cause: e })
      this.#connection.destroy(error)
      throw error
    }
  }

  /** Turns on signing and encryption after a successful login. */
  #secure(packet: Buffer, ntlm: NtlmClient, hash: Buffer, mechListMic: Buffer | undefined): void {
    const { dialect, cipher, signing, securityMode } = this.#negotiated
    const flags = packet.readUInt16LE(HEADER + 2)
    const { user, password } = this.#identity
    if (user === '' || flags & (SessionFlag.GUEST | SessionFlag.ANONYMOUS)) {
      // Guests have no key, so a man in the middle could pretend this answer.
      if (user.toLowerCase() !== 'guest' && password !== '') throw new BackendError('login-failure', 'The server did not accept the login and only grants guest access. Connect anonymously to use it')
      return
    }
    const keys = new SessionKeys({
      dialect, cipher, signing, sessionKey: ntlm.sessionKey, preauthHash: hash,
      signAll: this.#settings.sign || (securityMode & SIGNING_REQUIRED) !== 0,
      encryptAll: this.#settings.encrypt || (flags & SessionFlag.ENCRYPT) !== 0,
    })
    this.#connection.keys = keys
    const signed = (packet.readUInt32LE(16) & HeaderFlag.SIGNED) !== 0
    const authentic = (signed ? this.#connection.verify(packet) : dialect !== Dialect.V311) && (!mechListMic || ntlm.verify(MECHANISMS, mechListMic))
    if (!authentic) throw new BackendError('interoperability', 'The login was modified on the way or the server does not know the password')
  }

  /** Sends one operation and fails on error replies. */
  async call(operation: Operation, path: string, options: CallOptions = {}): Promise<Buffer> {
    const [reply] = await this.chain([operation], options)
    return expectStatus(reply!, path).packet
  }

  /** Sends a compounded chain. The caller checks the status of the replies. */
  async chain(operations: Operation[], options: CallOptions = {}): Promise<Reply[]> {
    const { note, ...exchange } = options
    if (note !== undefined) this.#context.transcript('request', `${operations.map(o => COMMAND_NAMES[o.command]).join('+')} ${printable(note)}`)
    let replies = await this.#connection.exchange(operations, exchange)
    const expired = replies.findIndex(r => r.status === Status.NETWORK_SESSION_EXPIRED)
    if (expired >= 0) {
      this.#renewal ??= this.#renew().finally(() => { this.#renewal = undefined })
      await interruptible(this.#renewal, exchange.signal)
      // Everything before a refused CLOSE has been done and must not be repeated.
      if (operations[expired]!.command !== Command.CLOSE) {
        this.#release(operations, replies)
        replies = await this.#connection.exchange(operations, exchange)
      }
    }
    if (note !== undefined) this.#context.transcript('response', statusName(replies.find(r => r.status !== Status.SUCCESS)?.status ?? Status.SUCCESS))
    if (replies.some(r => r.status === Status.USER_SESSION_DELETED)) this.#connection.destroy(new BackendError('connection-lost', 'The server ended the session'))
    return replies
  }

  /** Closes the file of an incomplete chain that is about to be repeated. */
  #release([create]: Operation[], replies: Reply[]): void {
    if (create!.command !== Command.CREATE || replies[0]!.status !== Status.SUCCESS || replies.at(-1)!.command === Command.CLOSE && replies.at(-1)!.status === Status.SUCCESS) return
    const { treeId, encrypt } = create!
    this.#connection.exchange([{ ...close(parseCreate(replies[0]!.packet).id), treeId: treeId!, encrypt: encrypt! }]).catch(() => undefined)
  }

  tree(share: string, signal?: AbortSignal): Promise<Tree> {
    const key = share.toLowerCase()
    let tree = this.#trees.get(key)
    if (!tree) {
      tree = this.#connectTree(share)
      this.#trees.set(key, tree)
      tree.catch(() => { if (this.#trees.get(key) === tree) this.#trees.delete(key) })
    }
    return interruptible(tree, signal)
  }
  /** Connects the share again on next use. */
  forget(tree: Tree): void { this.#trees.delete(tree.share.toLowerCase()) }

  async #connectTree(share: string): Promise<Tree> {
    const path = `\\\\${this.host}\\${share}`
    const [reply] = await this.chain([{ ...treeConnect(path), sign: this.#negotiated.dialect === Dialect.V311 }], { note: path })
    const { packet, treeId } = expectStatus(reply!, `/${share}`)
    const kind = packet[HEADER + 2]
    const tree: Tree = {
      id: treeId, share, kind: kind === 1 ? 'disk' : kind === 2 ? 'pipe' : 'printer',
      dfs: (packet.readUInt32LE(HEADER + 8) & SHARE_CAP_DFS) !== 0, encrypt: (packet.readUInt32LE(HEADER + 4) & SHARE_ENCRYPT) !== 0,
    }
    await this.#validateNegotiation(tree)
    return tree
  }

  /**
   * Before 3.1.1 the negotiation itself is unprotected. Repeating it in a signed request reveals an attacker who
   * removed newer dialects or capabilities.
   */
  async #validateNegotiation(tree: Tree): Promise<void> {
    const n = this.#negotiated, { dialects } = this.#settings
    if (this.#validated || !this.#connection.keys || n.dialect === Dialect.V311 || dialects.at(-1)! < Dialect.V300) return
    const input = Buffer.alloc(24 + dialects.length * 2)
    input.writeUInt32LE(this.#capabilities(), 0)
    this.#clientGuid.copy(input, 4)
    input.writeUInt16LE(this.#securityMode(), 20)
    input.writeUInt16LE(dialects.length, 22)
    dialects.forEach((d, i) => input.writeUInt16LE(d, 24 + i * 2))
    const [reply] = await this.chain([{ ...ioctl(NO_FILE, Fsctl.VALIDATE_NEGOTIATE_INFO, input, 24), treeId: tree.id, encrypt: tree.encrypt, sign: true }])
    const { status, packet, authentic } = reply!
    let valid = authentic
    if (status === Status.SUCCESS) {
      const output = parseIoctl(packet)
      valid &&= output.length >= 24 && output.readUInt32LE(0) === n.capabilities && output.subarray(4, 20).equals(n.serverGuid) && output.readUInt16LE(20) === n.securityMode && output.readUInt16LE(22) === n.dialect
    } else valid &&= status !== Status.ACCESS_DENIED // Another signed error comes from a server that does not know the request ([MS-SMB2] 3.2.5.14.12).
    if (!valid) {
      const error = new BackendError('interoperability', 'The protocol negotiation was modified on the way to the server')
      this.#connection.destroy(error)
      throw error
    }
    this.#validated = true
  }

  /** Cheap request to find out whether the connection is alive. */
  async ping(signal?: AbortSignal): Promise<void> { await this.call(empty(Command.ECHO), this.host, { signal }) }

  /** Keeps the session open for a while when it is closed before `work` has ended. */
  finish(work: Promise<void>): void {
    const done: Promise<void> = work.catch(() => undefined).finally(() => { this.#endings.delete(done) })
    this.#endings.add(done)
  }

  async close(): Promise<void> {
    if (this.closed) return
    // Files of canceled uploads are still being cut and closed; the end of the session would prevent that.
    if (this.#endings.size) await within(ENDING_TIMEOUT, Promise.all(this.#endings))
    if (active.has(this)) await within(LOGOFF_TIMEOUT, this.#connection.exchange([empty(Command.LOGOFF)]).then(() => { active.delete(this) }))
    this.#connection.destroy(new BackendError('connection-lost', 'The session is closed'))
  }
}
