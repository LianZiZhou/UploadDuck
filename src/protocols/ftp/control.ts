import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { Connector, TlsOptions, TranscriptListener } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { ReplyParser } from './reply.ts'
import type { Argument, NameCodec } from './names.ts'
import type { Reply } from './reply.ts'

export const MAX_LINE = 1024 * 1024
/** Replies nobody has asked for. */
const MAX_QUEUED = 100

export interface ControlOptions {
  codec: NameCodec
  transcript: TranscriptListener
  /** Milliseconds to wait for a reply. */
  timeout: number
  onClosed(): void
}

/** The control connection: sends commands and hands out replies in order. One command is outstanding at a time. */
export class ControlConnection {
  /** Latest resumable TLS session, for the data connections. */
  tlsSession: Uint8Array | undefined
  /** Upper bound for all reply timeouts, used to resynchronise quickly after an abort. */
  #limit = Infinity
  #socket: Duplex
  readonly #options: ControlOptions
  readonly #parser = new ReplyParser()
  #partial: Buffer[] = []
  #partialSize = 0
  #greeted = false
  #replies: Reply[] = []
  /** Argument of the last command when it must not be shown. */
  #secret: string | undefined
  #waiter: { final: boolean; resolve(r: Reply): void; reject(e: BackendError): void } | undefined
  #timer: NodeJS.Timeout | undefined
  #error: BackendError | undefined
  readonly #listeners = {
    data: (chunk: Buffer) => this.#receive(chunk),
    end: () => this.destroy(),
    close: () => this.destroy(),
    error: (e: unknown) => this.destroy(toBackendError(e, { fallback: 'connection-lost' })),
    session: (session: Uint8Array) => { this.tlsSession = session },
  }

  constructor(socket: Duplex, options: ControlOptions) {
    this.#options = options
    this.#socket = socket
    this.#attach(socket)
  }

  get alive(): boolean { return this.#error === undefined }
  get error(): BackendError | undefined { return this.#error }
  /** Addresses of the TCP connection, undefined for exotic transports. */
  get address(): Partial<Pick<Socket, 'remoteAddress' | 'remotePort' | 'localAddress'>> { return this.#socket as Partial<Socket> }

  /** Sends one command line. `shown` replaces a secret argument in the transcript. */
  send(command: string, argument?: Argument, shown?: string): void {
    const head = this.#options.codec.encode(argument ? command + ' ' : command)
    const line = Buffer.concat([head, argument?.bytes ?? Buffer.alloc(0)])
    if ([10, 13, 0].some(b => line.includes(b))) throw new BackendError('invalid-argument', 'Line breaks are not allowed in commands and file names')
    if (this.#error) throw this.#error
    this.#secret = shown === undefined ? undefined : argument?.text
    // Whatever is left over does not belong to this command.
    this.#replies = []
    this.#options.transcript('request', argument ? `${command} ${shown ?? argument.text}` : command)
    this.#socket.write(Buffer.concat([line, Buffer.from('\r\n')]))
  }

  /** Next reply, `final` skips preliminary ones. A timeout closes the connection because replies can no longer be assigned; 0 waits forever. */
  reply(final: boolean, timeout = this.#options.timeout): Promise<Reply> {
    for (let queued = this.#replies.shift(); queued; queued = this.#replies.shift()) if (!final || queued.code >= 200) return Promise.resolve(queued)
    if (this.#error) return Promise.reject(this.#error)
    return new Promise((resolve, reject) => {
      this.#waiter = { final, resolve, reject }
      this.deadline(timeout)
    })
  }

  /** Restarts the timeout of the pending `reply`. */
  deadline(timeout = this.#options.timeout): void {
    clearTimeout(this.#timer)
    const ms = Math.min(timeout || Infinity, this.#limit)
    if (!this.#waiter || ms === Infinity) return
    this.#timer = setTimeout(() => this.destroy(new BackendError('connection-timeout', 'The server did not reply in time')), ms)
  }

  /** Bounds the current and all following waits; undefined lifts the bound. */
  limit(ms: number | undefined): void {
    this.#limit = ms ?? Infinity
    if (ms !== undefined) this.deadline(ms)
  }

  /** Continues with TLS on the same connection. */
  async secure(connector: Connector, hostname: string, options: TlsOptions): Promise<void> {
    const plain = this.#socket
    for (const [event, listener] of Object.entries(this.#listeners)) plain.off(event, listener)
    plain.on('error', () => { /* reported by the TLS socket */ })
    let socket: Duplex
    try {
      // Data injected before the handshake must not be taken for replies of the authenticated server.
      if (this.#partialSize || this.#replies.length || this.#parser.pending) throw new BackendError('ssl-failure', 'Unexpected data before the TLS handshake')
      socket = await connector.upgrade(plain, hostname, options)
    } catch (e) {
      this.destroy(toBackendError(e))
      throw this.#error!
    }
    this.#socket = socket
    if (this.#error) { socket.destroy(); throw this.#error }
    this.#attach(socket)
  }

  /** Closes the connection. Pending and later calls fail with `error`. */
  destroy(error?: BackendError): void {
    if (this.#error) return
    this.#error = error ?? new BackendError('connection-lost', 'The server closed the connection')
    clearTimeout(this.#timer)
    this.#socket.destroy()
    this.#waiter?.reject(this.#error)
    this.#waiter = undefined
    this.#options.onClosed()
  }

  #attach(socket: Duplex): void {
    this.tlsSession = (socket as { getSession?(): Uint8Array | undefined }).getSession?.()
    for (const [event, listener] of Object.entries(this.#listeners)) socket.on(event, listener)
  }

  #receive(chunk: Buffer): void {
    let start = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      const line = Buffer.concat([...this.#partial, chunk.subarray(start, end)])
      this.#partial = []
      this.#partialSize = 0
      start = end + 1
      this.#line(line.at(-1) === 13 ? line.subarray(0, -1) : line)
      if (this.#error) return
    }
    if (start < chunk.length) {
      this.#partial.push(chunk.subarray(start))
      this.#partialSize += chunk.length - start
      if (this.#partialSize > MAX_LINE) this.destroy(new BackendError('interoperability', 'The reply of the server is too long'))
    }
  }

  #line(bytes: Buffer): void {
    const { text: received, raw } = this.#options.codec.decode(bytes)
    // Some servers repeat what they do not understand.
    const text = this.#secret ? received.slice(0, 4) + received.slice(4).replaceAll(this.#secret, '********') : received
    this.#options.transcript('response', text)
    let reply: Reply | null | undefined
    try { reply = this.#parser.push(text, raw !== undefined) } catch (e) { return this.destroy(toBackendError(e)) }
    if (reply === null) {
      if (!this.#greeted && text.trim()) this.destroy(new BackendError('interoperability', `This is not an FTP server: ${text.slice(0, 200)}`))
      return
    }
    this.#greeted = true
    if (!reply) return
    if (reply.code === 421) return this.destroy(new BackendError('connection-lost', reply.text, { status: 421 }))
    const waiter = this.#waiter
    if (!waiter) {
      if (this.#replies.push(reply) > MAX_QUEUED) this.destroy(new BackendError('interoperability', 'The server sends replies without commands'))
      return
    }
    if (waiter.final && reply.code < 200) return
    this.#waiter = undefined
    clearTimeout(this.#timer)
    waiter.resolve(reply)
  }
}
