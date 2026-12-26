import { Readable } from 'node:stream'
import type { Host, OptionReader, ProtocolDescriptor, SessionContext, SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { child, childrenOf, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { BaseSession } from '../../core/session/base.ts'
import { retry } from '../../core/util/async.ts'
import { encodePath, keyOf, volumeOf } from '../../core/util/paths.ts'
import { createCloudFrontCdn } from '../cdn/index.ts'
import { awsLogin } from './auth/index.ts'
import { STORAGE_CLASSES } from './choices.ts'
import { homeRegion, isSameService, locate, parseEndpoint, regionFromHost, regionInHost, relocate } from './endpoints.ts'
import type { Location, S3Endpoint } from './endpoints.ts'
import { hasCode, s3Error } from './errors.ts'
import type { S3Error } from './errors.ts'
import { createFeatures } from './features.ts'
import { prefixExists } from './listing.ts'
import {
  ChunkedEncoder, chunkedLength, MAX_PRESIGN_SECONDS, presignV2, presignV4, signRequest, signV2, STREAMING_SIGNED_TRAILER, STREAMING_UNSIGNED_TRAILER, UNSIGNED_PAYLOAD,
} from './signer.ts'
import type { SignTarget, V4Seed } from './signer.ts'
import type { AwsCredentials, AwsCredentialsProvider, AwsLogin, S3Access, S3Request } from './types.ts'

export interface BucketInfo { name: string; region?: string; created?: number }
/** Everything a signature depends on besides the request itself. */
export interface SigningScope { credentials: AwsCredentials; region: string; bucket?: string; bucketInHost: boolean; date: Date }

/** Mutable state of one logical request while it is corrected and repeated. */
interface Progress {
  /** Replaces the discovered region. */
  region?: string
  /** Target of a redirect to another host. */
  url?: URL
  /** `url` belongs to somebody else, who must not see credentials. */
  foreign?: boolean
  renewed: boolean
  /** Changed to path style because the host name of the bucket did not resolve. */
  fellBack?: boolean
  /** Part of a stream body was sent, so the request cannot be repeated. */
  consumed: boolean
}

const MAX_CORRECTIONS = 5
/** Longest delay of closing, in ms. */
const CLEAN_UP_TIME = 3000

/**
 * Connection to Amazon S3 or a compatible store. This class signs and sends requests, finds the region of buckets and corrects
 * requests that were sent to the wrong place; the operations live in the feature modules next to this file.
 *
 * Subclasses can override the protected hooks: `login`, `verify`, `locate`, `sign`, `createFeatures`.
 */
export class S3Session extends BaseSession implements S3Access {
  declare readonly context: SessionContext
  /** Signature Version 2 instead of 4. */
  readonly legacySignature: boolean
  #endpoint: S3Endpoint
  #http: HttpClient | undefined
  #credentials: AwsCredentialsProvider | undefined
  #features: SessionFeatures | undefined
  #cdn: ReturnType<typeof createCloudFrontCdn> | undefined
  #pathStyle: boolean
  #serviceRegion: string | undefined
  readonly #regions = new Map<string, Promise<string>>()
  /** Settled values of `#regions`. */
  readonly #known = new Map<string, string>()
  readonly #accelerated = new Map<string, Promise<boolean>>()
  readonly #aclsDisabled = new Map<string, Promise<boolean>>()
  /** Buckets that charge this account instead of their owner. */
  readonly #charging = new Set<string>()
  readonly #cleanUps = new Set<Promise<void>>()
  /** Server time minus local time in ms. */
  #skew = 0
  /** Cleared when the server does not know the DeleteObjects request. */
  bulkDelete = true
  /** Last used MFA device, offered again in the next prompt. */
  mfaSerial: string | undefined

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    this.#endpoint = parseEndpoint(host, descriptor)
    this.#pathStyle = context.options.getBoolean('s3.bucket.virtualhost.disable', false)
    this.legacySignature = /^aws2$|^AWSSignatureV2$/i.test(descriptor.authorization ?? '')
    this.mfaSerial = context.options.get('s3.mfa.serialnumber') || undefined
  }

  /** CloudFront; only for connections to AWS with an access key. */
  get cdn(): ReturnType<typeof createCloudFrontCdn> | undefined { return this.#cdn }
  get options(): OptionReader { return this.context.options }
  get endpoint(): S3Endpoint { return this.#endpoint }
  get credentials(): AwsCredentialsProvider | undefined { return this.#credentials }
  get aws(): boolean { return this.#endpoint.aws }
  get dnsSuffix(): string { return this.#endpoint.dnsSuffix }
  override get concurrent(): boolean { return true }
  /** Version of the ListObjects API to start with. */
  get listVersion(): 1 | 2 { return this.options.getNumber('s3.listing.version', 2) === 1 ? 1 : 2 }
  /** Ask for URL-encoded keys in listings, which keeps characters that XML cannot represent. */
  get listEncoding(): boolean { return true }

  /** Region of requests without a bucket, and of all requests to compatible stores. */
  get region(): string {
    if (this.#serviceRegion) return this.#serviceRegion
    if (this.aws) return this.#endpoint.region ?? homeRegion(this.#endpoint)
    return this.host.region ?? regionInHost(this.#endpoint.hostname, this.descriptor.regions) ?? this.descriptor.region ?? this.#endpoint.region ?? this.#credentials?.region ?? homeRegion(this.#endpoint)
  }
  /** Region for new buckets. */
  get defaultRegion(): string {
    if (!this.aws) return this.region
    return this.host.region ?? this.descriptor.region ?? this.#endpoint.region ?? this.#credentials?.region ?? this.options.getString('s3.default.region', homeRegion(this.#endpoint))
  }

  override get features(): SessionFeatures {
    if (!this.#features) throw new BackendError('connection-lost', 'Not connected')
    return this.#features
  }

  // ---- hooks

  /** How credentials are obtained. */
  protected login(): AwsLogin | Promise<AwsLogin> { return awsLogin(this.host, this.descriptor, this.context) }

  /** Checks the credentials with the first request; `login-failure` leads to a new login prompt. */
  protected async verify(signal?: AbortSignal): Promise<void> {
    const path = '/' + (this.host.defaultPath ?? this.descriptor.defaultPath ?? '').replace(/^\/+/, '')
    const fixed = this.#endpoint.bucket
    const bucket = fixed ?? volumeOf(path)
    const prefix = fixed ? '' : keyOf(path).replace(/\/+$/, '')
    try {
      if (bucket) await prefixExists(this, bucket, prefix && prefix + '/', signal)
      // Amazon answers anonymous requests to list buckets with a redirect to its web site.
      else if (this.#credentials || !this.aws) await this.listBuckets(signal)
    } catch (e) {
      if (hasCode(e, 'NoSuchBucket') && !fixed) return
      if (!hasCode(e, 'AccessDenied')) throw e
      if (!this.#credentials && bucket) throw new BackendError('login-failure', e.message, { ...(e.status !== undefined && { status: e.status }) })
      this.context.log.info('Login accepted without permission to list', { bucket: bucket ?? '' })
    }
  }

  /** URL of the service, a bucket or an object. */
  protected locate(bucket: string | undefined, key: string | undefined, region: string, accelerate = false): Location {
    return locate(this.#endpoint, bucket, key, { region, pathStyle: this.#pathStyle, dualstack: this.options.getBoolean('s3.endpoint.dualstack.enable', true), accelerate })
  }

  /** Adds the signature to `target.headers`. Returns the state that signs `aws-chunked` bodies. */
  protected sign(target: SignTarget & { headers: Record<string, string | string[]> }, scope: SigningScope, payloadHash?: string): V4Seed | undefined {
    const { credentials, date } = scope
    if (this.legacySignature) {
      Object.assign(target.headers, signV2(target, { credentials, date, ...(scope.bucketInHost && scope.bucket && { bucket: scope.bucket }) }))
      return undefined
    }
    return signRequest(target, { credentials, date, region: scope.region, service: this.#endpoint.service, ...(payloadHash && { payloadHash }) }).seed
  }

  protected createFeatures(): SessionFeatures { return createFeatures(this) }

  // ---- connection

  protected async open(signal?: AbortSignal): Promise<void> {
    this.#http = new HttpClient({ context: this.context, maxSockets: this.options.getNumber('s3.connections.limit', 32) })
    const login = await this.login()
    if (login.interactive) {
      await this.authenticate(login.prompt, login.complete, async c => { this.#credentials = login.provider(c); await this.verify(signal) })
    } else {
      this.#credentials = login.provider({})
      await this.verify(signal)
    }
    if (this.aws && this.#credentials && !this.legacySignature) this.#cdn = createCloudFrontCdn({ host: this.host, context: this.context, s3: this })
    this.#features = this.createFeatures()
  }

  /** For the removal of unfinished uploads, which cost money until then. Closing the session waits a moment for `work`. */
  cleanUp<T>(work: Promise<T>): Promise<T> {
    const done = work.then(() => {}, () => {}).finally(() => { this.#cleanUps.delete(done) })
    this.#cleanUps.add(done)
    return work
  }

  protected async shutdown(): Promise<void> {
    if (this.#cleanUps.size) await within(CLEAN_UP_TIME, Promise.all(this.#cleanUps))
    this.#cdn?.close()
    this.#cdn = undefined
    this.#http?.close()
    this.#http = undefined
    this.#regions.clear()
    this.#accelerated.clear()
    this.#aclsDisabled.clear()
  }

  // ---- requests

  request(request: S3Request): Promise<HttpResponse> { return this.#run(request, async r => r) }
  send(request: S3Request): Promise<HttpResponse> { return this.#run(request, async r => { await r.discard(); return r }) }
  async xml(request: S3Request): Promise<XmlNode> { return (await this.document(request)).root }
  /** Like `xml`, for callers that need the headers as well. */
  document(request: S3Request): Promise<{ root: XmlNode; response: HttpResponse }> {
    return this.#run(request, async response => {
      const root = await response.xml()
      // Long running operations send the status before they know the result.
      if (root.name === 'Error') throw s3Error(response, root, pathOf(request))
      return { root, response }
    })
  }

  async #run<T>(request: S3Request, consume: (response: HttpResponse) => Promise<T>): Promise<T> {
    const progress: Progress = { renewed: false, consumed: false, ...(request.region && { region: request.region }) }
    // A stream is only touched when the server is ready for the body, see `expectContinue`.
    const { body } = request
    const source = body instanceof Readable ? () => { progress.consumed = true; return body }
      : typeof body === 'function' && request.once ? () => { progress.consumed = true; return body() } : body
    let failure: unknown
    const result = await retry(async () => {
      try { return { value: await consume(await this.#corrected({ ...request, ...(source !== undefined && { body: source }) }, progress)) } }
      catch (e) { if (!progress.consumed) throw e; failure = e; return undefined }
    }, {
      retries: request.retries ?? this.options.getNumber('connection.retry', 1), delay: 500, ...(request.signal && { signal: request.signal }),
      onRetry: (e, n) => this.context.log.info('Repeat S3 request', { attempt: n, reason: e.message }),
    })
    if (!result) throw toBackendError(failure)
    return result.value
  }

  /** Sends the request and follows up on answers that tell how to do it right. */
  async #corrected(request: S3Request, progress: Progress): Promise<HttpResponse> {
    for (let n = 0; ; n++) {
      const region = progress.region ?? (request.bucket === undefined ? this.region : await this.bucketRegion(request.bucket, request.signal))
      const credentials = progress.foreign ? undefined : await this.#credentials?.get(request.signal)
      const pathStyle = this.#pathStyle
      let response: HttpResponse
      try {
        response = await this.#exchange(request, region, credentials, progress)
      } catch (e) {
        const err = toBackendError(e)
        // Without a network no name resolves, which says nothing about the server.
        if (err.code === 'resolve-failed' && progress.fellBack) this.#pathStyle = false
        // Servers without wildcard DNS entry do not support virtual-host style.
        if (err.code !== 'resolve-failed' || this.aws || pathStyle || request.bucket === undefined || progress.consumed) throw err
        this.context.log.info('Bucket host name does not resolve, continue with path style requests')
        this.#pathStyle = progress.fellBack = true
        continue
      }
      if (response.ok || request.allow?.includes(response.status)) return response
      let error = await failure(response, request)
      if (request.method === 'HEAD' && !progress.foreign && (response.status === 400 || response.status === 403)) error = await this.#diagnose(request, region, credentials, error)
      // The next attempt of the caller profits from the correction when this one cannot be repeated.
      if (n >= MAX_CORRECTIONS || !this.#correct(error, request, region, credentials, progress, response.url) || progress.consumed) throw error
    }
  }

  /** Answers to HEAD have no body, so the reason of a rejection has to be asked for with GET. */
  async #diagnose(request: S3Request, region: string, credentials: AwsCredentials | undefined, error: S3Error): Promise<S3Error> {
    if (error.s3.s3Code || (error.s3.region && error.s3.region !== region)) return error
    const get: S3Request = { ...request, method: 'GET', ...(request.key ? { headers: { ...request.headers, range: 'bytes=0-0' } } : { query: { 'max-keys': 1 } }) }
    const response = await this.#exchange(get, region, credentials)
    if (response.ok) { await response.discard(); return error }
    return failure(response, request)
  }

  /** Learns from an error. Returns true when the request should be repeated. */
  #correct(error: S3Error, request: S3Request, region: string, credentials: AwsCredentials | undefined, progress: Progress, sent: URL): boolean {
    const { s3 } = error
    const status = Number(error.status)
    const redirect = status >= 301 && status <= 308
    const target = redirect ? redirectTarget(s3, sent) : undefined
    const correct = progress.foreign ? undefined : s3.region ?? (target && regionFromHost(target.hostname))
    if (correct && correct !== region && (redirect || status === 400 || status === 403)) {
      this.context.log.info('Repeat request in other region', { region: correct })
      if (request.bucket === undefined || !this.aws) this.#serviceRegion = correct
      else this.setBucketRegion(request.bucket, correct)
      progress.region = correct
      delete progress.url
      return true
    }
    if (target && target.host !== sent.host && (target.protocol === 'https:' || sent.protocol === 'http:')) {
      progress.foreign ||= !isSameService(this.#endpoint, target.hostname)
      // Some stores hand downloads over to another service; nothing else leaves the provider.
      if (progress.foreign && (this.aws || !request.key || !['GET', 'HEAD'].includes(request.method ?? 'GET'))) return false
      progress.url = target
      return true
    }
    if (progress.foreign) return false
    // It was turned off since the bucket was asked.
    if (request.accelerate && request.bucket !== undefined && status === 400 && error.message.includes('Transfer Acceleration')) {
      this.setAccelerated(request.bucket, false)
      return true
    }
    if (error.code === 'expired-token' && this.#credentials?.invalidate && !progress.renewed) {
      progress.renewed = true
      this.#credentials.invalidate(credentials)
      return true
    }
    if (s3.s3Code === 'RequestTimeTooSkewed' && s3.serverTime !== undefined) {
      const skew = s3.serverTime - Date.now()
      if (Math.abs(skew - this.#skew) < 60_000) return false
      this.#skew = skew
      return true
    }
    return false
  }

  /** One signed request and its answer, whatever the status is. */
  async #exchange(request: S3Request, region: string, credentials: AwsCredentials | undefined, { url: redirected, foreign }: Pick<Progress, 'url' | 'foreign'> = {}): Promise<HttpResponse> {
    const http = this.#http
    if (!http) throw new BackendError('connection-lost', 'Not connected')
    const { bucket, key, signal, trailer } = request
    const accelerate = !!request.accelerate && !redirected && bucket !== undefined && await this.accelerated(bucket, signal)
    const { url, bucketInHost } = !redirected ? this.locate(bucket, key, region, accelerate) : foreign ? { url: new URL(redirected), bucketInHost: false } : relocate(this.#endpoint, redirected, bucket, key)
    if (!foreign) url.search = queryString(request.query)
    const method = request.method ?? 'GET'
    const headers: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(request.headers ?? {})) if (v !== undefined) headers[k.toLowerCase()] = typeof v === 'number' ? String(v) : v
    if (bucket !== undefined && credentials && this.aws && this.options.getBoolean('s3.bucket.requesterpays', true)) headers['x-amz-request-payer'] = 'requester'

    let { body, contentLength, payloadHash } = request
    let seed: V4Seed | undefined
    if (typeof body === 'function' && trailer && contentLength !== undefined && credentials && !this.legacySignature) {
      // Chunk signatures protect the content where TLS does not.
      const signed = url.protocol === 'http:'
      headers['content-encoding'] = ['aws-chunked', headers['content-encoding']].filter(Boolean).join(',')
      headers['x-amz-decoded-content-length'] = String(contentLength)
      headers['x-amz-trailer'] = trailer.name
      payloadHash = signed ? STREAMING_SIGNED_TRAILER : STREAMING_UNSIGNED_TRAILER
      contentLength = chunkedLength(contentLength, { signed, trailer })
      const open = body
      body = () => {
        const source = open()
        const encoder = new ChunkedEncoder({ trailer, ...(signed && seed && { seed }) })
        source.once('error', e => encoder.destroy(e))
        encoder.once('close', () => source.destroy())
        return source.pipe(encoder)
      }
    }
    if (credentials) {
      seed = this.sign({ method, url, headers, ...(body !== undefined && { body }) }, { credentials, region, bucketInHost, date: this.now(), ...(bucket !== undefined && { bucket }) }, payloadHash)
    }
    const response = await http.request({
      method, url, headers, noAuth: true, retries: 0, redirect: 'manual', allow: true,
      ...(body !== undefined && { body }), ...(contentLength !== undefined && { contentLength }),
      ...(request.expectContinue && { expectContinue: true }), ...(signal && { signal }), ...(request.timeout !== undefined && { timeout: request.timeout }),
    })
    if (bucket !== undefined && response.header('x-amz-request-charged')) this.#charging.add(bucket)
    return response
  }

  /** Current time of the server, as far as known. */
  now(): Date { return new Date(Date.now() + this.#skew) }

  /** Longest validity of a pre-signed URL in seconds. */
  get maxPresignSeconds(): number { return this.legacySignature ? Infinity : MAX_PRESIGN_SECONDS }

  /** URL with a signature in its query. Works offline unless the region of the bucket is still unknown. */
  async presign(request: S3Request, expires: number): Promise<string> {
    const credentials = await this.#credentials?.get(request.signal)
    if (!credentials) throw new BackendError('unsupported', 'Signed URLs require an access key')
    const region = request.region ?? (request.bucket === undefined ? this.region : await this.bucketRegion(request.bucket, request.signal))
    const { url, bucketInHost } = this.#link(request.bucket, request.key, region)
    url.search = queryString({ ...request.query, ...(request.bucket !== undefined && this.#charging.has(request.bucket) && !this.legacySignature && { 'x-amz-request-payer': 'requester' }) })
    const target: SignTarget = { method: request.method ?? 'GET', url }
    const date = this.now()
    if (this.legacySignature) return presignV2(target, { credentials, date, expires, ...(bucketInHost && request.bucket && { bucket: request.bucket }) }).href
    return presignV4(target, { credentials, date, region, service: this.#endpoint.service, payloadHash: UNSIGNED_PAYLOAD, expires: Math.min(expires, MAX_PRESIGN_SECONDS) }).href
  }

  /** Unsigned URL for browsers. Works offline: without a known region the global host name of AWS leads to the bucket. */
  publicUrl(bucket: string, key: string): URL { return this.#link(bucket, key, this.#known.get(bucket)).url }

  /** Address for use outside of this application, where IPv6 host names and acceleration are of no use. */
  #link(bucket: string | undefined, key: string | undefined, known: string | undefined): Location {
    const e = this.#endpoint
    if (!e.derivable) return this.locate(bucket, key, known ?? this.region)
    const region = known ?? e.region ?? (e.dnsSuffix === 'amazonaws.com' ? undefined : homeRegion(e))
    const addressing = { region: region ?? homeRegion(e), pathStyle: this.#pathStyle, dualstack: false, accelerate: false }
    // Only virtual hosts of the global name are routed to other regions.
    if (region || !bucket || bucket.includes('.')) return locate(e, bucket, key, addressing)
    return locate({ ...e, derivable: false, bucket: undefined, hostname: `s3.${e.dnsSuffix}` }, bucket, key, addressing)
  }

  /** Value of the `x-amz-copy-source` header without the version. */
  copySource(bucket: string, key: string): string {
    const { arn } = this.#endpoint
    return arn && bucket === this.#endpoint.bucket ? encodeURIComponent(arn) + encodePath(`/object/${key}`) : encodePath(`${bucket}/${key}`)
  }

  /** Storage classes offered for this connection. */
  get storageClasses(): string[] {
    return this.options.getList('s3.storage.class.options', this.aws ? STORAGE_CLASSES.map(c => c.id) : ['STANDARD'])
  }

  // ---- buckets

  /** Remembers the region of a bucket that was learned from an answer. */
  setBucketRegion(bucket: string, region: string): void { this.#regions.set(bucket, Promise.resolve(region)); this.#known.set(bucket, region) }

  bucketRegion(bucket: string, signal?: AbortSignal): Promise<string> {
    if (!this.aws) return Promise.resolve(this.region)
    if (!this.#endpoint.derivable) return Promise.resolve(this.#endpoint.region ?? homeRegion(this.#endpoint))
    return shared(this.#regions, bucket, () => this.#discover(bucket), signal)
  }

  /** Every answer to HEAD, even an error, names the region of the bucket. */
  async #discover(bucket: string): Promise<string> {
    const region = this.#endpoint.region ?? homeRegion(this.#endpoint)
    const credentials = await this.#credentials?.get()
    const response = await this.#exchange({ method: 'HEAD', bucket }, region, credentials)
    await response.discard()
    let found = response.header('x-amz-bucket-region') || undefined
    if (!found && response.ok) found = regionOfConstraint(await (await this.#exchange({ bucket, query: { location: '' } }, region, credentials)).xml())
    this.#known.set(bucket, found ?? region)
    return found ?? region
  }

  /** Whether transfers can use the acceleration endpoint of the bucket. */
  accelerated(bucket: string, signal?: AbortSignal): Promise<boolean> {
    const possible = this.#endpoint.derivable && this.dnsSuffix === 'amazonaws.com' && this.#credentials && !this.legacySignature && !bucket.includes('.')
    if (!possible || !this.options.getBoolean('s3.accelerate.enable', true)) return Promise.resolve(false)
    return shared(this.#accelerated, bucket, () => this.xml({ bucket, query: { accelerate: '' } }).then(root => textOf(root, 'Status') === 'Enabled', e => {
      this.context.log.debug('Transfer acceleration status is unknown', { reason: String(e) })
      return false
    }), signal)
  }
  setAccelerated(bucket: string, enabled: boolean): void { this.#accelerated.set(bucket, Promise.resolve(enabled)) }

  /** Object Ownership “bucket owner enforced”, the default of new buckets. */
  aclsDisabled(bucket: string, signal?: AbortSignal): Promise<boolean> {
    if (!this.aws) return Promise.resolve(false)
    return shared(this.#aclsDisabled, bucket, () => this.xml({ bucket, query: { ownershipControls: '' } }).then(root => textOf(root, 'Rule', 'ObjectOwnership') === 'BucketOwnerEnforced', () => false), signal)
  }

  async listBuckets(signal?: AbortSignal): Promise<BucketInfo[]> {
    if (this.#endpoint.bucket) return [{ name: this.#endpoint.bucket }]
    if (!this.#credentials && this.aws) throw new BackendError('access-denied', 'Listing all buckets requires an access key. Set the path to the name of a public bucket.')
    const buckets: BucketInfo[] = []
    let token: string | undefined
    do {
      const root = await this.xml({ query: { ...(this.aws && !this.legacySignature && { 'max-buckets': 1000 }), 'continuation-token': token }, ...(signal && { signal }) })
      if (root.name === 'ListBucketResult') {
        // The host name stands for one bucket: a CDN or a custom domain.
        const name = textOf(root, 'Name') || this.#endpoint.hostname
        this.#endpoint = { ...this.#endpoint, bucket: name }
        return [{ name }]
      }
      for (const b of childrenOf(child(root, 'Buckets'), 'Bucket')) {
        const name = textOf(b, 'Name') ?? ''
        const region = textOf(b, 'BucketRegion')
        const created = Date.parse(textOf(b, 'CreationDate') ?? '')
        if (region) this.setBucketRegion(name, region)
        buckets.push({ name, ...(region && { region }), ...(Number.isFinite(created) && { created }) })
      }
      const next = textOf(root, 'ContinuationToken') || undefined
      if (next && next === token) throw new BackendError('interoperability', 'Server returned a list of buckets without end')
      token = next
    } while (token)
    return buckets
  }
}

/** Waits for `work`, but not longer than `ms`. */
async function within(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, ms) })])
  clearTimeout(timer)
}

/**
 * Lookup that several operations share. It goes on when one of them is canceled, which only ends the waiting of that one.
 * Failures are not kept.
 */
function shared<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let state = cache.get(key)
  if (!state) {
    const started = state = load()
    cache.set(key, started)
    started.catch(() => { if (cache.get(key) === started) cache.delete(key) })
  }
  if (!signal) return state
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  const cancel = () => reject(new BackendError('canceled'))
  if (signal.aborted) cancel()
  signal.addEventListener('abort', cancel, { once: true })
  state.then(resolve, reject)
  return promise.finally(() => signal.removeEventListener('abort', cancel))
}

/** Region in the answer to `GET ?location`; the oldest regions have special names. */
export function regionOfConstraint(root: XmlNode): string | undefined {
  if (root.name !== 'LocationConstraint') return undefined
  const value = root.text.trim()
  return value === '' || value === 'US' ? 'us-east-1' : value === 'EU' ? 'eu-west-1' : value
}

function pathOf(request: S3Request): string { return '/' + [request.bucket, request.key].filter(v => v !== undefined).join('/') }

async function failure(response: HttpResponse, request: S3Request): Promise<S3Error> {
  return s3Error(response, await response.buffer(1024 * 1024).catch(() => Buffer.alloc(0)), pathOf(request))
}

function queryString(query: S3Request['query']): string {
  // `acl` instead of `acl=`: old servers look for the plain sub-resource name.
  return Object.entries(query ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => encodeURIComponent(k) + (v === '' ? '' : '=' + encodeURIComponent(String(v)))).join('&')
}

function redirectTarget(s3: S3Error['s3'], sent: URL): URL | undefined {
  try {
    if (s3.location) return new URL(s3.location, sent)
    if (!s3.endpoint) return undefined
    const url = new URL(sent)
    url.host = s3.endpoint
    return url
  } catch { return undefined }
}
