import type { Host, OAuthConfig, OAuthTokens, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, httpStatusToCode, toBackendError } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { runOnce, sleep, throwIfAborted } from '../../core/util/async.ts'

export const FILES = '/drive/v3/files'
export const DRIVES = '/drive/v3/drives'
export const UPLOAD = '/upload/drive/v3/files'
const BATCH = '/batch/drive/v3'
const BATCH_LIMIT = 100
/** Google asks for exponential backoff when throttling, whatever the user chose for network failures. */
const THROTTLE_RETRIES = 5
/** Milliseconds without a sign of life during batches, copies and at the end of uploads. */
const SLOW = 120_000

export interface ApiRequest extends Omit<HttpRequest, 'retries'> {
  /**
   * Automatic repeats: `throttled` when repeating a request that possibly was executed would create a duplicate, `never` when
   * the caller has to find out first what has arrived.
   */
  repeat?: 'always' | 'throttled' | 'never'
  /** The server may work for a long time before it answers. */
  slow?: boolean
  /** Files the request refers to; their resource keys are sent along. */
  ids?: string[]
  /** For requests that leave something behind on the server: they are not cut off by the signal, and `late` gets the answer nobody waits for. */
  late?: (response: HttpResponse) => Promise<void>
}
export interface BatchCall { method: string; url: string; query?: HttpRequest['query']; json?: unknown; ids?: string[] }
export type BatchResult<T> = { value: T; error?: undefined } | { value?: undefined; error: BackendError }

const REASONS: Record<string, BackendErrorCode> = {
  userRateLimitExceeded: 'retriable', rateLimitExceeded: 'retriable', sharingRateLimitExceeded: 'retriable',
  backendError: 'retriable', internalError: 'retriable', transientError: 'retriable',
  storageQuotaExceeded: 'quota-exceeded', quotaExceeded: 'quota-exceeded', teamDriveFileLimitExceeded: 'quota-exceeded',
  numChildrenInNonRootLimitExceeded: 'quota-exceeded', activeItemCreationLimitExceeded: 'quota-exceeded',
  notFound: 'not-found', authError: 'login-failure',
  fileNotDownloadable: 'unsupported', fileNotExportable: 'unsupported', teamDrivesFolderMoveInNotSupported: 'unsupported',
}
const THROTTLED = new Set(['userRateLimitExceeded', 'rateLimitExceeded', 'sharingRateLimitExceeded'])
/** The user did not tick the Drive permission on the consent screen, or the saved token has other scopes. */
const MISSING_SCOPE = new Set(['insufficientPermissions', 'insufficientScopes', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'])

/** Machine readable `reason` of a Drive API error. */
export function reasonOf(e: unknown): string | undefined {
  return e instanceof BackendError ? (e.cause as { reason?: string } | undefined)?.reason : undefined
}
export const isNotFound = (e: unknown): boolean => e instanceof BackendError && e.code === 'not-found'
export const isThrottled = (e: BackendError): boolean => e.status === 429 || THROTTLED.has(reasonOf(e) ?? '')
export const needsConsent = (e: BackendError): boolean => e.code === 'login-failure' || MISSING_SCOPE.has(reasonOf(e) ?? '')

export function driveError(status: number, body: string, retryAfter?: string): BackendError {
  let error: { message?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] } | undefined
  try { error = (JSON.parse(body) as { error?: typeof error }).error } catch { /* HTML from a front end */ }
  const reason = error?.errors?.[0]?.reason ?? error?.details?.find(d => d.reason)?.reason
  const seconds = retryAfter === undefined ? NaN : Number(retryAfter)
  const code = REASONS[reason ?? ''] ?? httpStatusToCode(status)
  // The message for missing files only contains an id.
  const message = code === 'not-found' ? undefined : error?.message || `Google Drive replied with status ${status}`
  return new BackendError(code, message, {
    status, ...(reason !== undefined && { cause: { reason } }), ...(Number.isFinite(seconds) && { retryAfter: Math.min(seconds * 1000, 120_000) }),
  })
}

/** Names the affected item, since the API only knows ids. */
export function located(e: unknown, path: string, signal?: AbortSignal): BackendError {
  if (signal?.aborted) return new BackendError('canceled')
  const error = toBackendError(e)
  if (error.path !== undefined || error.code === 'canceled') return error
  return new BackendError(error.code, error.message, {
    title: error.title, path, cause: error.cause ?? e,
    ...(error.status !== undefined && { status: error.status }), ...(error.retryAfter !== undefined && { retryAfter: error.retryAfter }),
  })
}

/** String literal of the search query language. */
export function quote(value: string): string { return `'${value.replace(/[\\']/g, '\\$&')}'` }

export const backoff = (attempt: number): number => Math.min(1000 * 2 ** attempt, 32_000) + Math.random() * 500

/** Drive API v3 client: authorization, error mapping, throttling, paging and batches. */
export class DriveApi {
  /** Resource keys by file id. They grant access to items that were shared with a link. */
  resourceKeys = new Map<string, string>()
  readonly #context: SessionContext
  readonly #host: Host
  readonly #descriptor: ProtocolDescriptor
  readonly #oauth: OAuthConfig
  readonly #http: HttpClient
  readonly #origin: string
  readonly #closing = new AbortController()
  #tokens: OAuthTokens | undefined
  #renewal: Promise<OAuthTokens> | undefined

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    if (!descriptor.oauth) throw new BackendError('unsupported', 'The connection profile has no OAuth configuration')
    this.#context = context
    this.#host = host
    this.#descriptor = descriptor
    this.#oauth = host.username ? { ...descriptor.oauth, authorizationParams: { ...descriptor.oauth.authorizationParams, login_hint: host.username } } : descriptor.oauth
    const port = host.port || descriptor.defaultPort
    this.#origin = new URL(`${descriptor.secure ? 'https' : 'http'}://${host.hostname || descriptor.defaultHostname}:${port}`).origin
    this.#http = new HttpClient({
      context, baseUrl: this.#origin,
      authorize: async r => { if (this.#trusted(r.url)) r.headers.authorization = `Bearer ${(await this.#valid()).accessToken}` },
      onUnauthorized: async () => { await this.#refresh(); return true },
      mapError: (response, body) => driveError(response.status, body.toString('utf8'), response.header('retry-after')),
    })
  }

  get tokens(): OAuthTokens | undefined { return this.#tokens }

  /** Obtains an access token; `force` starts a new authorization in the browser. */
  async login(signal?: AbortSignal, force = false): Promise<void> {
    this.#tokens = await this.#context.oauth.authorize(this.#host, this.#descriptor, this.#oauth, { force, ...(signal && { signal }) })
  }

  /** How often a request that failed with `error` may be repeated. */
  retries(error: BackendError): number {
    if (!error.retriable) return 0
    const retries = this.#context.options.getNumber('connection.retry', 1)
    return isThrottled(error) ? Math.max(retries, THROTTLE_RETRIES) : retries
  }

  async request(options: ApiRequest): Promise<HttpResponse> {
    const { repeat = 'always', slow, ids, late, signal, ...request } = options
    const keys = (ids ?? []).flatMap(id => { const key = this.resourceKeys.get(id); return key ? [`${id}/${key}`] : [] })
    if (keys.length) request.headers = { ...request.headers, 'x-goog-drive-resource-keys': keys.join(',') }
    if (slow) request.timeout = Math.max(SLOW, this.#context.options.getNumber('connection.timeout.seconds', 30) * 1000)
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal)
      const sending = this.#http.request({ ...request, retries: 0, ...(signal && !late && { signal }) })
      try {
        // A login in the browser may be pending, which does not end with the request.
        return await untilAborted(sending, signal)
      } catch (e) {
        if (late && signal?.aborted) sending.then(late).catch(() => {})
        const error = toBackendError(e)
        const allowed = repeat === 'always' || (repeat === 'throttled' && isThrottled(error))
        if (!allowed || attempt >= this.retries(error)) throw error
        this.#context.log.info('Repeat Google Drive request', { attempt: attempt + 1, reason: error.message })
        await sleep(error.retryAfter ?? backoff(attempt), signal)
      }
    }
  }

  async json<T>(request: ApiRequest): Promise<T> { return (await this.request(request)).json<T>() }

  /** For requests that must not be executed twice: when the answer gets lost, `check` finds out what `run` has done. */
  once<T>(run: () => Promise<T>, check: () => Promise<T | undefined>, signal?: AbortSignal): Promise<T> {
    return runOnce(run, check, { retries: this.#context.options.getNumber('connection.retry', 1), ...(signal && { signal }) })
  }

  /** All pages of a list method; `fields` selects the properties of one entry. */
  async *pages<T>(key: string, fields: string, request: ApiRequest): AsyncGenerator<T[]> {
    let pageToken: string | undefined
    do {
      const page = await this.json<Record<string, T[] | undefined> & { nextPageToken?: string }>({
        ...request, query: { ...request.query, fields: `nextPageToken,${key}(${fields})`, pageToken },
      })
      yield page[key] ?? []
      pageToken = page.nextPageToken
    } while (pageToken)
  }

  /** Runs independent calls with as few round trips as possible. Every call reports its own outcome. */
  async batch<T>(calls: BatchCall[], signal?: AbortSignal): Promise<BatchResult<T>[]> {
    const results = new Array<BatchResult<T>>(calls.length)
    let pending = calls.map((_, i) => i)
    for (let attempt = 0; pending.length; attempt++) {
      const again: number[] = []
      let delay = 0
      let expired = false
      for (let i = 0; i < pending.length; i += BATCH_LIMIT) {
        const group = pending.slice(i, i + BATCH_LIMIT)
        const replies = group.length === 1 ? [await this.#single<T>(calls[group[0]!]!, signal)] : await this.#send<T>(group.map(n => calls[n]!), signal)
        for (const [k, n] of group.entries()) {
          const reply = replies[k]!
          // A call that was sent alone has been repeated already.
          const error = group.length > 1 ? reply.error : undefined
          if (error?.status === 401 && attempt === 0) {
            // Every call is authorized separately, so an expired token does not make the batch itself fail.
            again.push(n)
            expired = true
          } else if (error && attempt < this.retries(error)) {
            again.push(n)
            delay = Math.max(delay, error.retryAfter ?? backoff(attempt))
          } else results[n] = reply
        }
      }
      pending = again
      if (expired) await untilAborted(this.#refresh(), signal)
      if (delay) await sleep(delay, signal)
    }
    return results
  }

  close(): void {
    this.#closing.abort()
    this.#http.close()
  }

  async #single<T>(call: BatchCall, signal?: AbortSignal): Promise<BatchResult<T>> {
    try {
      return { value: await this.json<T>({ ...call, ...(signal && { signal }) }) }
    } catch (e) {
      const error = toBackendError(e)
      if (error.code === 'canceled') throw error
      return { error }
    }
  }

  async #send<T>(calls: BatchCall[], signal?: AbortSignal): Promise<BatchResult<T>[]> {
    const boundary = 'batch_uploadduck'
    const parts = calls.map((call, i) => {
      const query = Object.entries(call.query ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')
      const body = call.json === undefined ? '' : JSON.stringify(call.json)
      const keys = (call.ids ?? []).flatMap(id => { const key = this.resourceKeys.get(id); return key ? [`${id}/${key}`] : [] })
      return [
        `--${boundary}`, 'Content-Type: application/http', `Content-ID: ${i}`, '',
        `${call.method} ${call.url}${query && '?' + query} HTTP/1.1`,
        ...(keys.length ? [`X-Goog-Drive-Resource-Keys: ${keys.join(',')}`] : []),
        ...(body ? ['Content-Type: application/json; charset=UTF-8', `Content-Length: ${Buffer.byteLength(body)}`] : []),
        '', body,
      ].join('\r\n')
    })
    const response = await this.request({
      method: 'POST', url: BATCH, headers: { 'content-type': `multipart/mixed; boundary=${boundary}` }, body: `${parts.join('\r\n')}\r\n--${boundary}--\r\n`,
      slow: true, ...(signal && { signal }),
    })
    const replies = parseBatch<T>(response.header('content-type') ?? '', await response.text())
    return calls.map((_, i) => replies.get(i) ?? { error: new BackendError('interoperability', 'Incomplete reply to a batch request') })
  }

  /** Export links lead to the editors. Other hosts in Google's domains can belong to anybody, for example virtual machines. */
  #trusted(url: URL): boolean { return url.origin === this.#origin || /^https:\/\/(docs|script)\.google\.com$/.test(url.origin) }

  #authorize(): Promise<OAuthTokens> { return this.#context.oauth.authorize(this.#host, this.#descriptor, this.#oauth, { signal: this.#closing.signal }) }

  #refresh(): Promise<OAuthTokens> {
    return this.#renew(t => t ? this.#context.oauth.refresh(this.#host, this.#descriptor, this.#oauth, t, this.#closing.signal) : this.#authorize())
  }

  async #valid(): Promise<OAuthTokens> {
    const tokens = this.#tokens
    if (tokens && (tokens.expiresAt === undefined || tokens.expiresAt > Date.now() + 30_000)) return tokens
    return this.#renew(() => this.#authorize())
  }

  /** Parallel requests share one renewal. */
  #renew(fn: (tokens: OAuthTokens | undefined) => Promise<OAuthTokens>): Promise<OAuthTokens> {
    this.#renewal ??= fn(this.#tokens).then(tokens => (this.#tokens = tokens)).finally(() => { this.#renewal = undefined })
    return this.#renewal
  }
}

function parseBatch<T>(contentType: string, text: string): Map<number, BatchResult<T>> {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1]
  if (!boundary) throw new BackendError('interoperability', 'Invalid reply to a batch request')
  const replies = new Map<number, BatchResult<T>>()
  for (const part of text.split(`--${boundary}`).slice(1)) {
    // Part headers, response head and response body are separated by empty lines.
    const [, id, status, head, body] = /content-id:[^\r\n]*response-(\d+)[^]*?\r?\n\r?\nHTTP\/1\.\d (\d{3})([^]*?)\r?\n\r?\n([^]*)$/i.exec(part) ?? []
    if (id === undefined || body === undefined) continue
    const code = Number(status)
    if (code >= 200 && code < 300) replies.set(Number(id), { value: (body.trim() ? JSON.parse(body) : undefined) as T })
    else replies.set(Number(id), { error: driveError(code, body, /^retry-after: *(\d+)/im.exec(head!)?.[1]) })
  }
  return replies
}
