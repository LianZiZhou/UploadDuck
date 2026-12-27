import type { SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { HttpClient, basicAuth } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { B2Error, mapError, parseError } from './errors.ts'
import type { B2Authorization } from './types.ts'

/** Longest delay of closing, in ms. */
const CLEAN_UP_TIME = 3000

export interface CallOptions { signal?: AbortSignal; timeout?: number; retries?: number }

/** Calls of the B2 native API. Account tokens expire after a day at the latest and are renewed on the fly. */
export class B2Client {
  readonly #http: HttpClient
  readonly #endpoint: string
  readonly #bodies = new WeakMap<HttpResponse, Buffer>()
  readonly #cleanUps = new Set<Promise<void>>()
  #key: { id: string; secret: string } | undefined
  #authorization: B2Authorization | undefined
  #renewal: Promise<void> | undefined
  /** Called when B2 does not know a bucket id any more. */
  onUnknownBucket: (() => void) | undefined

  constructor(context: SessionContext, endpoint: string) {
    this.#endpoint = endpoint
    this.#http = new HttpClient({
      context,
      authorize: request => { request.headers.authorization = this.authorization.token },
      onUnauthorized: response => this.#unauthorized(response),
      mapError: (response, body) => mapError(response, this.#bodies.get(response) ?? body),
    })
  }

  get authorization(): B2Authorization {
    if (!this.#authorization) throw new BackendError('connection-lost', 'Not connected')
    return this.#authorization
  }

  can(capability: string): boolean { return this.authorization.capabilities.has(capability) }

  async authorize(id: string, secret: string, signal?: AbortSignal): Promise<void> {
    this.#authorization = await this.#authorizeAccount(id, secret, signal)
    this.#key = { id, secret }
  }

  async call<T>(operation: string, body: Record<string, unknown>, options: CallOptions = {}): Promise<T> {
    const { apiUrl, version } = this.authorization
    try {
      return await this.#http.json<T>({ method: 'POST', url: `${apiUrl}/b2api/${version}/${operation}`, json: body, ...options })
    } catch (e) {
      if (e instanceof B2Error && (e.reason === 'bad_bucket_id' || e.reason === 'invalid_bucket_id')) this.onUnknownBucket?.()
      throw e
    }
  }

  request(request: HttpRequest): Promise<HttpResponse> { return this.#http.request(request) }

  /** Sends content to an upload URL, which has a token of its own. */
  async upload<T>(request: HttpRequest): Promise<T> {
    return this.#http.json<T>({ method: 'POST', noAuth: true, retries: 0, ...request })
  }

  /** For the removal of unfinished files, which cost money until then. Closing waits a moment for `work`. */
  cleanUp<T>(work: Promise<T>): Promise<T> {
    const done = work.then(() => {}, () => {}).finally(() => { this.#cleanUps.delete(done) })
    this.#cleanUps.add(done)
    return work
  }

  async close(): Promise<void> {
    if (this.#cleanUps.size) {
      let timer: NodeJS.Timeout | undefined
      await Promise.race([Promise.all(this.#cleanUps), new Promise(resolve => { timer = setTimeout(resolve, CLEAN_UP_TIME) })])
      clearTimeout(timer)
    }
    this.#http.close()
  }

  async #unauthorized(response: HttpResponse): Promise<boolean> {
    const body = await response.buffer(1024 * 1024)
    this.#bodies.set(response, body)
    const code = parseError(body)?.code
    if (code !== 'expired_auth_token' && code !== 'bad_auth_token') return false
    // Parallel requests share one renewal, also those whose refusal arrives after it.
    if (response.authorization !== this.authorization.token) return true
    await (this.#renewal ??= this.#renew().finally(() => { this.#renewal = undefined }))
    return true
  }

  async #renew(): Promise<void> {
    if (!this.#key) throw new BackendError('login-failure')
    this.#authorization = await this.#authorizeAccount(this.#key.id, this.#key.secret)
  }

  async #authorizeAccount(id: string, secret: string, signal?: AbortSignal): Promise<B2Authorization> {
    // Keys restricted to several buckets are only accepted by v4, everything else (and older B2 clones) by v3.
    for (const version of ['v3', 'v4'] as const) {
      const response = await this.#http.request({
        url: `${this.#endpoint}/b2api/${version}/b2_authorize_account`, headers: { authorization: basicAuth(id, secret) },
        noAuth: true, allow: [401], ...(signal && { signal }),
      })
      const body = await response.buffer(1024 * 1024)
      if (response.ok) return parseAuthorization(body, version)
      const error = parseError(body)
      if (error?.code !== 'unsupported' || version === 'v4') {
        throw new BackendError('login-failure', error?.message || 'The application key ID or the application key is wrong', { status: response.status })
      }
    }
    throw new BackendError('login-failure')
  }
}

interface StorageApi {
  apiUrl?: string
  downloadUrl?: string
  s3ApiUrl?: string
  recommendedPartSize?: number
  absoluteMinimumPartSize?: number
  // v3
  capabilities?: string[]
  bucketId?: string | null
  bucketName?: string | null
  namePrefix?: string | null
  // v4
  allowed?: { capabilities?: string[]; buckets?: { id: string; name: string | null }[] | null; namePrefix?: string | null }
}

function parseAuthorization(body: Buffer, version: 'v3' | 'v4'): B2Authorization {
  let json: { accountId?: string; authorizationToken?: string; apiInfo?: { storageApi?: StorageApi } }
  try { json = JSON.parse(body.toString('utf8')) } catch (e) { throw new BackendError('interoperability', 'Invalid JSON in server response', { cause: e }) }
  const api = json.apiInfo?.storageApi
  if (!json.accountId || !json.authorizationToken || !api?.apiUrl || !api.downloadUrl) {
    throw new BackendError('interoperability', 'The application key does not give access to B2 Cloud Storage')
  }
  const buckets = version === 'v4'
    ? api.allowed?.buckets?.map(b => ({ id: b.id, ...(b.name && { name: b.name }) }))
    : api.bucketId ? [{ id: api.bucketId, ...(api.bucketName && { name: api.bucketName }) }] : undefined
  const allowed = version === 'v4' ? api.allowed : api
  return {
    accountId: json.accountId, token: json.authorizationToken, version, apiUrl: api.apiUrl, downloadUrl: api.downloadUrl,
    ...(api.s3ApiUrl && { s3ApiUrl: api.s3ApiUrl }),
    recommendedPartSize: api.recommendedPartSize ?? 100_000_000, minimumPartSize: api.absoluteMinimumPartSize ?? 5_000_000,
    capabilities: new Set(allowed?.capabilities ?? []), ...(buckets && { buckets }), prefix: allowed?.namePrefix ?? '',
  }
}
