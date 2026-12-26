import { Readable } from 'node:stream'
import type { SessionContext, TranscriptListener } from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { sleep } from '../../core/util/async.ts'
import { graphError, parseGraphError } from './errors.ts'
import type { Collection, CopyStatus, GraphError } from './types.ts'

/** Statuses that say that the request was not processed because of load. */
const THROTTLED = new Set<unknown>([429, 503, 509])
const MAX_THROTTLED = 8
/** Longer pauses are reported to the caller instead of being waited for. */
const MAX_PAUSE = 5 * 60_000
const BATCH_SIZE = 20
export const REDIRECTS = [301, 302, 303, 307, 308]

export interface GraphRequest extends HttpRequest {
  /** Used instead of `signal` for steps that must not be left half done: ends the pauses after refusals, but no request. */
  pauseSignal?: AbortSignal
}
export interface TokenSource { get(): Promise<string>; refresh(): Promise<void> }
export interface BatchRequest { method: string; url: string; headers?: Record<string, string>; body?: unknown }
/** `error` is set when this single request failed. */
export interface BatchResult<T> { status: number; body?: T; error?: BackendError }

/**
 * Requests to Microsoft Graph, and to the pre-authenticated URLs it hands out for downloads, uploads and monitors.
 * Those go through a second client that never sees the access token.
 */
export class GraphClient {
  readonly #graph: HttpClient
  readonly #external: HttpClient
  readonly #origin: string
  readonly #context: SessionContext
  /** End of the pause a throttled host asked for. Requests during the pause would only prolong it. */
  readonly #resumeAt = new Map<string, number>()
  readonly #closed = new AbortController()

  constructor(context: SessionContext, baseUrl: string, tokens: TokenSource) {
    this.#context = context
    this.#origin = new URL(baseUrl).origin
    const mapError = (response: HttpResponse, body: Buffer) => graphError(response.status, parseGraphError(body), response.header('retry-after'))
    this.#graph = new HttpClient({
      context: withTranscript(context, hideLocation(context.transcript)), baseUrl, mapError,
      headers: { accept: 'application/json' },
      authorize: async request => { if (request.url.origin === this.#origin) request.headers.authorization = `Bearer ${await tokens.get()}` },
      onUnauthorized: async () => { await tokens.refresh(); return true },
    })
    this.#external = new HttpClient({
      context: withTranscript(context, hidePath(hideLocation(context.transcript))),
      // These addresses expire. The login is not the problem, and a repetition of the operation gets a new address.
      mapError: (response, body) => response.status === 401 ? new BackendError('retriable', 'The temporary address of the file has expired', { status: 401 }) : mapError(response, body),
    })
  }

  request(request: GraphRequest): Promise<HttpResponse> { return this.#run(this.#graph, request) }

  async json<T>(request: GraphRequest): Promise<T> { return (await this.request(request)).json<T>() }

  async send(request: HttpRequest): Promise<HttpResponse> { const response = await this.request(request); await response.discard(); return response }

  /** For pre-authenticated URLs. A bearer token would be refused there, and must not reach other hosts. */
  external(request: HttpRequest): Promise<HttpResponse> { return this.#run(this.#external, { ...request, noAuth: true }) }

  /** Follows `@odata.nextLink`. */
  async *pages<T>(request: HttpRequest): AsyncGenerator<T[]> {
    for (let page = await this.json<Collection<T>>(request); ;) {
      yield page.value
      const next = page['@odata.nextLink']
      if (!next) return
      const { query: _, ...rest } = request
      page = await this.json<Collection<T>>({ ...rest, url: next })
    }
  }

  async all<T>(request: HttpRequest): Promise<T[]> {
    const out: T[] = []
    for await (const page of this.pages<T>(request)) out.push(...page)
    return out
  }

  /** Runs independent requests in `$batch` calls and repeats those that were throttled. Results keep the order. */
  async batch<T>(requests: BatchRequest[], signal?: AbortSignal): Promise<BatchResult<T>[]> {
    const results: BatchResult<T>[] = []
    for (let start = 0; start < requests.length; start += BATCH_SIZE) {
      let open = requests.slice(start, start + BATCH_SIZE).map((_, i) => start + i)
      for (let attempt = 0; open.length; attempt++) {
        const { responses } = await this.json<{ responses: { id: string; status: number; headers?: Record<string, string>; body?: T & { error?: GraphError } }[] }>({
          method: 'POST', url: '/$batch', ...(signal && { signal }),
          json: { requests: open.map(i => ({ id: String(i), ...requests[i]!, ...(requests[i]!.body !== undefined && { headers: { 'Content-Type': 'application/json', ...requests[i]!.headers } }) })) },
        })
        let pause = 0
        const again: number[] = []
        for (const i of open) {
          const response = responses.find(r => r.id === String(i))
          const status = response?.status ?? 500
          const retryAfter = Object.entries(response?.headers ?? {}).find(([k]) => k.toLowerCase() === 'retry-after')?.[1]
          const error = status >= 400 ? graphError(status, response?.body?.error, retryAfter) : undefined
          results[i] = { status, ...(response?.body !== undefined && { body: response.body }), ...(error && { error }) }
          if (error && THROTTLED.has(status) && attempt < MAX_THROTTLED && (error.retryAfter ?? 0) <= MAX_PAUSE) { again.push(i); pause = Math.max(pause, error.retryAfter ?? backoff(attempt)) }
        }
        if (again.length) await this.sleep(pause, signal)
        open = again
      }
    }
    return results
  }

  /** Waits for a long-running operation and returns the id of the created item when the service reports it. */
  async monitor(url: string, signal?: AbortSignal): Promise<string | undefined> {
    for (let delay = 500; ; delay = Math.min(delay * 1.5, 5000)) {
      const request: HttpRequest = { url, redirect: 'manual', allow: REDIRECTS, ...(signal && { signal }) }
      const response = await (new URL(url).origin === this.#origin ? this.request(request) : this.external(request))
      // OneDrive (personal) redirects to the new item when it is done.
      if (!response.ok) { await response.discard(); return undefined }
      const status = await response.json<CopyStatus | undefined>()
      if (status?.status === 'completed') return status.resourceId
      if (status?.error || /fail|cancel/i.test(status?.status ?? '')) throw graphError(undefined, status?.error)
      const wait = Number(response.header('retry-after'))
      await this.sleep(wait > 0 ? wait * 1000 : delay, signal)
    }
  }

  /** Ends early when `signal` aborts or the session is closed. */
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return sleep(ms, signal ? AbortSignal.any([signal, this.#closed.signal]) : this.#closed.signal)
  }

  close(): void {
    this.#closed.abort()
    this.#graph.close()
    this.#external.close()
  }

  /**
   * Repeats throttled requests after the pause the server asked for, whatever the method, because they had no effect.
   * Other temporary failures are only repeated for GET, or as often as the request allows: a lost reply does not tell
   * whether a change was made.
   */
  async #run(client: HttpClient, { pauseSignal, ...request }: GraphRequest): Promise<HttpResponse> {
    const replayable = !(request.body instanceof Readable)
    const retries = request.retries ?? ((request.method ?? 'GET') === 'GET' ? this.#context.options.getNumber('connection.retry', 1) : 0)
    const origin = /^https?:/i.test(String(request.url)) ? new URL(request.url).origin : this.#origin
    for (let throttled = 0, failed = 0; ;) {
      await this.#pause(origin, pauseSignal ?? request.signal)
      try {
        return await client.request({ ...request, retries: 0 })
      } catch (e) {
        const error = toBackendError(e)
        if (isCanceled(error) || !error.retriable) throw error
        if (THROTTLED.has(error.status)) {
          const pause = error.retryAfter ?? backoff(throttled)
          if (pause <= MAX_PAUSE) this.#resumeAt.set(origin, Math.max(this.#resumeAt.get(origin) ?? 0, Date.now() + pause))
          if (!replayable || pause > MAX_PAUSE || throttled++ >= MAX_THROTTLED) throw error
          this.#context.log.info('Throttled by the server', { pause, status: error.status })
        } else {
          if (!replayable || failed >= retries) throw error
          await this.sleep(backoff(failed++), request.signal)
        }
      }
    }
  }

  async #pause(origin: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const left = (this.#resumeAt.get(origin) ?? 0) - Date.now()
      if (left <= 0) return
      await this.sleep(left, signal)
    }
  }
}

function backoff(attempt: number): number { return Math.min(1000 * 2 ** attempt, 30_000) }

function withTranscript(context: SessionContext, transcript: TranscriptListener): SessionContext {
  const { login, hostKeys, trust, options, connector, oauth, log, userAgent } = context
  return { login, hostKeys, trust, options, connector, oauth, log, userAgent, transcript }
}

/** Pre-authenticated URLs are secrets: whoever knows one can read or write the file. */
function hideLocation(transcript: TranscriptListener): TranscriptListener {
  return (kind, line) => transcript(kind, line.replace(/^((?:content-)?location: https?:\/\/[^/\s]+).*/i, '$1/********'))
}

function hidePath(transcript: TranscriptListener): TranscriptListener {
  return (kind, line) => transcript(kind, kind === 'request' ? line.replace(/^([A-Z]+) \S+ (HTTP\/[\d.]+)$/, '$1 /******** $2') : line)
}
