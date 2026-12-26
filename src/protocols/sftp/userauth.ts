import type { Client } from 'ssh2'
import { BackendError } from '../../core/errors.ts'
import { string, uint32, uint8 } from './wire.ts'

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

interface Internals {
  _remoteVer?: string
  _protocol: {
    _handlers: Record<string, ((...args: never[]) => void) | undefined>
    /** Tells which method a method specific message belongs to. */
    _authsQueue: string[]
    _kex: { sessionID: Buffer }
    _packetRW: { write: { allocStart: number; alloc(length: number): Buffer; finalize(packet: Buffer): Buffer } }
    _cipher: { encrypt(packet: Buffer): void }
  }
}

const REQUEST = 50, INFO_RESPONSE = 61
/** Servers may wait for the confirmation on a phone before they answer; they usually give up after two minutes themselves. */
const REPLY_TIMEOUT = 150_000

export class UserAuth {
  readonly #internals: Internals
  #waiting: { resolve(reply: AuthReply): void; reject(e: BackendError): void } | undefined
  #failed: BackendError | undefined
  /** Signature algorithms announced by the server. */
  algorithms: string[] | undefined

  /** Has to be called right after `client.connect`, before the first packet arrives. */
  constructor(client: Client) {
    this.#internals = client as unknown as Internals
    const handlers = this.#internals._protocol._handlers
    const success = handlers.USERAUTH_SUCCESS as (() => void) | undefined
    Object.assign(handlers, {
      EXT_INFO: (_: unknown, extensions: { name: string; algs: string[] }[]) => { this.algorithms ??= extensions.find(e => e.name === 'server-sig-algs')?.algs },
      USERAUTH_SUCCESS: () => { success?.(); this.#settle({ kind: 'success' }) },
      USERAUTH_FAILURE: (_: unknown, methods: string[], partial: boolean) => this.#settle({ kind: 'failure', methods, partial }),
      USERAUTH_PK_OK: () => this.#settle({ kind: 'key-accepted' }),
      USERAUTH_INFO_REQUEST: (_: unknown, name: string, instruction: string, prompts: { prompt: string; echo: boolean }[]) => this.#settle({ kind: 'prompts', name, instruction, prompts }),
      USERAUTH_PASSWD_CHANGEREQ: (_: unknown, prompt: string) => this.#settle({ kind: 'password-change', prompt }),
    })
  }

  /** Software version of the server, e.g. `OpenSSH_9.6`. */
  get serverVersion(): string { return this.#internals._remoteVer ?? '' }

  none(user: string): Promise<AuthReply> { return this.#request(user, 'none') }
  password(user: string, password: string, replacement?: string): Promise<AuthReply> {
    return this.#request(user, 'password', uint8(replacement === undefined ? 0 : 1), string(password), ...replacement === undefined ? [] : [string(replacement)])
  }
  interactive(user: string): Promise<AuthReply> { return this.#request(user, 'keyboard-interactive', string(''), string('')) }
  answer(responses: string[]): Promise<AuthReply> { return this.#send(Buffer.concat([uint8(INFO_RESPONSE), uint32(responses.length), ...responses.map(string)])) }
  /** Asks whether the key is acceptable. */
  offerKey(user: string, algorithm: string, blob: Buffer): Promise<AuthReply> { return this.#request(user, 'publickey', uint8(0), string(algorithm), string(blob)) }
  async publicKey(user: string, algorithm: string, blob: Buffer, sign: (data: Buffer) => Promise<Buffer>): Promise<AuthReply> {
    const fields = [uint8(1), string(algorithm), string(blob)]
    const signature = await sign(Buffer.concat([string(this.#internals._protocol._kex.sessionID), request(user, 'publickey', ...fields)]))
    return this.#request(user, 'publickey', ...fields, string(signature))
  }

  /** The connection ended. */
  fail(e: BackendError): void {
    this.#failed = e
    this.#waiting?.reject(e)
    this.#waiting = undefined
  }

  #settle(reply: AuthReply): void {
    this.#waiting?.resolve(reply)
    this.#waiting = undefined
  }
  #request(user: string, method: string, ...fields: Buffer[]): Promise<AuthReply> {
    this.#internals._protocol._authsQueue.push(method)
    return this.#send(request(user, method, ...fields))
  }
  #send(payload: Buffer): Promise<AuthReply> {
    return new Promise((resolve, reject) => {
      if (this.#failed) return reject(this.#failed)
      const timer = setTimeout(() => this.fail(new BackendError('connection-timeout', 'The server does not answer the login request')), REPLY_TIMEOUT)
      this.#waiting = { resolve: reply => { clearTimeout(timer); resolve(reply) }, reject: e => { clearTimeout(timer); reject(e) } }
      const { _packetRW: { write }, _cipher } = this.#internals._protocol
      const packet = write.alloc(payload.length)
      packet.set(payload, write.allocStart)
      _cipher.encrypt(write.finalize(packet))
    })
  }
}

const request = (user: string, method: string, ...fields: Buffer[]): Buffer => Buffer.concat([uint8(REQUEST), string(user), string('ssh-connection'), string(method), ...fields])
