import { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { TLSSocket } from 'node:tls'
import type { Credentials, Host, PathRef, ProtocolDescriptor, SessionContext, TlsOptions } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { Mutex, throwIfAborted } from '../../core/util/async.ts'
import { isFolder } from '../../core/util/paths.ts'
import { Capabilities } from './capabilities.ts'
import { ControlConnection } from './control.ts'
import { active, DataConnectionError, passive, plainAddress } from './data.ts'
import type { DataMode, DataSetup } from './data.ts'
import { toNative } from './dialect.ts'
import type { Dialect } from './dialect.ts'
import { hostMemory } from './memory.ts'
import type { HostMemory } from './memory.ts'
import { NameCodec } from './names.ts'
import type { Argument } from './names.ts'
import { isPositive, replyError } from './reply.ts'
import type { Reply, ReplyErrorOptions } from './reply.ts'

/** Time for the server to acknowledge an aborted operation before the connection is given up. */
const ABORT_GRACE = 5_000
/** Servers may post-process an upload before they confirm it. */
const COMPLETION_TIMEOUT = 300_000

/** The server refused to start in the middle of the file. */
export class RestartError extends BackendError {}

/** A running data transfer. Exactly one of `finish` and `fail` ends it; afterwards the control connection is in sync again. */
export interface Transfer {
  readonly socket: Duplex
  /** Waits for the confirmation of the server. Rejects when it reports a failure. */
  finish(): Promise<void>
  /** Drops the data connection and returns the best explanation for the failure. */
  fail(cause: unknown): Promise<BackendError>
  /** Breaks the data connection. After an orderly end the server would take a truncated upload for a complete file. */
  drop(): void
  /** The final reply as soon as it arrives. */
  final(): Promise<Reply>
}

export interface TransferOptions extends ReplyErrorOptions {
  offset?: number
  /** Do not resume the TLS session of the control connection. */
  newSession?: boolean
}

/** Protocol engine of one session: control connection, data connections and the lock that serialises operations. */
export class FtpConnection {
  readonly host: Host
  readonly descriptor: ProtocolDescriptor
  readonly context: SessionContext
  readonly memory: HostMemory
  readonly codec: NameCodec
  readonly timeout: number
  /** Available once `open` has succeeded. */
  control!: ControlConnection
  capabilities = new Capabilities()
  /** Reply to SYST. */
  system = ''
  dialect: Dialect = 'unix'
  home = '/'
  /** Client certificate, loaded and as it is stored with the login. */
  tls: TlsOptions = {}
  certificate: Pick<Credentials, 'clientCertificate' | 'clientCertificatePassphrase'> | undefined
  /** The control connection uses TLS. */
  encrypted = false
  /** Data connections use TLS. */
  protectData = false
  /** Commands that turned out not to work here. */
  readonly unusable = new Set<string>()
  readonly #onLost: () => void
  readonly #mutex = new Mutex()
  #busy = false
  #type = ''
  /** The server may still remember an offset that no transfer has used. */
  #restarted = false
  #reuseSession: boolean
  #signal: AbortSignal | undefined
  /** Tears down the data connection of the running operation. */
  #interrupt: (() => void) | undefined

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext, onLost: () => void) {
    this.host = host
    this.descriptor = descriptor
    this.context = context
    this.#onLost = onLost
    this.memory = hostMemory(host)
    this.codec = new NameCodec(host.encoding || context.options.getString('ftp.encoding.default', 'UTF-8'), this.memory.names)
    this.timeout = context.options.getNumber('connection.timeout.seconds', 30) * 1000
    this.#reuseSession = context.options.getBoolean('ftp.tls.session.reuse', true)
  }

  /** Opens the TCP connection, with TLS from the start for implicit FTPS. */
  async open(implicit: boolean, signal?: AbortSignal): Promise<void> {
    const { hostname, port } = this.host
    const socket = await this.context.connector.connect({ host: hostname, port, timeout: this.timeout, ...(signal && { signal }), ...(implicit && { tls: this.tls }) })
    this.encrypted = implicit
    this.protectData = false
    this.capabilities = new Capabilities()
    this.#type = ''
    this.#restarted = false
    this.control = new ControlConnection(socket, {
      codec: this.codec, transcript: this.context.transcript, timeout: this.timeout,
      onClosed: () => { this.#interrupt?.(); this.#onLost() },
    })
  }

  get busy(): boolean { return this.#busy }
  /** Behind a proxy the TCP peer is not the server. */
  get direct(): boolean { return this.control.address.remotePort === this.host.port }
  /** Address for data connections. The resolved one, since the name may stand for several servers. */
  get peer(): string { return this.direct ? plainAddress(this.control.address.remoteAddress ?? this.host.hostname) : this.host.hostname }

  // ---- locking

  /** Runs one operation exclusively. On abort the caller is released at once while the connection recovers in the background. */
  run<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    return this.hold(signal, async release => { try { return await operation() } finally { release() } })
  }

  /** Like `run`, but the operation keeps the connection until it calls `release`. It is released automatically on failure. */
  hold<T>(signal: AbortSignal | undefined, operation: (release: () => void) => Promise<T>): Promise<T> {
    return raceAbort(this.#exclusive(signal, operation), signal)
  }

  async #exclusive<T>(signal: AbortSignal | undefined, operation: (release: () => void) => Promise<T>): Promise<T> {
    throwIfAborted(signal)
    const unlock = await new Promise<() => void>(resolve => { void this.#mutex.run(() => new Promise<void>(done => resolve(done))) })
    const onAbort = () => { this.control.limit(ABORT_GRACE); this.#interrupt?.() }
    let held = true
    const release = () => {
      if (!held) return
      held = false
      signal?.removeEventListener('abort', onAbort)
      this.#busy = false
      this.#signal = undefined
      this.#interrupt = undefined
      this.control.limit(undefined)
      unlock()
    }
    this.#busy = true
    this.#signal = signal
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      throwIfAborted(signal)
      if (!this.control.alive) throw this.control.error!
      return await operation(release)
    } catch (e) {
      release()
      throw e
    }
  }

  // ---- commands

  /** Sends a command and returns its final reply, whatever it is. `always` completes a sequence that must not be left halfway. */
  async command(command: string, argument?: Argument, o: { shown?: string; timeout?: number; always?: boolean } = {}): Promise<Reply> {
    if (!o.always) throwIfAborted(this.#signal)
    this.control.send(command, argument, o.shown)
    return this.control.reply(true, o.timeout)
  }

  /** Like `command`, but rejects negative replies. */
  async expect(command: string, argument?: Argument, o: ReplyErrorOptions & { timeout?: number } = {}): Promise<Reply> {
    const reply = await this.command(command, argument, o)
    if (reply.code >= 400) throw replyError(reply, o)
    return reply
  }

  /** Text argument, such as a user name. */
  text(text: string): Argument { return { text, bytes: this.codec.encode(text) } }

  /** Path argument in the syntax of the server. */
  path(ref: Pick<PathRef, 'path' | 'type'>, suffix = ''): Argument {
    const text = this.dialect === 'unix' ? ref.path : toNative(this.dialect, ref.path, isFolder(ref))
    const bytes = this.dialect === 'unix' ? this.codec.encodePath(ref.path) : this.codec.encode(text)
    return { text: text + suffix, bytes: suffix ? Buffer.concat([bytes, Buffer.from(suffix)]) : bytes }
  }

  /** Representation type: binary for files, ASCII for the listings of systems with another native character set. */
  async type(type: 'I' | 'A'): Promise<void> {
    if (this.#type === type) return
    await this.expect(`TYPE ${type}`)
    this.#type = type
  }
  /** A raw command may have changed the settings for the next transfer. */
  forgetSettings(): void {
    this.#type = ''
    this.#restarted = true
  }

  // ---- data connections

  get #modes(): DataMode[] {
    const wanted = this.host.ftpConnectMode ?? 'default'
    if (wanted === 'active') return ['active']
    const ipv6 = this.peer.includes(':')
    const modes: DataMode[] = ipv6 ? ['epsv'] : this.capabilities.has('EPSV') || !this.direct ? ['epsv', 'pasv'] : ['pasv', 'epsv']
    if (wanted === 'default' && this.direct) modes.push('active')
    const proven = modes.find(m => m === this.memory.dataMode)
    return proven ? [proven] : modes
  }

  /** Starts a command that uses a data connection, trying the possible modes until one works. */
  async transfer(command: string, argument?: Argument, o: TransferOptions = {}): Promise<Transfer> {
    let failure: BackendError | undefined
    for (const mode of this.#modes) {
      try {
        const transfer = await this.#start(mode, command, argument, o)
        this.memory.dataMode = mode
        return transfer
      } catch (e) {
        this.#interrupt = undefined
        throwIfAborted(this.#signal)
        if (!(e instanceof DataConnectionError)) throw e
        this.context.log.debug('Data connection failed', { mode, error: e.message })
        failure ??= e
        if (!this.control.alive) break
      }
    }
    this.memory.dataMode = undefined
    throw failure!
  }

  async #start(mode: DataMode, command: string, argument: Argument | undefined, o: TransferOptions): Promise<Transfer> {
    const setup = mode === 'active' ? await active(this) : await passive(this, mode, this.#signal)
    this.#interrupt = setup.close
    let final: Promise<Reply> | undefined
    // Without a timeout: it is set when the server is expected to answer.
    const nextFinal = () => final ??= this.control.reply(true, 0)
    try {
      if (o.offset || this.#restarted) {
        const reply = await this.command(`REST ${o.offset ?? 0}`)
        if (o.offset && reply.code >= 400) throw new RestartError('unsupported', reply.text, { status: reply.code })
        this.#restarted = reply.code < 400
      }
      throwIfAborted(this.#signal)
      this.control.send(command, argument)
      const first = await this.control.reply(false)
      if (first.code < 300) this.#restarted = false
      if (first.code === 425) throw new DataConnectionError(replyError(first), 'connection-refused')
      if (first.code >= 300) throw replyError(first, o)
      if (first.code >= 200) final = Promise.resolve(first)
    } catch (e) {
      setup.close()
      throw e
    }
    let raw: Duplex | undefined
    let socket: Duplex | undefined
    const drop = () => {
      // Many servers do not mind when only the end of the TLS stream is missing.
      if (raw instanceof Socket && !(raw instanceof TLSSocket) && !raw.destroyed) raw.resetAndDestroy()
      socket?.destroy()
      setup.close()
    }
    const fail = async (cause: unknown): Promise<BackendError> => {
      this.#interrupt = undefined
      // The end of the control connection also closes the data connection.
      const lost = this.control.error
      drop()
      const reply = nextFinal()
      this.control.deadline(ABORT_GRACE)
      const { code, error } = await reply.then(r => ({ code: r.code, error: r.code >= 400 ? replyError(r, o) : undefined }), () => ({ code: 0, error: undefined }))
      if (lost) return lost
      if (this.control.error?.code === 'canceled') return this.control.error
      if (cause instanceof BackendError && cause.code !== 'connection-lost' && cause.code !== 'ssl-failure') return cause
      if (code === 425) return new DataConnectionError(error!, 'connection-refused')
      return error ?? toBackendError(cause, { fallback: 'connection-lost' })
    }
    try {
      // The server may give up instead of connecting to us.
      raw = await (mode !== 'active' ? setup.accept() : Promise.race([setup.accept(), nextFinal().then(r => {
        if (r.code >= 400) throw new DataConnectionError(replyError(r), 'connection-refused')
        return setup.accept()
      })]))
    } catch (e) {
      throw await fail(e)
    }
    let connected = raw
    if (this.protectData) {
      const session = this.#reuseSession && !o.newSession ? this.control.tlsSession : undefined
      try {
        connected = await this.context.connector.upgrade(raw, this.host.hostname, { ...this.tls, port: this.host.port, ...(session && { session }) })
        connected.on('error', () => { /* seen by the reader or writer of the stream */ })
      } catch (e) {
        const error = await fail(e)
        throwIfAborted(this.#signal)
        if (!session || !this.control.alive || error.code === 'certificate-rejected') throw error
        this.context.log.debug('TLS session was not accepted for the data connection', { error: error.message })
        // Other failures say nothing about the session, and some servers insist on it.
        if (error.code === 'ssl-failure') this.#reuseSession = false
        return this.#start(mode, command, argument, { ...o, newSession: true })
      }
    }
    socket = connected
    this.#interrupt = drop
    return {
      socket: connected, final: nextFinal, fail, drop,
      finish: async () => {
        const pending = nextFinal()
        this.control.deadline(COMPLETION_TIMEOUT)
        const reply = await pending
        this.#interrupt = undefined
        setup.close()
        connected.destroy()
        if (!isPositive(reply)) throw replyError(reply, o)
      },
    }
  }

  /** Says goodbye when the connection is idle and closes it. */
  async close(): Promise<void> {
    if (!this.#busy && this.control?.alive) {
      this.control.limit(1000)
      await this.command('QUIT').catch(() => undefined)
    }
    this.destroy()
  }

  /** Closes the connection at once; a running operation is canceled. */
  destroy(): void { this.control?.destroy(new BackendError('canceled')) }
}

/** Rejects with `canceled` as soon as the signal aborts, even though `task` is still cleaning up. */
export function raceAbort<T>(task: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BackendError('canceled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    task.then(resolve, e => reject(signal?.aborted ? new BackendError('canceled') : toBackendError(e))).finally(() => signal?.removeEventListener('abort', onAbort))
  })
}
