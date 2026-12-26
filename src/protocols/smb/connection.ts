import type { Duplex } from 'node:stream'
import type { SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { equal } from './crypto.ts'
import { Command, empty, HEADER, HeaderFlag } from './messages.ts'
import type { SessionKeys } from './security.ts'
import { Status, statusName } from './status.ts'
import { padding } from './wire.ts'

export interface Operation {
  command: number
  body: Buffer
  /** File contents following the body; not copied. */
  data?: Buffer
  /** Largest variable part of request or response in bytes; decides the credit charge. */
  payload?: number
  treeId?: number
  flags?: number
  /** Encrypt because the share demands it. */
  encrypt?: boolean
  /** Sign even when signing is not in use otherwise. */
  sign?: boolean
}

export interface Reply {
  status: number
  command: number
  treeId: number
  sessionId: bigint
  /** Protected against modification by signature or encryption. */
  authentic: boolean
  /** Header and body. */
  packet: Buffer
  /** The request as sent; only with `capture`. */
  request?: Buffer
}

export interface ExchangeOptions {
  signal?: AbortSignal | undefined
  /** Receives the replies that arrive after `signal` aborted, to release what the server created. */
  onLate?: (replies: Reply[]) => void
  /** Receives the replies as such, which arrive even when `signal` has aborted. */
  onSent?: (replies: Promise<Reply[]>) => void
  capture?: boolean
}

interface Pending {
  command: number
  charge: number
  encrypted: boolean
  signed: boolean
  /** Set by an interim reply. */
  asyncId?: bigint
  /** Requests of one chain wait for each other, but only the one that takes long gets an interim reply. */
  chain: { waiting: boolean }
  /** Whether a CANCEL is due with the interim reply, or has been sent. */
  cancel?: 'due' | 'sent'
  request?: Buffer
  resolve(reply: Reply): void
  reject(e: BackendError): void
}

/** The request needs more credits than the server grants at once. It can be repeated with a smaller size. */
export class CreditShortage extends BackendError {
  constructor() { super('interoperability', 'The server does not grant enough credits') }
}

interface Waiting { credits: number; grant(): void; reject(e: BackendError): void }

const PROTOCOL = 0x424d53fe
const TRANSFORM_PROTOCOL = 0x424d53fd
const TRANSFORM_HEADER = 52
const NOTIFICATION = 0xffffffffffffffffn
/** 64 KiB each; enough for 32 MiB in flight. */
const TARGET_CREDITS = 512
const CREDIT_UNIT = 65536
const PIECE = 128 * 1024
/** Errors that servers send unsigned because the session or tree is already gone. */
const UNSIGNED_ERRORS: number[] = [Status.USER_SESSION_DELETED, Status.NETWORK_SESSION_EXPIRED, Status.NETWORK_NAME_DELETED, Status.FILE_CLOSED]

/** One TCP connection carrying one SMB session: framing, credits, signing, encryption and matching of replies. */
export class Connection {
  /** Server supports requests of more than 64 KiB (SMB 2.1 and later). */
  multiCredit = false
  sessionId = 0n
  keys: SessionKeys | undefined
  /** Where files are open, by hexadecimal file id. */
  readonly opens = new Map<string, Pick<Operation, 'treeId' | 'encrypt'>>()
  readonly #socket: Duplex
  readonly #log: SessionContext['log']
  readonly #timeout: number
  readonly #onClose: (e: BackendError) => void
  readonly #pending = new Map<bigint, Pending>()
  #waiting: Waiting[] = []
  #nextId = 0n
  #credits = 1
  /** Most credits that were available at the same time. */
  #peak = 1
  #requesting = false
  #inFlight = 0
  #error: BackendError | undefined
  #lastActivity = Date.now()
  #watchdog: NodeJS.Timeout | undefined
  readonly #ended = new AbortController()
  readonly #outgoing: Buffer[] = []
  #flushing = false
  /** Partially received length prefix and message. */
  readonly #prefix = Buffer.alloc(4)
  #prefixLength = 0
  #message: Buffer | undefined
  #received = 0

  constructor(socket: Duplex, options: { log: SessionContext['log']; timeout: number; onClose: (e: BackendError) => void }) {
    this.#socket = socket
    this.#log = options.log
    this.#timeout = options.timeout
    this.#onClose = options.onClose
    socket.on('data', chunk => { try { this.#receive(chunk as Buffer) } catch (e) { this.destroy(toBackendError(e, { fallback: 'interoperability' })) } })
    socket.on('error', e => this.destroy(toBackendError(e, { fallback: 'connection-lost' })))
    socket.on('close', () => this.destroy(new BackendError('connection-lost', 'The server closed the connection')))
  }

  get closed(): boolean { return this.#error !== undefined }
  /** Aborts with the error when the connection ends, for work that has no request under way. */
  get ended(): AbortSignal { return this.#ended.signal }

  destroy(e: BackendError): void {
    if (this.#error) return
    this.#error = e
    clearInterval(this.#watchdog)
    this.#socket.destroy()
    const failed = [...this.#pending.values(), ...this.#waiting]
    this.#pending.clear()
    this.#waiting = []
    for (const p of failed) p.reject(e)
    this.#ended.abort(e)
    this.#onClose(e)
  }

  /** Largest payload of one request that the granted credits allow, leaving room for a small chain around it. */
  payloadLimit(wanted: number): number {
    return Math.min(wanted, this.multiCredit ? Math.max(1, this.#peak - 4) * CREDIT_UNIT : CREDIT_UNIT)
  }

  /** Sends the operations as one compounded chain; each one uses the file opened by the first. */
  async exchange(operations: Operation[], options: ExchangeOptions = {}): Promise<Reply[]> {
    const { signal } = options
    throwIfAborted(signal)
    const charges = operations.map(o => this.multiCredit ? Math.max(1, Math.ceil((o.payload ?? 0) / CREDIT_UNIT)) : 1)
    const total = charges.reduce((a, b) => a + b, 0)
    await this.#acquire(total, signal)
    if (this.#error) throw this.#error
    if (signal?.aborted) {
      this.#credits += total
      this.#inFlight -= total
      this.#grant()
      throw new BackendError('canceled')
    }
    const { replies, cancel } = this.#send(operations, charges, options.capture ?? false)
    options.onSent?.(replies)
    if (!signal) return replies
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        cancel()
        reject(new BackendError('canceled'))
        if (options.onLate) replies.then(options.onLate).catch(() => undefined)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      replies.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  #acquire(credits: number, signal: AbortSignal | undefined): Promise<void> | void {
    if (this.#error) throw this.#error
    if (!this.#waiting.length && this.#credits >= credits) { this.#credits -= credits; this.#inFlight += credits; return }
    return new Promise((resolve, reject) => {
      const done = () => signal?.removeEventListener('abort', onAbort)
      const waiting: Waiting = { credits, grant: () => { done(); resolve() }, reject: e => { done(); reject(e) } }
      const onAbort = () => {
        this.#waiting = this.#waiting.filter(w => w !== waiting)
        reject(new BackendError('canceled'))
        this.#grant()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#waiting.push(waiting)
      this.#grant()
    })
  }

  #grant(): void {
    for (;;) {
      const next = this.#waiting[0]
      if (!next) return
      if (this.#credits < next.credits) break
      this.#waiting.shift()
      this.#credits -= next.credits
      this.#inFlight += next.credits
      next.grant()
    }
    if (this.#inFlight === 0) void this.#requestCredits()
  }

  /** Nothing in flight can bring the credits that the first waiting request needs, so ask for them. */
  async #requestCredits(): Promise<void> {
    if (this.#requesting) return
    const before = this.#credits
    if (before === 0) return this.destroy(new BackendError('interoperability', 'The server does not grant any credits'))
    this.#requesting = true
    await this.#echo()
    this.#requesting = false
    if (this.#credits <= before) {
      this.#peak = this.#credits
      this.#waiting.shift()?.reject(new CreditShortage())
    }
    this.#grant()
  }

  /** Bypasses the queue; needs one credit. */
  async #echo(): Promise<void> {
    this.#credits--
    this.#inFlight++
    await this.#send([empty(Command.ECHO)], [1], false).replies.catch(() => undefined)
  }

  /** Synchronous, so that message ids, nonces and bytes on the wire have the same order. */
  #send(operations: Operation[], charges: number[], capture: boolean): { replies: Promise<Reply[]>; cancel: () => void } {
    const encrypted = this.keys?.encrypts(operations) ?? false
    const signed = !encrypted && (this.keys?.signs(operations) ?? false)
    const ids: bigint[] = []
    const chain = { waiting: false }
    const parts: Buffer[] = []
    const replies = operations.map((o, i) => {
      const last = i === operations.length - 1
      const length = HEADER + o.body.length + (o.data?.length ?? 0)
      const pad = last ? 0 : padding(length)
      const header = Buffer.alloc(HEADER)
      header.writeUInt32LE(PROTOCOL, 0)
      header.writeUInt16LE(HEADER, 4)
      header.writeUInt16LE(this.multiCredit ? charges[i]! : 0, 6)
      header.writeUInt16LE(o.command, 12)
      header.writeUInt16LE(charges[i]! + (i === 0 ? Math.max(0, TARGET_CREDITS - this.#credits - this.#inFlight) : 0), 14)
      header.writeUInt32LE(((o.flags ?? 0) | (i > 0 ? HeaderFlag.RELATED : 0) | (signed ? HeaderFlag.SIGNED : 0)) >>> 0, 16)
      if (!last) header.writeUInt32LE(length + pad, 20)
      const id = this.#nextId
      ids.push(id)
      this.#nextId += BigInt(charges[i]!)
      header.writeBigUInt64LE(id, 24)
      header.writeUInt32LE(o.treeId ?? 0, 36)
      header.writeBigUInt64LE(this.sessionId, 40)
      const message = [header, o.body, ...(o.data ? [o.data] : []), ...(pad ? [Buffer.alloc(pad)] : [])]
      if (signed) this.keys!.sign(message).copy(header, 48)
      parts.push(...message)
      return new Promise<Reply>((resolve, reject) => {
        this.#pending.set(id, { command: o.command, charge: charges[i]!, encrypted, signed, chain, resolve, reject, ...(capture && { request: Buffer.concat(message) }) })
      })
    })
    this.#write(encrypted ? this.keys!.seal(parts, this.sessionId) : parts)
    this.#watch()
    return {
      replies: Promise.all(replies),
      cancel: () => {
        for (const id of ids) {
          const p = this.#pending.get(id)
          if (!p) continue
          p.cancel ??= 'due'
          // A request that the server answers at once is not worth canceling.
          if (p.asyncId !== undefined) this.#cancel(id, p)
        }
      },
    }
  }

  /**
   * At most once per request: interim replies are not protected, so that anybody on the way could ask for another CANCEL with
   * the same message id. Two of them signed with the same nonce would reveal the key of AES-GMAC.
   */
  #cancel(id: bigint, p: Pending): void {
    if (p.cancel === 'sent') return
    p.cancel = 'sent'
    const packet = Buffer.alloc(HEADER + 4)
    packet.writeUInt32LE(PROTOCOL, 0)
    packet.writeUInt16LE(HEADER, 4)
    packet.writeUInt16LE(Command.CANCEL, 12)
    packet.writeUInt32LE(HeaderFlag.ASYNC | (p.signed ? HeaderFlag.SIGNED : 0), 16)
    packet.writeBigUInt64LE(id, 24)
    packet.writeBigUInt64LE(p.asyncId!, 32)
    packet.writeBigUInt64LE(this.sessionId, 40)
    packet.writeUInt16LE(4, HEADER)
    if (p.signed) this.keys!.sign([packet]).copy(packet, 48)
    this.#write(p.encrypted ? this.keys!.seal([packet], this.sessionId) : [packet])
  }

  #write(parts: Buffer[]): void {
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(parts.reduce((n, p) => n + p.length, 0))
    this.#outgoing.push(prefix, ...parts)
    if (!this.#flushing) this.#flush()
  }

  /** Writes in pieces, whose completion shows progress on slow uplinks. */
  #flush(): void {
    this.#flushing = this.#outgoing.length > 0 && !this.#error
    if (!this.#flushing) return
    const pieces: Buffer[] = []
    for (let room = PIECE; room > 0 && this.#outgoing.length;) {
      const part = this.#outgoing[0]!
      pieces.push(part.subarray(0, room))
      if (part.length > room) this.#outgoing[0] = part.subarray(room)
      else this.#outgoing.shift()
      room -= part.length
    }
    const last = pieces.pop()!
    this.#socket.cork()
    for (const p of pieces) this.#socket.write(p)
    this.#socket.write(last, () => { this.#lastActivity = Date.now(); this.#flush() })
    this.#socket.uncork()
  }

  /** Detects a dead connection while replies are outstanding. */
  #watch(): void {
    if (this.#watchdog) return
    this.#lastActivity = Date.now()
    this.#watchdog = setInterval(() => {
      if (!this.#pending.size) { clearInterval(this.#watchdog); this.#watchdog = undefined; return }
      if (Date.now() - this.#lastActivity < this.#timeout) return
      if ([...this.#pending.values()].some(p => !p.chain.waiting)) return this.destroy(new BackendError('connection-timeout', 'The server does not respond'))
      // The server is working on long requests. Make sure that it is still there.
      if (this.#credits > 0) void this.#echo()
      this.#lastActivity = Date.now()
    }, Math.max(50, this.#timeout / 4))
  }

  #receive(chunk: Buffer): void {
    this.#lastActivity = Date.now()
    for (let i = 0; i < chunk.length && !this.#error;) {
      if (!this.#message) {
        this.#prefix[this.#prefixLength++] = chunk[i++]!
        if (this.#prefixLength < 4) continue
        this.#prefixLength = 0
        if (this.#prefix[0] !== 0) throw new BackendError('interoperability', 'The server does not speak SMB')
        const length = this.#prefix.readUInt32BE()
        if (!length) continue
        this.#message = Buffer.allocUnsafe(length)
        this.#received = 0
        continue
      }
      const n = chunk.copy(this.#message, this.#received, i)
      i += n
      this.#received += n
      if (this.#received < this.#message.length) return
      const message = this.#message
      this.#message = undefined
      this.#dispatch(message)
    }
  }

  #dispatch(message: Buffer): void {
    let data = message
    const encrypted = message.length > TRANSFORM_HEADER && message.readUInt32LE() === TRANSFORM_PROTOCOL
    if (encrypted) {
      const plain = message.readUInt16LE(42) === 1 && message.readBigUInt64LE(44) === this.sessionId ? this.keys?.open(message) : undefined
      if (!plain) throw new BackendError('interoperability', 'The server sent a message that cannot be decrypted')
      data = plain
    }
    for (;;) {
      if (data.length < HEADER || data.readUInt32LE() !== PROTOCOL) throw new BackendError('interoperability', data[0] === 0xff ? 'The server only supports the outdated SMB 1 protocol' : 'Invalid SMB message')
      const next = data.readUInt32LE(20)
      if (next > data.length) throw new BackendError('interoperability', 'Invalid SMB message')
      this.#handle(next ? data.subarray(0, next) : data, encrypted)
      if (!next) return
      data = data.subarray(next)
    }
  }

  #handle(packet: Buffer, encrypted: boolean): void {
    const status = packet.readUInt32LE(8)
    const flags = packet.readUInt32LE(16)
    const id = packet.readBigUInt64LE(24)
    if (id === NOTIFICATION) return this.#notified(packet)
    const pending = this.#pending.get(id)
    if (!pending || !(flags & HeaderFlag.RESPONSE)) return this.#log.debug('Unexpected SMB message', { command: packet.readUInt16LE(12) })
    const interim = status === Status.PENDING && (flags & HeaderFlag.ASYNC) !== 0
    if (!interim && !encrypted) this.#authenticate(packet, pending, status, (flags & HeaderFlag.SIGNED) !== 0)
    this.#credits += packet.readUInt16LE(14)
    this.#peak = Math.max(this.#peak, this.#credits)
    if (interim) {
      pending.asyncId = packet.readBigUInt64LE(32)
      pending.chain.waiting = true
      if (pending.cancel) this.#cancel(id, pending)
    } else {
      this.#pending.delete(id)
      this.#inFlight -= pending.charge
      pending.resolve({
        status, command: pending.command, treeId: packet.readUInt32LE(36), sessionId: packet.readBigUInt64LE(40), packet,
        authentic: encrypted || (this.keys !== undefined && (flags & HeaderFlag.SIGNED) !== 0), ...(pending.request && { request: pending.request }),
      })
    }
    this.#grant()
  }

  /** Rejects replies that may have been modified on the way ([MS-SMB2] 3.2.5.1.3). */
  #authenticate(packet: Buffer, pending: Pending, status: number, signed: boolean): void {
    // Without the session the server has no key to encrypt with.
    if (!this.keys || !signed && (pending.encrypted ? status === Status.USER_SESSION_DELETED : UNSIGNED_ERRORS.includes(status))) return
    if (pending.encrypted) throw new BackendError('interoperability', `The server sent an unencrypted reply (${statusName(status)}) to an encrypted request`)
    if (!signed && !pending.signed) return
    if (!signed || !this.verify(packet)) throw new BackendError('interoperability', 'The server sent a reply without valid signature')
  }

  verify(packet: Buffer): boolean {
    const signature = Buffer.from(packet.subarray(48, 64))
    packet.fill(0, 48, 64)
    return equal(this.keys!.sign([packet]), signature)
  }

  /**
   * Oplock breaks hold up other clients until they are acknowledged. The client never asks for oplocks, but some
   * servers grant them anyway. Leases exist only on request, so their breaks concern no open file and are ignored.
   */
  #notified(packet: Buffer): void {
    if (packet.readUInt16LE(12) !== Command.OPLOCK_BREAK || packet.readUInt16LE(HEADER) !== 24) return
    const place = this.opens.get(packet.toString('hex', HEADER + 8, HEADER + 24))
    // The acknowledgment repeats the notification: new level and file id.
    if (place) this.exchange([{ command: Command.OPLOCK_BREAK, body: Buffer.from(packet.subarray(HEADER, HEADER + 24)), ...place }]).catch(() => undefined)
  }
}
