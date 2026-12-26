import { Readable } from 'node:stream'
import type { Host, OAuthTokens, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { HttpClient, rangeHeader } from '../../core/net/http.ts'
import type { BodyInput, HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { sleep, throwIfAborted } from '../../core/util/async.ts'
import { DropboxError, responseError, unionError } from './errors.ts'
import type { RootInfo, Union } from './model.ts'

/** Endpoints with JSON arguments and results. */
const RPC = 'https://api.dropboxapi.com/2/'
/** Endpoints that transfer file content. */
const CONTENT = 'https://content.dropboxapi.com/2/'
/** Repeats of requests rejected because of rate limits or contention between writers. */
export const THROTTLE_RETRIES = 6
/** Tokens are renewed this many milliseconds before they expire. */
const EXPIRY_MARGIN = 60_000

export interface CallOptions {
  signal?: AbortSignal | undefined
  /** Used instead of `signal` for steps that must not be left half done: ends the pauses after refusals, but no request. */
  pauseSignal?: AbortSignal | undefined
  /** Path shown in error messages. */
  path?: string
  /** Milliseconds without activity after which the request fails. */
  timeout?: number
  /** Report a failure that leaves open whether the request took effect, instead of repeating it. */
  once?: boolean
}

/** JSON for the `Dropbox-API-Arg` header: DEL and everything outside of ASCII is escaped. */
export function headerJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

/** Exponential, with jitter so that parallel writers do not collide again. */
export function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 15_000) * (0.5 + Math.random() / 2)
}

/** Rejects when `signal` aborts, without affecting others that wait for the same promise. */
function abortableWait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BackendError('canceled'))
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Transport of the Dropbox API v2: authorization, root namespace, repeats, error mapping and asynchronous jobs. */
export class DropboxApi {
  readonly #host: Host
  readonly #descriptor: ProtocolDescriptor
  readonly #context: SessionContext
  readonly #http: HttpClient
  readonly #closed = new AbortController()
  #tokens: OAuthTokens | undefined
  #rejected = false
  #refreshing: Promise<OAuthTokens> | undefined
  #root: string | undefined

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    this.#host = host
    this.#descriptor = descriptor
    this.#context = context
    this.#http = new HttpClient({ context })
  }

  async authorize(signal?: AbortSignal): Promise<void> {
    const { oauth } = this.#descriptor
    if (!oauth) throw new BackendError('unsupported', 'The connection profile has no OAuth configuration')
    this.#tokens = await this.#context.oauth.authorize(this.#host, this.#descriptor, oauth, signal ? { signal } : {})
  }

  get tokens(): OAuthTokens | undefined { return this.#tokens }

  /** Repeats of requests that failed for other reasons than rate limits. */
  get retries(): number { return this.#context.options.getNumber('connection.retry', 1) }

  /**
   * Makes paths relative to the root namespace, which holds the team folders next to the member folder of the user.
   * Without it, paths are relative to the member folder.
   */
  setRoot(info: RootInfo): void {
    this.#root = info.root_namespace_id === info.home_namespace_id ? undefined : info.root_namespace_id
  }

  close(): void {
    this.#closed.abort()
    this.#http.close()
  }

  /** Calls an endpoint with JSON argument and result. `null` stands for no argument. */
  async rpc<T>(route: string, argument: unknown, options: CallOptions = {}): Promise<T> {
    return (await this.#send({ method: 'POST', url: RPC + route, json: argument }, options)).json<T>()
  }

  /** Calls an endpoint that takes file content. */
  async upload<T>(route: string, argument: unknown, body: BodyInput | undefined, options: CallOptions & { size?: number } = {}): Promise<T> {
    const response = await this.#send({
      method: 'POST', url: CONTENT + route,
      headers: { 'dropbox-api-arg': headerJson(argument), 'content-type': 'application/octet-stream' },
      ...(body !== undefined && { body }), ...(options.size !== undefined && { contentLength: options.size }),
    }, options)
    return response.json<T>()
  }

  /** Calls an endpoint that returns file content. */
  download(route: string, argument: unknown, options: CallOptions & { offset?: number | undefined; length?: number | undefined } = {}): Promise<HttpResponse> {
    const range = rangeHeader(options.offset, options.length)
    return this.#send({ method: 'POST', url: CONTENT + route, headers: { 'dropbox-api-arg': headerJson(argument), ...(range && { range }) } }, options)
  }

  /** Launches a batch and waits for its result when the server runs it in the background. */
  async job<T>(route: string, argument: unknown, options: CallOptions = {}): Promise<T> {
    let status = await this.rpc<Union>(route, argument, options)
    if (status['.tag'] === 'async_job_id') {
      const check = route.endsWith('_v2') ? route.replace(/_v2$/, '/check_v2') : `${route}/check`
      const poll = { async_job_id: status['async_job_id'] }
      let delay = 200
      do {
        await this.pause(delay, options.signal)
        delay = Math.min(delay * 1.5, 5000)
        status = await this.rpc<Union>(check, poll, { ...options, once: false })
      } while (status['.tag'] === 'in_progress')
    }
    if (status['.tag'] === 'complete') return status as T
    throw unionError(status, options.path === undefined ? {} : { path: options.path })
  }

  /** Ends early when `signal` aborts or the session is closed. */
  pause(ms: number, signal?: AbortSignal): Promise<void> {
    return sleep(ms, signal ? AbortSignal.any([signal, this.#closed.signal]) : this.#closed.signal)
  }

  async #send(request: HttpRequest, options: CallOptions): Promise<HttpResponse> {
    const { signal } = options
    const stream = request.body instanceof Readable ? request.body : undefined
    let renewed = false
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal)
      const token = await this.#token(signal)
      const error = await this.#attempt(request, token, options).catch((e: unknown) => toBackendError(e))
      if (!(error instanceof BackendError)) return error
      if (error.code === 'expired-token') {
        if (token === this.#tokens?.accessToken) this.#rejected = true
        if (renewed) throw new BackendError('login-failure', error.message, { cause: error })
      }
      const moved = error instanceof DropboxError && error.tags[0] === 'invalid_root'
      if (moved) this.setRoot({ home_namespace_id: '', ...error.union['invalid_root'] as Partial<RootInfo> & { root_namespace_id: string } })
      // The server may have replied before it received everything; nobody needs the rest of the stream.
      stream?.destroy()
      if (stream || !error.retriable || this.#closed.signal.aborted) throw error
      if (error.code === 'expired-token') { renewed = true; continue }
      if (moved && attempt === 0) continue
      if (attempt >= this.#retries(error, options.once)) throw error
      const delay = error.retryAfter ?? backoff(attempt)
      this.#context.transcript('info', `${error.message}. Repeating in ${Math.ceil(delay / 1000)} seconds`)
      await this.pause(delay, options.pauseSignal ?? signal)
    }
  }

  async #attempt(request: HttpRequest, token: string, { signal, path, timeout }: CallOptions): Promise<HttpResponse> {
    const response = await this.#http.request({
      // The API never redirects. Following one would send the token to whatever host it names.
      ...request, allow: true, redirect: 'manual', retries: 0, ...(signal && { signal }), ...(timeout !== undefined && { timeout }),
      headers: {
        ...request.headers, authorization: `Bearer ${token}`,
        ...(this.#root !== undefined && { 'dropbox-api-path-root': headerJson({ '.tag': 'root', root: this.#root }) }),
      },
    })
    if (response.ok) return response
    // Complaints about the header quote it.
    const body = (await response.buffer(1024 * 1024)).toString('utf8').replaceAll(token, '********')
    const error = responseError(response, body, path)
    this.#context.log.debug('Dropbox error', { status: response.status, message: error.message, request: response.header('x-dropbox-request-id') })
    throw error
  }

  #retries(error: BackendError, once = false): number {
    const tags = error instanceof DropboxError ? error.tags : []
    // A listing whose cursor is gone has to start over.
    if (tags.at(-1) === 'reset') return 0
    const throttled = error.status === 429 || tags.includes('too_many_write_operations')
    return throttled ? THROTTLE_RETRIES : once ? 0 : this.retries
  }

  /** Access token, renewed when it is about to expire or was rejected. Parallel requests share one refresh. */
  async #token(signal?: AbortSignal): Promise<string> {
    const tokens = this.#tokens
    if (!tokens) throw new BackendError('connection-lost', 'Not connected to Dropbox')
    if (!this.#rejected && (tokens.expiresAt === undefined || tokens.expiresAt - Date.now() > EXPIRY_MARGIN)) return tokens.accessToken
    this.#refreshing ??= this.#context.oauth.refresh(this.#host, this.#descriptor, this.#descriptor.oauth!, tokens, this.#closed.signal)
      .then(renewed => {
        this.#tokens = renewed
        this.#rejected = false
        return renewed
      })
      .finally(() => { this.#refreshing = undefined })
    return (await abortableWait(this.#refreshing, signal)).accessToken
  }
}
