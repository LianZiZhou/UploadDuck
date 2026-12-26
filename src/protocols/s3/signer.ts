import { createHash, createHmac } from 'node:crypto'
import { Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'
import type { BodyInput } from '../../core/net/http.ts'
import { encodeRfc3986 } from '../../core/util/paths.ts'
import type { AwsCredentials } from './types.ts'

/**
 * AWS request signing: Signature Version 4 (headers, pre-signed URLs, `aws-chunked` bodies) for any service and region,
 * and the legacy Signature Version 2. Pure functions; nothing here performs I/O.
 */

export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
/** `x-amz-content-sha256` values of `aws-chunked` bodies, see `ChunkedEncoder`. */
export const STREAMING_SIGNED = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD'
export const STREAMING_SIGNED_TRAILER = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER'
export const STREAMING_UNSIGNED_TRAILER = 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'

/** Vendor constants of the V4 scheme. Google Cloud Storage uses the same algorithm with other names. */
export interface SigningDialect { algorithm: string; keyPrefix: string; terminator: string; headerPrefix: string }
export const AWS4: SigningDialect = { algorithm: 'AWS4-HMAC-SHA256', keyPrefix: 'AWS4', terminator: 'aws4_request', headerPrefix: 'x-amz-' }
export const GOOG4: SigningDialect = { algorithm: 'GOOG4-HMAC-SHA256', keyPrefix: 'GOOG4', terminator: 'goog4_request', headerPrefix: 'x-goog-' }

/** Structurally compatible with `OutgoingRequest` of the `authorize` interceptor in `HttpClient`. */
export interface SignTarget {
  method: string
  /** Percent-encoded. */
  url: URL
  headers?: Record<string, string | string[] | undefined>
  /** Used to derive `payloadHash` when that is not given; streams are sent as `UNSIGNED-PAYLOAD`. */
  body?: BodyInput
}

export interface SignV4Options {
  credentials: AwsCredentials
  region: string
  service: string
  date?: Date
  /** Hex SHA-256 of the body, `UNSIGNED-PAYLOAD` or a `STREAMING-...` constant. Defaults to an existing content hash header, then to the hash of `body`. */
  payloadHash?: string
  /** Send the content hash as header. Default: only for object storage (`s3`, `s3-outposts`, `storage`, ...), which requires it. */
  contentHashHeader?: boolean
  /** Object storage signs the path as sent; all other services collapse slashes and encode it once more. */
  encodePathTwice?: boolean
  /** Header names (lower-case) that are left out of the signature, replacing `UNSIGNED_HEADERS`. */
  unsignedHeaders?: ReadonlySet<string>
  dialect?: SigningDialect
  /** Replaces the HMAC, e.g. for `GOOG4-RSA-SHA256`; returns the lower-case hex signature. */
  signString?: (stringToSign: string) => string
}

/** State that signs the chunks of a streaming body. */
export interface V4Seed { signature: string; key: Buffer; date: string; scope: string }
export interface SignedV4 {
  /** Headers to add to the request, including `authorization`. */
  headers: Record<string, string>
  seed: V4Seed
  canonicalRequest: string
  stringToSign: string
}

/** Changed by HTTP libraries and proxies, or not known at signing time. */
export const UNSIGNED_HEADERS: ReadonlySet<string> = new Set([
  'accept', 'accept-encoding', 'authorization', 'connection', 'content-length', 'expect', 'keep-alive', 'proxy-authorization',
  'proxy-connection', 'te', 'transfer-encoding', 'upgrade', 'user-agent', 'x-amzn-trace-id',
])

export function sha256Hex(data: string | Uint8Array): string { return createHash('sha256').update(data).digest('hex') }
function hmac(key: string | Buffer, data: string): Buffer { return createHmac('sha256', key).update(data).digest() }

/** `20130524T000000Z` */
export function amzDate(date: Date): string { return date.toISOString().replace(/[-:]|\.\d{3}/g, '') }

export function payloadHashOf(body: BodyInput | undefined): string {
  if (body === undefined) return EMPTY_SHA256
  if (typeof body === 'string' || body instanceof Uint8Array) return sha256Hex(body)
  if (body instanceof URLSearchParams) return sha256Hex(body.toString())
  return UNSIGNED_PAYLOAD
}

export function signingKey(secret: string, day: string, region: string, service: string, dialect: SigningDialect = AWS4): Buffer {
  return hmac(hmac(hmac(hmac(dialect.keyPrefix + secret, day), region), service), dialect.terminator)
}

function decodeComponent(value: string): string { try { return decodeURIComponent(value) } catch { return value } }

function canonicalPath(pathname: string, twice: boolean): string {
  if (twice) return '/' + pathname.split('/').filter(Boolean).map(encodeRfc3986).join('/') + (/[^/]\/+$/.test(pathname) ? '/' : '')
  return pathname.split('/').map(s => encodeRfc3986(decodeComponent(s))).join('/') || '/'
}

/** Decoded name/value pairs in request order. */
function queryPairs(url: URL): [string, string][] {
  return url.search.slice(1).split('&').filter(Boolean).map(part => {
    const i = part.indexOf('=')
    return i < 0 ? [decodeComponent(part), ''] : [decodeComponent(part.slice(0, i)), decodeComponent(part.slice(i + 1))]
  })
}

const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

function canonicalQuery(url: URL): string {
  return queryPairs(url).map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => byText(a[0], b[0]) || byText(a[1], b[1])).map(([k, v]) => `${k}=${v}`).join('&')
}

function canonicalHeaders(target: SignTarget, extra: Record<string, string>, skip: ReadonlySet<string>): { text: string; names: string } {
  const all = new Map<string, string>([['host', target.url.host]])
  for (const [name, value] of [...Object.entries(target.headers ?? {}), ...Object.entries(extra)]) {
    if (value === undefined || skip.has(name.toLowerCase())) continue
    all.set(name.toLowerCase(), (Array.isArray(value) ? value : [value]).map(v => v.trim().replace(/\s+/g, ' ')).join(','))
  }
  const names = [...all.keys()].sort(byText)
  return { text: names.map(n => `${n}:${all.get(n)}\n`).join(''), names: names.join(';') }
}

function headerOf(headers: SignTarget['headers'], name: string): string | undefined {
  for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() === name && v !== undefined) return Array.isArray(v) ? v.join(',') : v
  return undefined
}

interface Prepared { dialect: SigningDialect; date: string; scope: string; key: Buffer; twice: boolean; skip: ReadonlySet<string>; objectStorage: boolean }

function prepare(options: SignV4Options): Prepared {
  const dialect = options.dialect ?? AWS4
  const date = amzDate(options.date ?? new Date())
  const day = date.slice(0, 8)
  const objectStorage = /^(?:s3|s3-outposts|s3-object-lambda|storage)$/.test(options.service)
  return {
    dialect, date, objectStorage,
    scope: `${day}/${options.region}/${options.service}/${dialect.terminator}`,
    key: signingKey(options.credentials.secretAccessKey, day, options.region, options.service, dialect),
    twice: options.encodePathTwice ?? !objectStorage,
    skip: options.unsignedHeaders ?? UNSIGNED_HEADERS,
  }
}

function finish(p: Prepared, options: SignV4Options, canonicalRequest: string): { stringToSign: string; signature: string } {
  const stringToSign = [p.dialect.algorithm, p.date, p.scope, sha256Hex(canonicalRequest)].join('\n')
  return { stringToSign, signature: options.signString ? options.signString(stringToSign) : hmac(p.key, stringToSign).toString('hex') }
}

/** Signs with an `Authorization` header. Every header that has to be signed must already be in `target.headers`. */
export function signV4(target: SignTarget, options: SignV4Options): SignedV4 {
  const p = prepare(options)
  const { headerPrefix } = p.dialect
  const payload = options.payloadHash ?? headerOf(target.headers, headerPrefix + 'content-sha256') ?? payloadHashOf(target.body)
  const headers: Record<string, string> = { [headerPrefix + 'date']: p.date }
  if (options.contentHashHeader ?? p.objectStorage) headers[headerPrefix + 'content-sha256'] = payload
  if (options.credentials.sessionToken) headers[headerPrefix + 'security-token'] = options.credentials.sessionToken
  const { text, names } = canonicalHeaders(target, headers, p.skip)
  const canonicalRequest = [target.method.toUpperCase(), canonicalPath(target.url.pathname, p.twice), canonicalQuery(target.url), text, names, payload].join('\n')
  const { stringToSign, signature } = finish(p, options, canonicalRequest)
  headers.authorization = `${p.dialect.algorithm} Credential=${options.credentials.accessKeyId}/${p.scope}, SignedHeaders=${names}, Signature=${signature}`
  return { headers, seed: { signature, key: p.key, date: p.date, scope: p.scope }, canonicalRequest, stringToSign }
}

/** `signV4` for use in the `authorize` interceptor of `HttpClient`: adds the headers to `request`. */
export function signRequest(request: SignTarget & { headers: Record<string, string | string[]> }, options: SignV4Options): SignedV4 {
  const signed = signV4(request, options)
  Object.assign(request.headers, signed.headers)
  return signed
}

/** Longest validity of a V4 pre-signed URL. */
export const MAX_PRESIGN_SECONDS = 604_800

/** Pre-signed URL. Headers in `target.headers` become part of the signature and must be sent by whoever uses the URL. */
export function presignV4(target: SignTarget, options: SignV4Options & { expires: number }): URL {
  const p = prepare(options)
  const param = (name: string) => p.dialect.headerPrefix.replace(/(^|-)[a-z]/g, c => c.toUpperCase()) + name
  const { text, names } = canonicalHeaders(target, {}, p.skip)
  const url = new URL(target.url)
  const query: [string, string][] = [
    ...queryPairs(target.url),
    [param('Algorithm'), p.dialect.algorithm], [param('Credential'), `${options.credentials.accessKeyId}/${p.scope}`],
    [param('Date'), p.date], [param('Expires'), String(Math.floor(options.expires))], [param('SignedHeaders'), names],
  ]
  if (options.credentials.sessionToken) query.push([param('Security-Token'), options.credentials.sessionToken])
  const search = query.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&')
  url.search = search
  const payload = options.payloadHash ?? (p.objectStorage ? UNSIGNED_PAYLOAD : payloadHashOf(target.body))
  const canonicalRequest = [target.method.toUpperCase(), canonicalPath(url.pathname, p.twice), canonicalQuery(url), text, names, payload].join('\n')
  url.search = `${search}&${param('Signature')}=${finish(p, options, canonicalRequest).signature}`
  return url
}

// ---- aws-chunked bodies

export interface ChunkedOptions {
  /** From `signV4`; omit for unsigned chunks. */
  seed?: V4Seed
  /** Data bytes per chunk; at least 8 KiB for signed chunks. */
  chunkSize?: number
  /** Header sent after the data, e.g. `x-amz-checksum-crc32`; `value` is called once all data has passed. */
  trailer?: { name: string; value: () => string }
}
export const CHUNK_SIZE = 65_536

/** Encoded size of a body of `size` bytes, needed for `Content-Length`. */
export function chunkedLength(size: number, options: { signed: boolean; chunkSize?: number; trailer?: { name: string; valueLength: number } }): number {
  const chunkSize = options.chunkSize ?? CHUNK_SIZE
  const overhead = (n: number) => n.toString(16).length + (options.signed ? ';chunk-signature='.length + 64 : 0) + 2
  const full = Math.floor(size / chunkSize)
  const rest = size % chunkSize
  let total = full * (overhead(chunkSize) + chunkSize + 2) + (rest ? overhead(rest) + rest + 2 : 0) + overhead(0) + 2
  if (options.trailer) total += options.trailer.name.length + 1 + options.trailer.valueLength + 2 + (options.signed ? 'x-amz-trailer-signature:'.length + 64 + 2 : 0)
  return total
}

/** Frames a body as `aws-chunked`, optionally signing every chunk and appending a trailing checksum. */
export class ChunkedEncoder extends Transform {
  readonly #options: ChunkedOptions
  readonly #size: number
  #previous: string
  #parts: Buffer[] = []
  #length = 0
  constructor(options: ChunkedOptions) {
    super()
    this.#options = options
    this.#size = options.chunkSize ?? CHUNK_SIZE
    this.#previous = options.seed?.signature ?? ''
  }
  #sign(kind: 'PAYLOAD' | 'TRAILER', data: Buffer): string {
    const seed = this.#options.seed!
    const lines = [`AWS4-HMAC-SHA256-${kind}`, seed.date, seed.scope, this.#previous, ...(kind === 'PAYLOAD' ? [EMPTY_SHA256] : []), sha256Hex(data)]
    return this.#previous = hmac(seed.key, lines.join('\n')).toString('hex')
  }
  #header(data: Buffer): string {
    return data.length.toString(16) + (this.#options.seed ? `;chunk-signature=${this.#sign('PAYLOAD', data)}` : '') + '\r\n'
  }
  #emit(): void {
    const data = Buffer.concat(this.#parts, this.#length)
    this.#parts = []; this.#length = 0
    this.push(this.#header(data)); this.push(data); this.push('\r\n')
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    let rest = chunk
    while (this.#length + rest.length >= this.#size) {
      const take = this.#size - this.#length
      this.#parts.push(rest.subarray(0, take)); this.#length += take
      rest = rest.subarray(take)
      this.#emit()
    }
    if (rest.length) { this.#parts.push(rest); this.#length += rest.length }
    cb()
  }
  override _flush(cb: TransformCallback): void {
    if (this.#length) this.#emit()
    let end = this.#header(Buffer.alloc(0))
    const { trailer, seed } = this.#options
    if (trailer) {
      const line = `${trailer.name}:${trailer.value()}`
      end += line + '\r\n'
      if (seed) end += `x-amz-trailer-signature:${this.#sign('TRAILER', Buffer.from(line + '\n'))}\r\n`
    }
    cb(null, end + '\r\n')
  }
}

// ---- Signature Version 2

/** Query parameters that are part of the canonical resource. */
const V2_SUBRESOURCES = new Set([
  'accelerate', 'acl', 'cors', 'defaultObjectAcl', 'delete', 'encryption', 'lifecycle', 'location', 'logging', 'notification', 'partNumber', 'policy',
  'requestPayment', 'restore', 'storageClass', 'tagging', 'torrent', 'uploadId', 'uploads', 'versionId', 'versioning', 'versions', 'website',
  'response-cache-control', 'response-content-disposition', 'response-content-encoding', 'response-content-language', 'response-content-type', 'response-expires',
])

export interface SignV2Options {
  credentials: AwsCredentials
  /** Bucket named by the host name (virtual-host style); it is prepended to the path of the canonical resource. */
  bucket?: string
  /** Percent-encoded path as sent. Defaults to the path of the URL. */
  path?: string
  /** Replaces the value of the Content-MD5 line, for stores that sign other checksum headers there. */
  contentMd5?: string
  date?: Date
  /** `AWS` or `GOOG1`. */
  scheme?: string
  headerPrefix?: string
}

function signatureV2(target: SignTarget, options: SignV2Options, headers: Record<string, string | string[] | undefined>, date: string): string {
  const prefix = options.headerPrefix ?? 'x-amz-'
  const vendor = new Map<string, string>()
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && k.toLowerCase().startsWith(prefix)) vendor.set(k.toLowerCase(), (Array.isArray(v) ? v : [v]).map(s => s.trim()).join(','))
  }
  const sub = queryPairs(target.url).filter(([k]) => V2_SUBRESOURCES.has(k)).sort((a, b) => byText(a[0], b[0]))
  const present = new Set(target.url.search.slice(1).split('&').filter(p => /=./.test(p)).map(p => decodeComponent(p.slice(0, p.indexOf('=')))))
  const resource = (options.bucket ? '/' + options.bucket : '') + (options.path ?? target.url.pathname)
    + (sub.length ? '?' + sub.map(([k, v]) => present.has(k) ? `${k}=${v}` : k).join('&') : '')
  const lines = [target.method.toUpperCase(), options.contentMd5 ?? headerOf(headers, 'content-md5') ?? '', headerOf(headers, 'content-type') ?? '', date,
    ...[...vendor.keys()].sort(byText).map(k => `${k}:${vendor.get(k)}`), resource]
  return createHmac('sha1', options.credentials.secretAccessKey).update(lines.join('\n'), 'utf8').digest('base64')
}

/** Returns the headers to add: `authorization`, `date` and the security token. */
export function signV2(target: SignTarget, options: SignV2Options): Record<string, string> {
  const prefix = options.headerPrefix ?? 'x-amz-'
  const added: Record<string, string> = {}
  if (options.credentials.sessionToken) added[prefix + 'security-token'] = options.credentials.sessionToken
  const vendorDate = headerOf(target.headers, prefix + 'date')
  const date = headerOf(target.headers, 'date') ?? (options.date ?? new Date()).toUTCString()
  if (vendorDate === undefined) added.date = date
  const signature = signatureV2(target, options, { ...target.headers, ...added }, vendorDate === undefined ? date : '')
  added.authorization = `${options.scheme ?? 'AWS'} ${options.credentials.accessKeyId}:${signature}`
  return added
}

/** Pre-signed URL without an upper limit of the validity. `expires` is in seconds from now. */
export function presignV2(target: SignTarget, options: SignV2Options & { expires: number }): URL {
  const prefix = options.headerPrefix ?? 'x-amz-'
  const expires = String(Math.floor((options.date ?? new Date()).getTime() / 1000 + options.expires))
  const token = options.credentials.sessionToken
  const signature = signatureV2(target, options, { ...target.headers, ...(token && { [prefix + 'security-token']: token }) }, expires)
  const url = new URL(target.url)
  const query = [[options.scheme === 'GOOG1' ? 'GoogleAccessId' : 'AWSAccessKeyId', options.credentials.accessKeyId], ['Expires', expires],
    ...(token ? [[prefix + 'security-token', token]] : []), ['Signature', signature]]
  url.search = [url.search.slice(1), ...query.map(([k, v]) => `${k}=${encodeRfc3986(v!)}`)].filter(Boolean).join('&')
  return url
}
