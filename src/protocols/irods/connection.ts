import { randomBytes } from 'node:crypto'
import type { SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { Mutex, throwIfAborted } from '../../core/util/async.ts'
import type { Config, Policy } from './config.ts'
import { irodsError } from './errors.ts'
import type { Element, Field } from './packing.ts'
import { childOf, numberOf, pack, packJson, textOf, unpack, unpackJson } from './packing.ts'
import { Wire } from './wire.ts'

/** API numbers. */
export const API = {
  DATA_OBJ_OPEN: 602, DATA_OBJ_UNLINK: 615, DATA_OBJ_RENAME: 627, DATA_OBJ_CHKSUM: 629, DATA_OBJ_CLOSE: 673, DATA_OBJ_LSEEK: 674,
  DATA_OBJ_READ: 675, DATA_OBJ_WRITE: 676, RM_COLL: 679, COLL_CREATE: 681, DATA_OBJ_COPY: 696, GET_MISC_SVR_INFO: 700, GEN_QUERY: 702,
  AUTH_REQUEST: 703, AUTH_RESPONSE: 704, MOD_AVU_METADATA: 706, MOD_ACCESS_CONTROL: 707, PAM_AUTH_REQUEST: 725, AUTH_PLUG_REQ: 1201,
  GET_FILE_DESCRIPTOR_INFO: 20000, REPLICA_CLOSE: 20004, TOUCH: 20007, AUTHENTICATION: 110000,
} as const
export type ApiName = keyof typeof API

/** Progress reports of a recursive removal; the server waits for an acknowledgement. */
const COLL_STAT = 99999996
const COLL_STAT_REPLY = 99999997

const NEGOTIATE = 'request_server_negotiation'
/** Servers from 4.2.9 on treat apostrophes correctly when the client is at least as new. */
const CLIENT_VERSION = 'rods4.3.2'
const MAX_HEADER = 1088
/** Milliseconds. */
const CLOSE_TIMEOUT = 2000
/** Bytes of the packed part of a message. The largest are pages of a query, with 256 rows of a few thousand characters. */
const MAX_MESSAGE = 32 * 1024 * 1024
const MAX_DETAIL = 500

export type Version = readonly [number, number, number]
interface Message { type: string; info: number; body: Buffer; error: Buffer; stream: Buffer }
export interface Reply { status: number; body: Element | undefined; stream: Buffer }

export interface CallOptions {
  signal?: AbortSignal | undefined
  /** Sent after the message. */
  stream?: Buffer
  /** Largest number of raw bytes that may come with the reply. */
  expect?: number
  /** The server may need long; there is no timeout, and cancelling drops the connection. */
  patient?: boolean
  /** Remote path for error messages. */
  path?: string
}

export interface Target { host: string; port: number; user: string; userZone: string }

export class IrodsConnection {
  readonly #wire: Wire
  readonly #queue = new Mutex()
  readonly #transcript: SessionContext['transcript']
  version: Version = [0, 0, 0]
  /** TLS is active. */
  secure = false

  private constructor(wire: Wire, transcript: SessionContext['transcript']) {
    this.#wire = wire
    this.#transcript = transcript
  }

  /** Connects and negotiates TLS; the caller authenticates. */
  static async open(context: SessionContext, target: Target, config: Config, policy: Policy, signal?: AbortSignal): Promise<IrodsConnection> {
    const socket = await context.connector.connect({ host: target.host, port: target.port, ...(signal && { signal }) })
    const wire = new Wire(socket, config.timeout)
    const connection = new IrodsConnection(wire, context.transcript)
    const onAbort = () => wire.destroy(new BackendError('canceled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      throwIfAborted(signal)
      await connection.#start(target, policy)
      if (connection.secure) await connection.#secure(context, target, config)
      return connection
    } catch (e) {
      wire.destroy()
      throw toBackendError(e)
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  get alive(): boolean { return this.#wire.alive }
  set onLost(listener: () => void) { this.#wire.onLost = listener }

  atLeast(major: number, minor: number, patch: number): boolean {
    const [a, b, c] = this.version
    return a !== major ? a > major : b !== minor ? b > minor : c >= patch
  }

  /** One request and its reply. Rejects for negative status codes. */
  async call(api: ApiName, body: string, options: CallOptions = {}): Promise<Reply> {
    const { signal } = options
    throwIfAborted(signal)
    let started = false
    const reply = this.#queue.run(async () => {
      throwIfAborted(signal)
      started = true
      return this.#exchange(api, body, options)
    })
    if (!signal) return reply
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        // A short request is completed in the background, which keeps the connection usable.
        if (started && options.patient) this.#wire.destroy()
        reject(new BackendError('canceled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      reply.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  /** Newer interfaces take and return JSON. */
  async callJson(api: ApiName, body: unknown, options: CallOptions = {}): Promise<Record<string, unknown>> {
    const reply = await this.call(api, packJson(body), options)
    return reply.body ? unpackJson(reply.body) : {}
  }

  /** Lets a running request finish, says goodbye and closes. */
  async close(): Promise<void> {
    if (!this.alive) return
    const timer = setTimeout(() => this.destroy(), CLOSE_TIMEOUT)
    await this.#queue.run(async () => this.#send('RODS_DISCONNECT', '', 0)).catch(() => undefined)
    clearTimeout(timer)
    this.#wire.end()
  }

  destroy(): void { this.#wire.destroy() }

  async #exchange(api: ApiName, body: string, { stream, expect = 0, patient = false, path }: CallOptions): Promise<Reply> {
    this.#transcript('request', `${api}${path === undefined ? '' : ` ${printable(path)}`}${stream ? ` (${stream.length} bytes)` : ''}`)
    await this.#send('RODS_API_REQ', body, API[api], stream)
    let message = await this.#receive(patient, expect)
    while (message.info === COLL_STAT) {
      const acknowledgement = Buffer.alloc(4)
      acknowledgement.writeInt32BE(COLL_STAT_REPLY)
      await this.#wire.write(acknowledgement)
      message = await this.#receive(patient, expect)
    }
    if (message.type !== 'RODS_API_REPLY') { this.destroy(); throw unexpected(message.type) }
    this.#transcript('response', `${api} ${message.info}`)
    if (message.info < 0) throw irodsError(message.info, this.#detail(message.error), path)
    return { status: message.info, body: this.#parse(message.body), stream: message.stream }
  }

  async #start(target: Target, policy: Policy): Promise<void> {
    this.#transcript('request', `RODS_CONNECT ${target.user}#${target.userZone}`)
    await this.#send('RODS_CONNECT', pack('StartupPack_PI', [
      ['irodsProt', 1], ['reconnFlag', 0], ['connectCnt', 0],
      ['proxyUser', target.user], ['proxyRcatZone', target.userZone], ['clientUser', target.user], ['clientRcatZone', target.userZone],
      ['relVersion', CLIENT_VERSION], ['apiVersion', 'd'], ['option', NEGOTIATE],
    ]), 0)
    let message = await this.#receive()
    if (message.type === 'RODS_CS_NEG_T') {
      const offer = this.#parse(message.body)
      const server = textOf(offer, 'result')
      const result = numberOf(offer, 'status') === 1 ? negotiate(policy, server) : undefined
      this.#transcript('info', `Negotiation: client ${policy}, server ${printable(server.slice(0, 64))}, result ${result ?? 'failure'}`)
      await this.#send('RODS_CS_NEG_T', pack('CS_NEG_PI', [['status', result ? 1 : 0], ['result', result ? `cs_neg_result_kw=${result};` : 'CS_NEG_FAILURE']]), 0)
      if (!result) {
        throw new BackendError('ssl-failure', policy === 'CS_NEG_REQUIRE' ? 'The server refuses encrypted connections, which this connection requires'
          : 'The server requires an encrypted connection. Set Client Server Negotiation to CS_NEG_REQUIRE.')
      }
      this.secure = result === 'CS_NEG_USE_SSL'
      message = await this.#receive()
    } else if (policy === 'CS_NEG_REQUIRE' && message.type === 'RODS_VERSION') {
      const status = numberOf(this.#parse(message.body), 'status')
      throw status < 0 ? irodsError(status) : new BackendError('ssl-failure', 'The server does not support encrypted connections')
    }
    if (message.type !== 'RODS_VERSION') throw unexpected(message.type)
    const version = this.#parse(message.body)
    const status = numberOf(version, 'status')
    if (status < 0) throw irodsError(status)
    const release = textOf(version, 'relVersion')
    this.#transcript('response', `RODS_VERSION ${printable(release.slice(0, 64))}`)
    const [, major, minor, patch] = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(release) ?? []
    this.version = [Number(major ?? 0), Number(minor ?? 0), Number(patch ?? 0)]
  }

  /** TLS handshake, followed by the parameters and the key that encrypt server-to-client ports (which are not used). */
  async #secure(context: SessionContext, target: Target, { encryption }: Config): Promise<void> {
    await this.#wire.upgrade(socket => context.connector.upgrade(socket, target.host, { port: target.port }))
    await this.#wire.write(header(encryption.algorithm, encryption.keySize, encryption.saltSize, encryption.hashRounds, 0))
    await this.#wire.write(Buffer.concat([header('SHARED_SECRET', encryption.keySize, 0, 0, 0), randomBytes(encryption.keySize)]))
  }

  async #send(type: string, body: string, info: number, stream?: Buffer): Promise<void> {
    const message = Buffer.from(body)
    await this.#wire.write(Buffer.concat([header(type, message.length, 0, stream?.length ?? 0, info), message]))
    if (stream?.length) await this.#wire.write(stream)
  }

  async #receive(patient = false, expect = 0): Promise<Message> {
    try {
      const length = (await this.#wire.read(4, patient)).readInt32BE()
      if (length <= 0 || length > MAX_HEADER) throw new BackendError('interoperability', 'The server does not speak the iRODS protocol')
      const head = unpack((await this.#wire.read(length)).toString('utf8'))
      const [body, error, stream] = ['msgLen', 'errorLen', 'bsLen'].map(name => numberOf(head, name)) as [number, number, number]
      if (Math.min(body, error, stream) < 0 || body + error > MAX_MESSAGE || stream > expect) throw new BackendError('interoperability', 'The server sent a message of invalid length')
      return {
        type: textOf(head, 'type'), info: numberOf(head, 'intInfo'),
        body: await this.#wire.read(body), error: await this.#wire.read(error), stream: await this.#wire.read(stream),
      }
    } catch (e) {
      // The position in the byte stream is unknown now.
      this.destroy()
      throw e
    }
  }

  #parse(data: Buffer): Element | undefined {
    const text = data.toString('utf8').replace(/\0+$/, '')
    return text ? unpack(text, !this.atLeast(4, 2, 9)) : undefined
  }

  #detail(data: Buffer): string | undefined {
    try { return printable(textOf(childOf(this.#parse(data), 'RErrMsg_PI'), 'msg')).trim().slice(0, MAX_DETAIL) || undefined } catch { return undefined }
  }
}

function header(type: string, message: number, error: number, stream: number, info: number): Buffer {
  const fields: Field[] = [['type', type], ['msgLen', message], ['errorLen', error], ['bsLen', stream], ['intInfo', info]]
  const text = Buffer.from(pack('MsgHeader_PI', fields))
  const length = Buffer.alloc(4)
  length.writeInt32BE(text.length)
  return Buffer.concat([length, text])
}

function negotiate(client: Policy, server: string): 'CS_NEG_USE_SSL' | 'CS_NEG_USE_TCP' | undefined {
  if (server !== 'CS_NEG_REQUIRE' && server !== 'CS_NEG_DONT_CARE' && server !== 'CS_NEG_REFUSE') return undefined
  if (client === 'automatic') return server === 'CS_NEG_REQUIRE' ? 'CS_NEG_USE_SSL' : 'CS_NEG_USE_TCP'
  const policies: string[] = [client, server]
  if (!policies.includes('CS_NEG_REFUSE')) return 'CS_NEG_USE_SSL'
  return policies.includes('CS_NEG_REQUIRE') ? undefined : 'CS_NEG_USE_TCP'
}

/** On one line, without the control characters that names and messages may contain. */
function printable(text: string): string { return text.replace(/[\x00-\x1f\x7f]+/g, ' ') }

function unexpected(type: string): BackendError { return new BackendError('interoperability', `Unexpected message ${printable(type.slice(0, 64))} from the server`) }
