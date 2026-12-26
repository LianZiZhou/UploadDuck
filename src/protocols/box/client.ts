import type { SessionContext } from '../../core/contracts/context.ts'
import type { Host, OAuthTokens, ProtocolDescriptor } from '../../core/contracts/host.ts'
import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { retry, runOnce, throwIfAborted } from '../../core/util/async.ts'
import { ITEM_FIELDS } from './types.ts'
import type { BoxErrorBody, BoxItem, BoxPage } from './types.ts'

export const UPLOAD_URL = 'https://upload.box.com/api/2.0'
/** Copying, moving or deleting a large folder is answered after up to ten minutes. */
export const LONG_TIMEOUT = 610_000
const PAGE_SIZE = 1000

const CODES: Record<string, BackendErrorCode> = {
  access_denied_item_locked: 'locked',
  storage_limit_exceeded: 'quota-exceeded', file_size_limit_exceeded: 'quota-exceeded',
  item_name_invalid: 'invalid-filename', item_name_too_long: 'invalid-filename',
  bad_digest: 'checksum-mismatch',
  folder_not_empty: 'conflict',
  // Another operation holds the folder or the name; both go away on their own.
  operation_blocked_temporary: 'retriable', name_temporarily_reserved: 'retriable',
}

export function boxError(status: number, body: BoxErrorBody | undefined): BackendError {
  return new BackendError(CODES[body?.code ?? ''] ?? httpStatusToCode(status), body?.message || undefined, { status, ...(body?.code && { cause: { code: body.code } }) })
}
/** Box asks for separate requests when a large folder is to be moved and changed otherwise. */
export const isTooMuchAtOnce = (e: unknown): boolean => e instanceof BackendError && (e.cause as { code?: string } | undefined)?.code === 'operation_limit_exceeded'

function parseError(body: Buffer): BoxErrorBody | undefined {
  try { return JSON.parse(body.toString('utf8')) as BoxErrorBody } catch { return undefined }
}

/** Only Box itself may see the access token; downloads are redirected to another domain with a signed URL. */
export function isBoxUrl(url: URL): boolean { return url.protocol === 'https:' && /(^|\.)box\.com$/i.test(url.hostname) }

/** Authenticated access to the API. */
export class BoxClient {
  readonly #http: HttpClient
  readonly #closing = new AbortController()
  readonly #host: Host
  readonly #descriptor: ProtocolDescriptor
  readonly #context: SessionContext
  #tokens: OAuthTokens | undefined
  #refreshing: Promise<void> | undefined

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    this.#host = host
    this.#descriptor = descriptor
    this.#context = context
    this.#http = new HttpClient({
      context, baseUrl: `https://${host.hostname}/2.0`,
      authorize: request => { if (this.#tokens && isBoxUrl(request.url)) request.headers.authorization = `Bearer ${this.#tokens.accessToken}` },
      onUnauthorized: async () => { await this.#refresh(); return true },
      // Throttling and server failures keep the default mapping, which honours `Retry-After`.
      mapError: (response, body) => response.status === 429 || response.status >= 500 ? undefined : boxError(response.status, parseError(body)),
    })
  }

  async login(signal?: AbortSignal): Promise<void> {
    this.#tokens = await this.#context.oauth.authorize(this.#host, this.#descriptor, this.#descriptor.oauth!, { ...(signal && { signal }) })
  }

  /** Parallel requests rejected with the same token share one refresh, because Box refresh tokens work only once. */
  #refresh(): Promise<void> {
    this.#refreshing ??= this.#context.oauth.refresh(this.#host, this.#descriptor, this.#descriptor.oauth!, this.#tokens!, this.#closing.signal)
      .then(tokens => { this.#tokens = tokens })
      .finally(() => { this.#refreshing = undefined })
    return this.#refreshing
  }

  /** Does not wait for a login in the browser that has become necessary once the signal aborts. */
  request(request: HttpRequest): Promise<HttpResponse> { return untilAborted(this.#http.request(request), request.signal) }
  async json<T>(request: HttpRequest): Promise<T> { return (await this.request(request)).json<T>() }
  /** For requests whose response body does not matter. */
  async send(request: HttpRequest): Promise<HttpResponse> { const response = await this.request(request); await response.discard(); return response }
  /** For requests that must not be executed twice: when the answer gets lost, `check` finds out what `run` has done. */
  once<T>(run: () => Promise<T>, check: () => Promise<T | undefined>, signal?: AbortSignal): Promise<T> {
    return runOnce(run, check, { retries: this.#context.options.getNumber('connection.retry', 1), ...(signal && { signal }) })
  }

  /** For requests that leave something behind on the server. The signal does not cut them off, and `discard` gets the answer nobody waits for. */
  create<T>({ signal, ...request }: HttpRequest, discard: (created: T) => Promise<unknown>): Promise<T> {
    return retry(async () => {
      throwIfAborted(signal)
      const sending = this.#http.json<T>({ ...request, retries: 0 })
      try { return await untilAborted(sending, signal) } catch (e) {
        if (signal?.aborted) sending.then(discard).catch(() => {})
        throw e
      }
    }, { retries: this.#context.options.getNumber('connection.retry', 2), ...(signal && { signal }) })
  }

  /** One page of a folder, or of the trash with the id `trash`. */
  page(folderId: string, marker?: string, signal?: AbortSignal): Promise<BoxPage<BoxItem>> {
    return this.json({ url: `/folders/${folderId}/items`, query: { fields: ITEM_FIELDS, usemarker: true, limit: PAGE_SIZE, marker }, ...(signal && { signal }) })
  }

  async *pages(folderId: string, first?: BoxPage<BoxItem>, signal?: AbortSignal): AsyncGenerator<BoxItem[]> {
    let page = first ?? await this.page(folderId, undefined, signal)
    for (;;) {
      yield page.entries
      if (!page.next_marker) return
      page = await this.page(folderId, page.next_marker, signal)
    }
  }

  /** All pages of a collection that is addressed by offset. */
  async *offsets<T>(url: string, query: Record<string, string | number | undefined>, limit: number, signal?: AbortSignal): AsyncGenerator<T[]> {
    for (let offset = 0; ;) {
      const page = await this.json<BoxPage<T>>({ url, query: { ...query, limit, offset }, ...(signal && { signal }) })
      yield page.entries
      offset += page.entries.length
      // Larger offsets are rejected.
      if (!page.entries.length || offset >= (page.total_count ?? 0) || offset > 10_000) return
    }
  }

  close(): void {
    this.#closing.abort()
    this.#http.close()
  }
}

export async function errorBody(response: HttpResponse): Promise<BoxErrorBody | undefined> { return parseError(await response.buffer()) }
