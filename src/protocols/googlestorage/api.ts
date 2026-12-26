import { Readable } from 'node:stream'
import type { PathRef, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { sleep } from '../../core/util/async.ts'
import { encodeRfc3986, keyOf, volumeOf } from '../../core/util/paths.ts'
import type { TokenSource } from './auth.ts'
import { isThrottled, isUniformAccess, needsUserProject, storageError } from './errors.ts'
import type { BucketResource, ObjectList } from './types.ts'

export const BUCKETS = '/storage/v1/b'
/** Google asks for exponential backoff when throttling, whatever the user chose for network failures. */
const THROTTLE_RETRIES = 5

export interface Location { bucket: string; key: string }
export interface ApiRequest extends HttpRequest {
  /** Buckets the request refers to; one of them may charge the caller. */
  buckets?: string[]
  /** Path-style request of the XML API instead of the JSON API. */
  xml?: boolean
}

/** Folders are addressed by their placeholder object, whose name ends with a slash. The key of a bucket is empty. */
export function locate(ref: PathRef): Location {
  const bucket = volumeOf(ref.path)
  if (!bucket) throw new BackendError('unsupported', 'Not available for the list of buckets', { path: ref.path })
  const key = keyOf(ref.path)
  return { bucket, key: key && ref.type === 'directory' ? key + '/' : key }
}

/** Like `locate`, for operations on objects only. */
export function locateObject(ref: PathRef): Location {
  const location = locate(ref)
  if (!location.key) throw new BackendError('unsupported', 'Files can only be stored in a bucket', { path: ref.path })
  return location
}

export function isBucket(ref: PathRef): boolean { return volumeOf(ref.path) !== undefined && keyOf(ref.path) === '' }

export const bucketUrl = (bucket: string): string => `${BUCKETS}/${encodeRfc3986(bucket)}`
export const objectUrl = (o: Location): string => `${bucketUrl(o.bucket)}/o/${encodeRfc3986(o.key)}`
/** Slashes are escaped as well, otherwise names like `..` would be resolved as relative paths. */
export const xmlUrl = (o: Location): string => `/${encodeRfc3986(o.bucket)}/${encodeRfc3986(o.key)}`

export const backoff = (attempt: number): number => Math.min(1000 * 2 ** attempt, 32_000) * (0.5 + Math.random() / 2)
export const withSignal = (signal?: AbortSignal): { signal?: AbortSignal } => signal ? { signal } : {}

/** Client of the JSON API, and of the XML API for uploads in parts: authorization, errors, throttling, requester pays. */
export class StorageApi {
  readonly context: SessionContext
  /** `https://storage.googleapis.com` */
  readonly origin: string
  readonly project: string | undefined
  readonly tokens: TokenSource
  readonly http: HttpClient
  /** Whether a bucket has access control lists disabled, as far as known. */
  readonly #uniform = new Map<string, boolean>()
  readonly #requesterPays = new Set<string>()

  constructor(o: { context: SessionContext; origin: string; project?: string; tokens: TokenSource }) {
    this.context = o.context
    this.origin = o.origin
    this.project = o.project
    this.tokens = o.tokens
    this.http = new HttpClient({
      context: o.context, baseUrl: o.origin,
      authorize: async r => {
        if (r.url.origin === o.origin) r.headers.authorization = `Bearer ${await o.tokens.token()}`
      },
      onUnauthorized: async () => { await o.tokens.renew(); return true },
      mapError: (response, body) => storageError(response.status, body.toString('utf8'), response.header('retry-after')),
    })
  }

  async request(options: ApiRequest): Promise<HttpResponse> {
    const { buckets = [], xml, ...request } = options
    const stream = request.body instanceof Readable
    for (let attempt = 0; ; attempt++) {
      const userProject = this.billedProject(buckets)
      try {
        return await this.http.request(xml
          ? { ...request, headers: { ...request.headers, 'x-goog-user-project': userProject } }
          : { ...request, query: { ...request.query, userProject } })
      } catch (e) {
        const error = toBackendError(e)
        if (needsUserProject(error) && this.project && !userProject && buckets.length) {
          for (const bucket of buckets) this.chargesCaller(bucket)
          if (stream) throw new BackendError('retriable', error.message, { cause: e })
        } else if (isThrottled(error) && !stream && attempt < THROTTLE_RETRIES) await sleep(error.retryAfter ?? backoff(attempt), request.signal)
        else throw error
      }
    }
  }

  async json<T>(request: ApiRequest): Promise<T> { return (await this.request(request)).json<T>() }
  async send(request: ApiRequest): Promise<HttpResponse> { const r = await this.request(request); await r.discard(); return r }

  /** From now on requests name the project that pays for them. */
  chargesCaller(bucket: string): void {
    this.#requesterPays.add(bucket)
    this.context.transcript('info', `The bucket ${bucket} charges for access. Project ${this.project} will be billed.`)
  }

  /** Project that pays for requests to these buckets, when they charge the caller. */
  billedProject(buckets: string[]): string | undefined { return buckets.some(b => this.#requesterPays.has(b)) ? this.project : undefined }

  /** Pages of an object listing. */
  async *objects(bucket: string, query: HttpRequest['query'], signal?: AbortSignal): AsyncGenerator<ObjectList> {
    let pageToken: string | undefined
    do {
      const page = await this.json<ObjectList>({ url: `${bucketUrl(bucket)}/o`, query: { ...query, pageToken }, buckets: [bucket], ...withSignal(signal) })
      yield page
      pageToken = page.nextPageToken
    } while (pageToken)
  }

  /** Remembers what a bucket resource tells about its access control. */
  learn(bucket: BucketResource): BucketResource {
    const enabled = bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled
    if (enabled !== undefined) this.#uniform.set(bucket.name, enabled)
    return bucket
  }

  isUniform(bucket: string): boolean { return this.#uniform.get(bucket) ?? false }

  /** Runs a request that uses access control lists, or `fallback` when the bucket has them disabled. */
  async withAcl<T>(bucket: string, run: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    if (this.isUniform(bucket)) return fallback()
    try {
      return await run()
    } catch (e) {
      if (!isUniformAccess(toBackendError(e))) throw e
      this.#uniform.set(bucket, true)
      return fallback()
    }
  }

  close(): void {
    this.http.close()
    this.tokens.close()
  }
}
