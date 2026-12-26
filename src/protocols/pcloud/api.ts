import type { Readable } from 'node:stream'
import type { SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import { retry } from '../../core/util/async.ts'
import type { Answer } from './errors.ts'
import { apiError, LOGIN_FAILED, LOGIN_REQUIRED } from './errors.ts'

export type Params = Record<string, string | number | undefined>
export interface CallOptions {
  signal?: AbortSignal | undefined
  /** For error messages. */
  path?: string
  /** Sends the parameters as a form, for secrets that must not appear in URLs. */
  form?: boolean
  /** Data of an upload. Streams are sent once, buffers can be repeated. */
  body?: Readable | Uint8Array
  headers?: Record<string, string>
  method?: 'POST'
  /** Bytes of a stream. */
  size?: number
  retries?: number
  timeout?: number
}
/** `oauth` tokens are restricted: some methods answer that a login is required. */
export interface Token { kind: 'oauth' | 'session'; value: string }

/** Large folders and recursive listings come in one answer. */
const MAX_ANSWER = 512 * 1024 * 1024
/** Ids and hashes have 64 bits. Those that a double cannot represent are turned into strings before parsing. */
const LARGE_NUMBER = /("(?:hash|\w*id)"\s*:\s*)(\d{16,})/g

export class PCloudApi {
  readonly http: HttpClient
  readonly #context: SessionContext
  /** API server of the region in which the account lives. */
  hostname: string
  token: Token | undefined

  constructor(context: SessionContext, hostname: string) {
    this.#context = context
    this.hostname = hostname
    this.http = new HttpClient({
      context,
      authorize: request => {
        if (this.token?.kind === 'oauth') request.headers.authorization = `Bearer ${this.token.value}`
        else if (this.token) request.url.search += `${request.url.search ? '&' : '?'}auth=${encodeURIComponent(this.token.value)}`
      },
    })
  }

  /** How often temporary failures are repeated. */
  get retries(): number { return this.#context.options.getNumber('connection.retry', 1) }

  /** Calls a method of the HTTP JSON protocol and returns its successful answer. */
  async call<T extends object = Answer>(method: string, params: Params, options: CallOptions = {}): Promise<T> {
    return this.check(await this.request<T & Answer>(method, params, options), options.path)
  }

  /** Throws the error that an answer reports. */
  check<T extends Answer>(answer: T, path?: string): T {
    if (!answer.result) return answer
    if (answer.result === LOGIN_FAILED && this.token) throw new BackendError('expired-token', undefined, { status: LOGIN_FAILED })
    if (answer.result !== LOGIN_REQUIRED || this.token?.kind !== 'oauth') throw apiError(answer, path)
    throw new BackendError('access-denied', 'pCloud does not allow this for applications. Connect with user name and password instead.', { status: LOGIN_REQUIRED, ...(path !== undefined && { path }) })
  }

  /**
   * Returns the answer also when it reports an error. Temporary failures are repeated, whether HTTP or the answer reports
   * them, and thrown in the end.
   */
  async request<T extends Answer>(method: string, params: Params, options: CallOptions = {}): Promise<T> {
    const { signal, path, body } = options
    const once = body !== undefined && !(body instanceof Uint8Array)
    const retries = once ? 0 : options.retries ?? this.retries
    return retry(async () => {
      const answer = await this.#send(method, params, options)
      const failure = answer.result ? apiError(answer, path) : undefined
      if (failure?.code === 'retriable') throw failure
      return answer as T
    }, { retries, ...(signal && { signal }), onRetry: e => this.#context.log.info('Repeat pCloud request', { method, reason: e.message }) })
  }

  async #send(method: string, params: Params, options: CallOptions): Promise<Answer> {
    const { signal, body, size, timeout, headers } = options
    const all = Object.fromEntries(Object.entries({ ...params, timeformat: 'timestamp' }).filter(([, v]) => v !== undefined)) as Record<string, string | number>
    const response = await this.http.request({
      method: options.method ?? (body ? 'PUT' : options.form ? 'POST' : 'GET'), url: `https://${this.hostname}/${method}`, retries: 0,
      ...(options.form ? { body: new URLSearchParams(Object.entries(all).map(([k, v]) => [k, String(v)])) } : { query: all }),
      ...(body && { body }), ...(size !== undefined && { contentLength: size }), ...(headers && { headers }),
      ...(signal && { signal }), ...(timeout !== undefined && { timeout }),
    })
    const text = (await response.buffer(MAX_ANSWER)).toString('utf8')
    try { return JSON.parse(text.replace(LARGE_NUMBER, '$1"$2"')) as Answer } catch (e) {
      throw new BackendError('interoperability', 'Invalid JSON in server response', { status: response.status, cause: e })
    }
  }
}
