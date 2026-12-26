import type { Client } from 'ssh2'
import handlers from 'ssh2/lib/protocol/handlers.js'
import { BackendError } from '../../core/errors.ts'
import type { Initiator } from '../../core/kerberos/index.ts'
import { string, uint32, uint8, WireReader } from './wire.ts'

/**
 * SSH user authentication (RFC 4252, 4256) on the connection of an ssh2 client.
 * The authentication of ssh2 itself cannot express certificates, security keys and signature algorithms, and loses
 * the remaining methods when an agent key is only partially sufficient. This file holds all uses of ssh2 internals.
 */
export type AuthReply =
  | { kind: 'success' }
  | AuthFailure
  | { kind: 'key-accepted' }
  | { kind: 'prompts'; name: string; instruction: string; prompts: { prompt: string; echo: boolean }[] }
  | { kind: 'password-change'; prompt: string }
export interface AuthFailure { kind: 'failure'; methods: string[]; partial: boolean }
/** Answers in the middle of a login with `gssapi-with-mic`. */
type GssapiReply = { kind: 'mechanism'; data: Buffer } | { kind: 'token'; data: Buffer }

export interface Protocol {
  _handlers: Record<string, ((...args: never[]) => void) | undefined>
  /** Tells which method a method specific message belongs to. */
  _authsQueue: string[]
  /** Set while keys are exchanged. */
  _kexinit?: Buffer
  /** Payloads that wait for the end of the key exchange. */
  _queue?: Buffer[]
  _kex: { sessionID: Buffer }
  _packetRW: { write: { allocStart: number; alloc(length: number): Buffer; finalize(packet: Buffer): Buffer } }
  _cipher: { encrypt(packet: Buffer): void }
}
interface Internals { _remoteVer?: string; _protocol: Protocol }

const REQUEST = 50, INFO_RESPONSE = 61
const GSSAPI = 'gssapi-with-mic'
/** Kerberos 5 as DER of its object identifier. */
const KERBEROS = Buffer.from('06092a864886f712010202', 'hex')
const GssapiMessage = { MECHANISM: 60, TOKEN: 61, ERROR: 64, ERROR_TOKEN: 65, MIC: 66 } as const
// ssh2 does not know these messages: it ends the connection or ignores them.
for (const type of [GssapiMessage.MECHANISM, GssapiMessage.TOKEN, GssapiMessage.ERROR, GssapiMessage.ERROR_TOKEN]) {
  const original = handlers[type]
  handlers[type] = (protocol, payload) => {
    if (protocol._authsQueue[0] !== GSSAPI) return original?.(protocol, payload)
    const handler = protocol._handlers.USERAUTH_GSSAPI as ((protocol: Protocol, type: number, data: Buffer) => void) | undefined
    handler?.(protocol, type, payload.subarray(1))
  }
}
/** Servers may wait for the confirmation on a phone before they answer; they usually give up after two minutes themselves. */
const REPLY_TIMEOUT = 150_000

export class UserAuth {
  readonly #internals: Internals
  /** The host key is accepted, and what is sent is encrypted. */
  #secure = false
  #waiting: { resolve(reply: AuthReply | GssapiReply): void; reject(e: BackendError): void } | undefined
  /** Token that explains why the server refuses the ticket; a failure message follows. */
  #errorToken: Buffer | undefined
  #failed: BackendError | undefined
  /** Signature algorithms announced by the server. */
  algorithms: string[] | undefined

  /** Has to be called right after `client.connect`, before the first packet arrives. */
  constructor(client: Client) {
    this.#internals = client as unknown as Internals
    const handlers = this.#internals._protocol._handlers
    // ssh2 processes what follows the new keys of the server although the host key is still being verified, and would answer
    // without encryption. Only the extensions may come this early.
    client.once('handshake', () => { this.#secure = true })
    const success = handlers.USERAUTH_SUCCESS as (() => void) | undefined
    Object.assign(handlers, {
      EXT_INFO: (_: unknown, extensions: { name: string; algs: string[] }[]) => { this.algorithms ??= extensions.find(e => e.name === 'server-sig-algs')?.algs },
      USERAUTH_SUCCESS: () => { success?.(); this.#settle({ kind: 'success' }) },
      USERAUTH_FAILURE: (_: unknown, methods: string[], partial: boolean) => this.#settle({ kind: 'failure', methods, partial }),
      USERAUTH_PK_OK: () => this.#settle({ kind: 'key-accepted' }),
      USERAUTH_INFO_REQUEST: (_: unknown, name: string, instruction: string, prompts: { prompt: string; echo: boolean }[]) => this.#settle({ kind: 'prompts', name, instruction, prompts }),
      USERAUTH_PASSWD_CHANGEREQ: (_: unknown, prompt: string) => this.#settle({ kind: 'password-change', prompt }),
      USERAUTH_GSSAPI: (_: unknown, type: number, data: Buffer) => this.#onGssapi(type, data),
    })
    for (const [name, handler] of Object.entries(handlers)) {
      if (!handler || name === 'EXT_INFO' || name === 'DISCONNECT') continue
      handlers[name] = (...args) => {
        if (!this.#secure) throw tooEarly()
        handler(...args)
      }
    }
  }

  /** Software version of the server, e.g. `OpenSSH_9.6`. */
  get serverVersion(): string { return this.#internals._remoteVer ?? '' }

  none(user: string): Promise<AuthReply> { return this.#authenticate(user, 'none') }
  password(user: string, password: string, replacement?: string): Promise<AuthReply> {
    return this.#authenticate(user, 'password', uint8(replacement === undefined ? 0 : 1), string(password), ...replacement === undefined ? [] : [string(replacement)])
  }
  interactive(user: string): Promise<AuthReply> { return this.#authenticate(user, 'keyboard-interactive', string(''), string('')) }
  answer(responses: string[]): Promise<AuthReply> { return this.#send(Buffer.concat([uint8(INFO_RESPONSE), uint32(responses.length), ...responses.map(string)])) as Promise<AuthReply> }
  /** Asks whether the key is acceptable. */
  offerKey(user: string, algorithm: string, blob: Buffer): Promise<AuthReply> { return this.#authenticate(user, 'publickey', uint8(0), string(algorithm), string(blob)) }
  async publicKey(user: string, algorithm: string, blob: Buffer, sign: (data: Buffer) => Promise<Buffer>): Promise<AuthReply> {
    const fields = [uint8(1), string(algorithm), string(blob)]
    const signature = await sign(Buffer.concat([string(this.#internals._protocol._kex.sessionID), request(user, 'publickey', ...fields)]))
    return this.#authenticate(user, 'publickey', ...fields, string(signature))
  }

  /**
   * `gssapi-with-mic` (RFC 4462, section 3). Rejects when either side finds fault with the other's token; the connection remains
   * usable for other methods, as the next request ends this one.
   */
  async gssapi(user: string, initiator: Initiator): Promise<AuthReply> {
    this.#errorToken = undefined
    let reply: AuthReply | GssapiReply = await this.#request(user, GSSAPI, uint32(1), string(KERBEROS))
    if (reply.kind === 'mechanism' && !reply.data.equals(KERBEROS)) throw new BackendError('interoperability', 'The server selected an authentication mechanism that was not offered')
    while (reply.kind === 'mechanism' || reply.kind === 'token') {
      const token = initiator.step(reply.kind === 'token' ? reply.data : undefined)
      // The signature covers the session, so that nobody can use the login for another connection.
      const message = token ? [uint8(GssapiMessage.TOKEN), string(token)]
        : [uint8(GssapiMessage.MIC), string(initiator.mic(Buffer.concat([string(this.#internals._protocol._kex.sessionID), request(user, GSSAPI)])))]
      reply = await this.#send(Buffer.concat(message))
    }
    // Throws the reason of the server.
    if (reply.kind === 'failure' && this.#errorToken && !initiator.established) initiator.step(this.#errorToken)
    return reply
  }
  #onGssapi(type: number, data: Buffer): void {
    // Explains nothing that a user could understand, and is followed by a failure.
    if (type === GssapiMessage.ERROR) return
    let value: Buffer
    try { value = Buffer.from(new WireReader(data).string()) } catch (e) { return this.fail(e as BackendError) }
    if (type === GssapiMessage.ERROR_TOKEN) this.#errorToken = value
    else this.#settle({ kind: type === GssapiMessage.TOKEN ? 'token' : 'mechanism', data: value })
  }

  /** The connection ended. */
  fail(e: BackendError): void {
    this.#failed = e
    this.#waiting?.reject(e)
    this.#waiting = undefined
  }

  #settle(reply: AuthReply | GssapiReply): void {
    this.#waiting?.resolve(reply)
    this.#waiting = undefined
  }
  /** Methods other than GSSAPI never get its replies. */
  #authenticate(user: string, method: string, ...fields: Buffer[]): Promise<AuthReply> { return this.#request(user, method, ...fields) as Promise<AuthReply> }
  #request(user: string, method: string, ...fields: Buffer[]): Promise<AuthReply | GssapiReply> {
    // There is only one request at a time. Requests to change a password would stay in the queue.
    this.#internals._protocol._authsQueue.splice(0, Infinity, method)
    return this.#send(request(user, method, ...fields))
  }
  #send(payload: Buffer): Promise<AuthReply | GssapiReply> {
    return new Promise((resolve, reject) => {
      if (this.#failed) return reject(this.#failed)
      // The only way out for user names and passwords, so this holds even if a message slips through above.
      if (!this.#secure) return reject(tooEarly())
      const timer = setTimeout(() => this.fail(new BackendError('connection-timeout', 'The server does not answer the login request')), REPLY_TIMEOUT)
      this.#waiting = { resolve: reply => { clearTimeout(timer); resolve(reply) }, reject: e => { clearTimeout(timer); reject(e) } }
      const protocol = this.#internals._protocol
      if (protocol._kexinit) return void (protocol._queue ??= []).push(payload)
      const { _packetRW: { write }, _cipher } = protocol
      const packet = write.alloc(payload.length)
      packet.set(payload, write.allocStart)
      _cipher.encrypt(write.finalize(packet))
    })
  }
}

const tooEarly = (): BackendError => new BackendError('interoperability', 'The server has not waited for the end of the key exchange')
const request = (user: string, method: string, ...fields: Buffer[]): Buffer => Buffer.concat([uint8(REQUEST), string(user), string('ssh-connection'), string(method), ...fields])
