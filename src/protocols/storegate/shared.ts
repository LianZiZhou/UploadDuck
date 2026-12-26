/** Parts that Storegate and DeepBox have in common: bearer tokens, private URLs and ranges. */
import { Transform } from 'node:stream'
import type { Readable } from 'node:stream'
import type { Host, OAuthTokens, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, httpStatusToCode, toBackendError } from '../../core/errors.ts'
import type { HttpResponse, OutgoingRequest } from '../../core/net/http.ts'
import { emptyStream } from '../../core/util/streams.ts'

/** Tokens are renewed this many milliseconds before they expire. */
const EXPIRY_MARGIN = 60_000

/** Access token of one session. Parallel requests share one refresh. */
export class BearerTokens {
  readonly #host: Host
  readonly #descriptor: ProtocolDescriptor
  readonly #context: SessionContext
  readonly #closing = new AbortController()
  /** Which token a request was sent with. */
  readonly #sent = new WeakMap<URL, string>()
  #tokens: OAuthTokens | undefined
  #refreshing: Promise<OAuthTokens> | undefined

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    this.#host = host
    this.#descriptor = descriptor
    this.#context = context
  }

  async login(signal?: AbortSignal): Promise<void> {
    this.#tokens = await this.#context.oauth.authorize(this.#host, this.#descriptor, this.#config(), signal ? { signal } : {})
  }

  /** `authorize` interceptor of `HttpClient`. */
  readonly authorize = async (request: OutgoingRequest): Promise<void> => {
    const tokens = this.#tokens
    if (!tokens) throw new BackendError('connection-lost', `Not connected to ${this.#descriptor.name}`)
    const valid = tokens.expiresAt === undefined || tokens.expiresAt - Date.now() > EXPIRY_MARGIN
    const { accessToken } = valid ? tokens : await this.#refresh(tokens)
    this.#sent.set(request.url, accessToken)
    request.headers.authorization = `Bearer ${accessToken}`
  }

  /** Interceptor for status 401. Another request may have renewed the token already. */
  readonly onUnauthorized = async (response: HttpResponse): Promise<boolean> => {
    const tokens = this.#tokens
    if (tokens && tokens.accessToken === this.#sent.get(response.url)) await this.#refresh(tokens)
    return true
  }

  close(): void { this.#closing.abort() }

  #refresh(tokens: OAuthTokens): Promise<OAuthTokens> {
    return this.#refreshing ??= this.#context.oauth.refresh(this.#host, this.#descriptor, this.#config(), tokens, this.#closing.signal)
      .then(renewed => this.#tokens = renewed)
      .finally(() => { this.#refreshing = undefined })
  }

  #config() {
    const { oauth } = this.#descriptor
    if (!oauth) throw new BackendError('unsupported', 'The connection profile has no OAuth configuration')
    return oauth
  }
}

/** The same environment with a transcript whose lines pass through `mask`. */
export function withTranscript(context: SessionContext, mask: (line: string) => string): SessionContext {
  const { transcript } = context
  return Object.create(context, { transcript: { value: (kind: Parameters<typeof transcript>[0], line: string) => transcript(kind, mask(line)) } }) as SessionContext
}

/** Whoever knows a pre-authenticated URL can read the file, so only its host may show up in the transcript. */
export function hideRequestPath(line: string): string {
  return line.replace(/^([A-Z]+) \S+ (HTTP\/[\d.]+)$/, '$1 /******** $2').replace(/^(location: https?:\/\/[^/\s]+).*/i, '$1/********')
}

/** Checks an address named by the server. File contents and tokens go there, so it must be encrypted when the connection is. */
export function checkedUrl(value: unknown, secure: boolean, service: string): URL {
  const url = typeof value === 'string' ? URL.parse(value) : null
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && !secure))) throw new BackendError('interoperability', `${service} reported an invalid server address`)
  return url
}

/** What a download has to deliver. `size` is that of the whole file, if known. */
export interface ExpectedContent { offset: number; length?: number | undefined; size?: number | undefined; signal?: AbortSignal | undefined }

/**
 * Content of a download that asked for a range. Cuts it out of the complete file when the server ignored the `Range` header,
 * and fails when the server delivers something else than the range or the file.
 */
export async function rangeOf(response: HttpResponse, { offset, length, size, signal }: ExpectedContent): Promise<Readable> {
  const { body, status } = response
  const wrongPart = () => new BackendError('interoperability', 'The server delivered another part of the file than requested', { status })
  const wrongSize = (actual: number | string, wanted: number) => new BackendError('interoperability', `The server delivered ${actual} instead of ${wanted} bytes`, { status })
  const refuse = (e: BackendError): never => { body.destroy(); throw e }
  if (status === 416) {
    await response.discard()
    if (size !== undefined && offset < size) throw wrongPart()
    return emptyStream()
  }
  let skip = offset, left = length ?? Infinity, delivered = 0
  if (status === 206) {
    const [, start, total] = /^bytes (\d+)-\d+\/(\d+|\*)$/i.exec(response.header('content-range') ?? '') ?? []
    if (Number(start) !== offset) refuse(wrongPart())
    if (size !== undefined && total !== '*' && Number(total) !== size) refuse(wrongSize(total!, size))
    skip = 0
  } else {
    const total = response.header('content-length')
    if (size !== undefined && total !== undefined && Number(total) !== size) refuse(wrongSize(total, size))
  }
  const expected = size === undefined ? undefined : Math.max(0, Math.min(length ?? Infinity, size - offset))
  const out = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const part = chunk.subarray(Math.min(skip, chunk.length)).subarray(0, left)
      skip -= Math.min(skip, chunk.length)
      left -= part.length
      delivered += part.length
      if (part.length) this.push(part)
      // The rest is not needed.
      if (left === 0) { body.unpipe(this); this.end() }
      done()
    },
    flush(done) { done(expected !== undefined && delivered !== expected ? wrongSize(delivered, expected) : null) },
  })
  // A cancellation may come before the caller listens; it still sees the error when it reads.
  out.on('error', () => undefined).once('close', () => body.destroy())
  body.on('error', e => out.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost' })))
  return body.pipe(out)
}

/** Waits only a moment for a cleanup, because a cancellation must not hang on a server that does not answer. */
export async function briefly(cleanup: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([cleanup.catch(() => undefined), new Promise(resolve => { timer = setTimeout(resolve, 500) })])
  clearTimeout(timer)
}

/**
 * Error for a refused request. The default message of `HttpClient` names the path, which is a secret when it contains a
 * download ticket.
 */
export function httpError(service: string, response: HttpResponse, message?: unknown, code = httpStatusToCode(response.status)): BackendError {
  const { status, statusText } = response
  const seconds = Number(response.header('retry-after') ?? NaN)
  const text = typeof message === 'string' && message ? message.slice(0, 1000) : `${service} answered with ${status} ${statusText}`.trim()
  return new BackendError(code, text, { status, ...(Number.isFinite(seconds) && { retryAfter: Math.min(seconds * 1000, 120_000) }) })
}

/** Fields of a JSON object; empty for anything else. */
export function parseFields(body: Buffer): Record<string, unknown> {
  try { return Object(JSON.parse(body.toString('utf8'))) as Record<string, unknown> } catch { return {} }
}

/** Adds the affected path to failures that do not name one. */
export function withPath(e: unknown, path: string): BackendError {
  const error = toBackendError(e)
  if (error.path !== undefined || error.code === 'canceled') return error
  const { code, message, title, status, retryAfter } = error
  return new BackendError(code, message, { title, path, cause: e, ...(status !== undefined && { status }), ...(retryAfter !== undefined && { retryAfter }) })
}

/** Epoch milliseconds of an ISO date; dates without a time zone are UTC. */
export function parseDate(text: string | null | undefined): number | undefined {
  if (!text) return undefined
  const time = Date.parse(/(?:z|[+-]\d\d:?\d\d)$/i.test(text) ? text : `${text}Z`)
  return Number.isNaN(time) ? undefined : time
}
