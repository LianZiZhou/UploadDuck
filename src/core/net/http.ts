import http from 'node:http'
import type { Duplex } from 'node:stream'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { SessionContext, TlsOptions } from '../contracts/context.ts'
import { BackendError, httpStatusToCode, toBackendError } from '../errors.ts'
import { retry as retryAsync } from '../util/async.ts'
import { emptyStream, readAll } from '../util/streams.ts'
import { parseXml } from './xml.ts'
import type { XmlNode } from './xml.ts'

export type HeaderMap = Record<string, string | string[] | number | undefined>
/** Bodies given as a function can be replayed on retries, redirects and authentication challenges. */
export type BodyInput = string | Uint8Array | URLSearchParams | Readable | (() => Readable)

export interface HttpRequest {
  method?: string
  /** Absolute URL, or a path resolved against `baseUrl`. Must already be percent-encoded. */
  url: string | URL
  headers?: HeaderMap
  /** Appended to the URL; undefined values are skipped. */
  query?: Record<string, string | number | boolean | undefined>
  body?: BodyInput
  /** Shortcut for a JSON body with content type. */
  json?: unknown
  /** Required for streams with known size; otherwise chunked encoding is used. */
  contentLength?: number
  /** Send `Expect: 100-continue` and wait for the go-ahead before sending the body. */
  expectContinue?: boolean
  signal?: AbortSignal
  /** Inactivity timeout in ms. */
  timeout?: number
  redirect?: 'follow' | 'manual'
  /** Statuses returned to the caller instead of being thrown, or `true` for all. */
  allow?: number[] | true
  /** Automatic repeats of retriable failures; default 2 for replayable bodies, 0 for streams. */
  retries?: number
  /** Skip the `authorize` interceptor (token endpoints, pre-signed URLs). */
  noAuth?: boolean
}

export interface OutgoingRequest { method: string; url: URL; headers: Record<string, string | string[]>; attempt: number; body?: BodyInput; contentLength?: number }

export interface HttpClientOptions {
  context: SessionContext
  baseUrl?: string
  headers?: HeaderMap
  tls?: TlsOptions
  /** Adds authentication or signs the final request. Called for every attempt. */
  authorize?: (request: OutgoingRequest) => void | Promise<void>
  /** Called on 401 (or `unauthorizedStatuses`). Return true to repeat the request once with new authorization. */
  onUnauthorized?: (response: HttpResponse) => Promise<boolean>
  unauthorizedStatuses?: number[]
  /** Maps an error response to a BackendError. The default uses `httpStatusToCode` and the status text. */
  mapError?: (response: HttpResponse, body: Buffer) => BackendError | undefined
  maxSockets?: number
}

export class HttpResponse {
  readonly status: number
  readonly statusText: string
  readonly headers: http.IncomingHttpHeaders
  readonly rawHeaders: string[]
  readonly url: URL
  readonly body: Readable
  /** The header `authorization` of the request, to recognise answers to a token that has been renewed since. */
  readonly authorization: string | undefined
  constructor(message: http.IncomingMessage, url: URL, authorization?: string) {
    this.authorization = authorization
    this.status = message.statusCode ?? 0
    this.statusText = message.statusMessage ?? ''
    this.headers = message.headers
    this.rawHeaders = message.rawHeaders
    this.url = url
    this.body = message
  }
  get ok(): boolean { return this.status >= 200 && this.status < 300 }
  header(name: string): string | undefined { const v = this.headers[name.toLowerCase()]; return Array.isArray(v) ? v.join(', ') : v }
  buffer(limit?: number): Promise<Buffer> { return readAll(this.body, limit).catch(e => { throw toBackendError(e, { fallback: 'connection-lost' }) }) }
  async text(): Promise<string> { return (await this.buffer()).toString('utf8') }
  async json<T = any>(): Promise<T> {
    const text = await this.text()
    if (!text.trim()) return undefined as T
    try { return JSON.parse(text) as T } catch (e) { throw new BackendError('interoperability', 'Invalid JSON in server response', { status: this.status, cause: e }) }
  }
  async xml(): Promise<XmlNode> { return parseXml(await this.buffer()) }
  /** Reads the rest of a short body so that the connection can be reused. */
  async discard(): Promise<void> {
    let size = 0
    // Nobody waits for the end of a large or endless answer: a new connection is cheaper.
    this.body.on('data', (chunk: Buffer) => { if ((size += chunk.length) > DISCARD_LIMIT) this.body.destroy() }).resume()
    if (!this.body.readableEnded && !this.body.closed) await new Promise<void>(r => { this.body.once('end', r); this.body.once('error', () => r()); this.body.once('close', r) })
  }
}

const DISCARD_LIMIT = 1024 * 1024
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|dpop|x-.*(token|secret|password|key|auth).*|api-key|x-amz-mfa|x-guploader-uploadid)$/i
const SECRET_QUERY = /((?:sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential|access_token|token|auth|password|code|client_secret|refresh_token|temp_url_sig|upload_id)=)[^&\s]+/gi
/** Header lines, which AWS quotes in the answer to a wrong signature, and members of JSON answers. */
const SECRET_FIELD = /((?:"(?:access_token|refresh_token|id_token|token|secret|client_secret|password)"|x-amz-security-token|authorization)\s*:\s*"?(?:(?:Bearer|Basic|Negotiate|NTLM|DPoP)\s+)?)[^"\s,&}<]+/gi

/** Pooled HTTP/1.1 client on top of the context's connector (proxy, trust prompts, transcript). */
export class HttpClient {
  readonly #options: HttpClientOptions
  readonly #agents = new Map<string, http.Agent>()
  /** Signals of the requests that wait for a connection. */
  readonly #signals = new WeakMap<http.ClientRequest, AbortSignal | undefined>()
  #closed = false

  constructor(options: HttpClientOptions) { this.#options = options }

  get context(): SessionContext { return this.#options.context }

  /** Resolves with a successful (or explicitly allowed) response. The caller must consume or discard the body. */
  async request(request: HttpRequest): Promise<HttpResponse> {
    const replayable = !(request.body instanceof Readable)
    const retries = replayable ? request.retries ?? this.context.options.getNumber('connection.retry', 2) : 0
    return retryAsync(() => this.#attempt(request, replayable), {
      retries, delay: 1000, ...(request.signal && { signal: request.signal }),
      onRetry: (e, n) => this.context.log.info('Repeat HTTP request', { attempt: n, reason: e.message }),
    })
  }

  async json<T = any>(request: HttpRequest): Promise<T> { return (await this.request(request)).json<T>() }
  async xml(request: HttpRequest): Promise<XmlNode> { return (await this.request(request)).xml() }
  /** For requests whose response body does not matter. */
  async send(request: HttpRequest): Promise<HttpResponse> { const r = await this.request(request); await r.discard(); return r }

  close(): void {
    this.#closed = true
    for (const agent of this.#agents.values()) agent.destroy()
    this.#agents.clear()
  }

  async #attempt(request: HttpRequest, replayable: boolean): Promise<HttpResponse> {
    const start = this.#resolve(request)
    let url = start
    let method = (request.method ?? 'GET').toUpperCase()
    let body: BodyInput | undefined = request.json !== undefined ? JSON.stringify(request.json) : request.body
    let reauthorized = false
    for (let attempt = 0, hops = 0; ; attempt++) {
      // Credentials stay with the server that was asked.
      const foreign = !isSameServer(start, url)
      const response = await this.#send(request, method, url, body, attempt, foreign)
      const { status } = response
      if (REDIRECTS.has(status) && request.redirect !== 'manual' && response.headers.location) {
        if (++hops > 10) { response.body.destroy(); throw new BackendError('interoperability', 'Too many redirects', { status }) }
        await response.discard()
        if (body instanceof Readable && status !== 303) throw new BackendError('interoperability', 'Server redirected an upload that cannot be repeated', { status })
        const target = URL.parse(response.headers.location, url.href)
        if (!target || !/^https?:$/.test(target.protocol)) throw new BackendError('interoperability', 'The server redirects to an invalid address', { status })
        if (url.protocol === 'https:' && target.protocol === 'http:') throw new BackendError('ssl-failure', `The server redirects to an unencrypted address: ${target.origin}`, { status })
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) { method = 'GET'; body = undefined }
        // Forms and JSON can hold a password. File contents may move on to a storage server.
        if (body !== undefined && (request.json !== undefined || body instanceof URLSearchParams) && !isSameServer(start, target)) throw new BackendError('interoperability', `The server redirects the request to another server: ${target.host}`, { status })
        url = target
        continue
      }
      const allowed = response.ok || request.allow === true || (Array.isArray(request.allow) && request.allow.includes(status))
      if (allowed) return response
      if ((this.#options.unauthorizedStatuses ?? [401]).includes(status) && !request.noAuth && !foreign && this.#options.onUnauthorized && !reauthorized && replayable) {
        reauthorized = true
        if (await this.#options.onUnauthorized(response)) { await response.discard(); continue }
      }
      throw await this.#error(response, method)
    }
  }

  async #error(response: HttpResponse, method: string): Promise<BackendError> {
    const body = await response.buffer(1024 * 1024).catch(() => Buffer.alloc(0))
    if (body.length) this.context.log.debug('HTTP error body', { status: response.status, body: redact(body.toString('utf8', 0, 4096)) })
    const mapped = this.#options.mapError?.(response, body)
    if (mapped) return mapped
    const after = response.header('retry-after')
    const seconds = after === undefined ? NaN : Number(after)
    const retryAfter = Number.isFinite(seconds) ? seconds * 1000 : after ? Math.max(0, Date.parse(after) - Date.now()) : NaN
    return new BackendError(httpStatusToCode(response.status), `${method} ${redact(response.url.pathname)}: ${response.status} ${response.statusText}`.trim(), {
      status: response.status, ...(Number.isFinite(retryAfter) && { retryAfter: Math.min(retryAfter, 120_000) }),
    })
  }

  #resolve(request: HttpRequest): URL {
    const base = this.#options.baseUrl
    const url = request.url instanceof URL ? new URL(request.url) : /^https?:\/\//i.test(request.url) || !base ? new URL(request.url)
      : new URL(base.replace(/\/$/, '') + (request.url.startsWith('/') || request.url === '' ? '' : '/') + request.url)
    if (request.query) {
      const extra = Object.entries(request.query).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')
      if (extra) url.search = url.search ? url.search + '&' + extra : '?' + extra
    }
    return url
  }

  #agent(url: URL, foreign: boolean): http.Agent {
    const key = `${foreign ? 'foreign ' : ''}${url.origin}`
    let agent = this.#agents.get(key)
    if (!agent) {
      const secure = url.protocol === 'https:'
      agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: this.#options.maxSockets ?? 16, maxFreeSockets: 4, timeout: 0 })
      const { connector } = this.context
      // The client certificate is a credential, too.
      const tls = foreign ? {} : this.#options.tls
      ;(agent as unknown as { createConnection: unknown }).createConnection = (o: { connectSignal?: AbortSignal }, cb: (e: Error | null, s?: Duplex) => void) => {
        connector.connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || (secure ? 443 : 80), ...(secure && { tls: { ...tls } }), ...(o.connectSignal && { signal: o.connectSignal }) })
          .then(s => {
            // Not every version of Node closes a connection that arrives after the agent has been destroyed.
            if (this.#closed || o.connectSignal?.aborted) { s.destroy(); return cb(new BackendError('canceled')) }
            cb(null, s)
          }, e => cb(e as Error))
      }
      // Node replaces a closed connection for the next waiting request with the options of the request before, whose signal
      // may be aborted.
      const internal = agent as unknown as { createSocket(req: http.ClientRequest, options: object, cb: unknown): void }
      const create = internal.createSocket
      internal.createSocket = (req, o, cb) => create.call(agent, req, this.#signals.has(req) ? { ...o, connectSignal: this.#signals.get(req) } : o, cb)
      this.#agents.set(key, agent)
    }
    return agent
  }

  async #send(request: HttpRequest, method: string, url: URL, body: BodyInput | undefined, attempt: number, foreign: boolean): Promise<HttpResponse> {
    if (this.#closed) throw new BackendError('connection-lost', 'HTTP client is closed')
    if (request.signal?.aborted) throw new BackendError('canceled')
    const headers: Record<string, string | string[]> = { 'user-agent': this.context.userAgent, accept: '*/*' }
    for (const source of [this.#options.headers, request.headers]) {
      for (const [k, v] of Object.entries(source ?? {})) if (v !== undefined && !(foreign && SECRET_HEADER.test(k))) headers[k.toLowerCase()] = typeof v === 'number' ? String(v) : v
    }
    if (request.json !== undefined && body !== undefined) headers['content-type'] ??= 'application/json; charset=utf-8'
    let contentLength = request.contentLength
    if (body instanceof URLSearchParams) { headers['content-type'] ??= 'application/x-www-form-urlencoded'; body = body.toString() }
    if (typeof body === 'string') body = Buffer.from(body)
    if (body instanceof Uint8Array) contentLength = body.byteLength
    if (body === undefined && ['POST', 'PUT', 'PATCH'].includes(method)) contentLength = 0
    if (contentLength !== undefined) headers['content-length'] = String(contentLength)
    else if (body !== undefined) headers['transfer-encoding'] = 'chunked'
    const expect = request.expectContinue === true && body !== undefined && contentLength !== 0
    if (expect) headers.expect = '100-continue'
    if (!request.noAuth && !foreign) await this.#options.authorize?.({ method, url, headers, attempt, ...(body !== undefined && { body }), ...(contentLength !== undefined && { contentLength }) })

    this.#transcribe('request', `${method} ${redact(url.pathname + url.search)} HTTP/1.1`, { host: url.host, ...headers })
    const timeout = request.timeout ?? this.context.options.getNumber('connection.timeout.seconds', 30) * 1000
    return new Promise<HttpResponse>((resolve, reject) => {
      let settled = false
      /** Failure of the body stream, e.g. an unreadable local file. It ends the request as well, but only as a lost connection. */
      let bodyError: unknown
      /** The whole body has been handed over. */
      let delivered = body === undefined
      const fail = (e: unknown) => { if (settled) return; settled = true; req.destroy(); reject(request.signal?.aborted ? new BackendError('canceled') : toBackendError(bodyError ?? e, { fallback: isParseError(e) ? 'interoperability' : 'connection-lost' })) }
      const req = http.request({
        protocol: 'http:', agent: this.#agent(url, foreign), method, path: url.pathname + url.search, host: url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80), headers: { host: url.host, ...headers },
        // Node hides `signal` from the agent, and the request would wait for the connection or its certificate prompt.
        ...(request.signal && { signal: request.signal, connectSignal: request.signal }),
      } as http.RequestOptions)
      this.#signals.set(req, request.signal)
      let answer: http.IncomingMessage | undefined
      // Not `req.setTimeout`, which reports the first timeout of a connection only.
      req.once('socket', socket => {
        const onTimeout = () => {
          // Idle because of us: the reader of the answer or the source of the body pauses (bandwidth limit, slow disk, open prompt).
          const paused = answer ? answer.readableLength > 0 : !req.writableEnded && req.writableLength === 0
          if (paused) return void socket.setTimeout(timeout)
          ;(answer ?? req).destroy(new BackendError('connection-timeout', 'Timeout waiting for the server'))
        }
        socket.setTimeout(timeout).on('timeout', onTimeout)
        req.once('close', () => { socket.setTimeout(0).off('timeout', onTimeout) })
      })
      req.once('error', fail)
      req.once('response', message => {
        answer = message
        const response = new HttpResponse(message, url, headers.authorization?.toString())
        this.#transcribe('response', `HTTP/${message.httpVersion} ${response.status} ${response.statusText}`, message.headers)
        message.on('error', () => { /* consumers see it through the stream */ })
        if (settled) message.resume()
        // E.g. the login page of a proxy or a broken front end. The file has not been stored.
        else if (response.ok && !delivered) fail(new BackendError('interoperability', 'The server confirmed the upload before it had received the file'))
        else { settled = true; resolve(response) }
      })
      const sendBody = () => {
        if (body === undefined) return void req.end()
        if (body instanceof Uint8Array) { delivered = true; return void req.end(body) }
        const source = contentLength === 0 ? emptyStream() : typeof body === 'function' ? body() : (body as Readable)
        // When the connection breaks first, the pipeline passes that error to the source, but the request has settled then.
        const content = exactly(contentLength, () => { delivered = true })
        for (const s of [source, content]) s.once('error', e => { if (!settled) bodyError ??= e })
        // The server may answer early (e.g. 403) and close; the response wins over the broken pipe.
        pipeline(source, content, req).catch(e => { if (!settled) setTimeout(() => fail(e), 50) })
      }
      if (expect) {
        let started = false
        const start = () => { if (!started && !settled) { started = true; clearTimeout(timer); sendBody() } }
        const timer = setTimeout(start, 3000)
        req.once('continue', start)
        // The unsent body makes the connection useless, but the answer has to be read first: it holds the reason.
        req.once('response', message => { clearTimeout(timer); if (!started) { started = true; message.once('close', () => req.destroy()) } })
        req.once('close', () => clearTimeout(timer))
        req.flushHeaders()
      } else sendBody()
    })
  }

  #transcribe(kind: 'request' | 'response', first: string, headers: Record<string, string | string[] | undefined>): void {
    const { transcript } = this.context
    transcript(kind, first)
    for (const [k, v] of Object.entries(headers)) if (v !== undefined) transcript(kind, `${k}: ${SECRET_HEADER.test(k) ? '********' : redact(String(v))}`)
  }
}

/**
 * Passes on a body that has to consist of `size` bytes. The end is held back until the source has ended, so that a server
 * never gets a complete file, nor bytes of the next request, from a source that has changed meanwhile.
 */
function exactly(size: number | undefined, done: () => void): Transform {
  const changed = () => new BackendError('local-io', 'The file has changed during the upload')
  let left = size ?? Infinity
  let last: Buffer | undefined
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      left -= chunk.length
      if (left < 0) return next(changed())
      if (left > 0) return next(null, chunk)
      last = last ? Buffer.concat([last, chunk]) : chunk
      next()
    },
    flush(next) {
      if (size !== undefined && left > 0) return next(changed())
      done()
      next(null, last)
    },
  })
}

/** The same origin, or the encrypted port of the same host. */
function isSameServer(a: URL, b: URL): boolean { return a.origin === b.origin || (a.protocol === 'http:' && b.origin === `https://${a.hostname}`) }
/** An answer that is not valid HTTP, e.g. with oversized headers, will not get better by asking again. */
function isParseError(e: unknown): boolean { return /^HPE_(?!INVALID_EOF_STATE)/.test(String((e as { code?: unknown } | undefined)?.code)) }

/** Masks tokens and signatures in URLs and form bodies, and JSON web tokens anywhere, e.g. in the path of an upload URL. */
export function redact(text: string): string { return text.replace(SECRET_QUERY, '$1********').replace(/\beyJ[\w-]+(?:\.[\w-]*){2,4}/g, '********')
  .replace(SECRET_FIELD, '$1********')
  // Azure and S3 quote the signature of a refused request.
  .replace(/(MAC signature found in the HTTP request '|<SignatureProvided>)[^'<]*/g, '$1********')
  // Tokens of the server in the header `WWW-Authenticate`. Shorter ones are ordinary words, as in `NTLM authentication`, or hold a state only.
  .replace(/\b(Negotiate|NTLM) [\w+/-]{24,}=*/gi, '$1 ********') }

export function basicAuth(username: string, password: string): string {
  return 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
}

/** Range header value for a `ReadOptions`-style range, or undefined for the full content. */
export function rangeHeader(offset = 0, length?: number): string | undefined {
  if (offset === 0 && length === undefined) return undefined
  return `bytes=${offset}-${length === undefined ? '' : offset + length - 1}`
}
