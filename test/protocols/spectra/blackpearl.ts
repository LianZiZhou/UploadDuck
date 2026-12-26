import { createHash, createHmac, randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import { crc32 } from 'node:zlib'
import { escapeXml, parseXml, textOf } from '../../../src/core/net/xml.ts'
import type { XmlNode } from '../../../src/core/net/xml.ts'

/**
 * Stateful BlackPearl gateway written from the DS3 API Reference (January 2022) and, where that contradicts itself, the
 * request builders of the vendor's Go and Java SDKs. It rejects everything the reference does not list for a request:
 * unknown parameters, headers of S3 features that DS3 lacks, blobs outside of the announced plan or of an unallocated
 * chunk, wrong sizes, checksums and signatures.
 */
export interface Policy { id: string; name: string; versioning: 'NONE' | 'KEEP_LATEST' | 'KEEP_MULTIPLE_VERSIONS'; checksum: keyof typeof CHECKSUMS; required: boolean; domains: string[] }
interface StoredBlob { id: string; offset: number; length: number; data?: Buffer; checksum?: string; cached: boolean; tape?: string }
export interface Version { id: string; name: string; size: number; created?: Date; latest: boolean; headers: Record<string, string>; blobs: StoredBlob[]; job: string }
export interface Bucket { id: string; name: string; policy: Policy; created: Date; objects: Map<string, Version[]> }
interface JobBlob { version: Version; blob: StoredBlob; done: boolean }
interface JobChunk { id: string; number: number; blobs: JobBlob[]; allocated: boolean; polls: number }
export interface Job { id: string; type: 'PUT' | 'GET'; bucket: Bucket; order: string; status: 'IN_PROGRESS' | 'COMPLETED' | 'CANCELED'; chunks: JobChunk[]; touched: number; ended?: 'cancel' | 'truncate' }
export interface Logged { method: string; path: string; query: Record<string, string>; headers: http.IncomingHttpHeaders; status: number }

/** Bit by bit on purpose, to be independent of the table driven implementation under test. */
function slowCrc32c(data: Buffer): number {
  let c = 0xffffffff
  for (const byte of data) { c ^= byte; for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1 }
  return (c ^ 0xffffffff) >>> 0
}
const be32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b.toString('base64') }
const digest = (name: string) => (data: Buffer) => createHash(name).update(data).digest('base64')
export const CHECKSUMS = {
  MD5: { header: 'content-md5', of: digest('md5') }, CRC_32: { header: 'content-crc32', of: (d: Buffer) => be32(crc32(d)) },
  CRC_32C: { header: 'content-crc32c', of: (d: Buffer) => be32(slowCrc32c(d)) }, SHA_256: { header: 'content-sha256', of: digest('sha256') },
  SHA_512: { header: 'content-sha512', of: digest('sha512') },
}

class Failure extends Error {
  readonly status: number; readonly code: string; readonly headers: Record<string, string>
  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) { super(message); this.status = status; this.code = code; this.headers = headers }
}
interface Reply { status?: number; headers?: Record<string, string>; body?: string | Buffer }
interface Call { method: string; bucket?: string; key: string; query: Record<string, string>; headers: http.IncomingHttpHeaders; body: Buffer }

const SIGNED_PARAMETERS = new Set(['acl', 'delete', 'lifecycle', 'location', 'logging', 'notification', 'partNumber', 'requestPayment', 'torrent', 'uploadId', 'uploads', 'versionId', 'versioning', 'versions', 'website'])
const bool = (v: boolean) => String(v).toUpperCase()
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

export class BlackPearl {
  readonly user = { id: randomUUID(), name: 'spectra', accessKey: 'c3BlY3RyYQ==', secretKey: 's3cr3t+Key/1' }
  readonly policies: Policy[] = []
  readonly buckets = new Map<string, Bucket>()
  readonly jobs = new Map<string, Job>()
  readonly log: Logged[] = []
  /** `DefaultBlobSize`. */
  blobSize = 64 * 2 ** 30
  blobsPerChunk = 100
  /** Chunks collect the first blobs of all objects, then the second ones, as when objects are spread over tapes. */
  interleave = false
  /** Chunks of PUT jobs that fit into the cache at a time. */
  cacheChunks = Infinity
  /** Answers without the chunk before a tape is read. */
  tapePolls = 1
  retryAfter = 1
  pageSize = 1000
  /** False: only administrators may read data policies. */
  administrator = true
  /** A storage domain cannot write. */
  degraded = false
  ejected = new Set<string>()
  /** Changes data on its way into the store. */
  corrupt: ((data: Buffer) => Buffer) | undefined
  /** Sends only this many bytes of a blob and leaves the connection open. */
  stallAfter: number | undefined
  /** Open connections; idle ones wait for the next request. */
  readonly sockets: { idle: boolean }[] = []
  readonly #states = new WeakMap<object, { idle: boolean }>()
  /** Return a reply to answer instead of the gateway. */
  before: ((call: Call) => Reply | undefined | Promise<Reply | undefined>) | undefined
  #server: http.Server | undefined

  constructor() { this.policy('default') }
  policy(name: string, options: Partial<Policy> = {}): Policy {
    const policy: Policy = { id: randomUUID(), name, versioning: 'NONE', checksum: 'MD5', required: false, domains: ['Tape First'], ...options }
    this.policies.push(policy)
    return policy
  }
  bucket(name: string, policy = this.policies[0]!): Bucket {
    const bucket: Bucket = { id: randomUUID(), name, policy, created: new Date(Date.UTC(2024, 0, 2)), objects: new Map() }
    this.buckets.set(name, bucket)
    return bucket
  }
  /** Stores an object behind the back of the client. */
  put(bucket: Bucket, name: string, data: string | Buffer, options: { tape?: string; cached?: boolean; headers?: Record<string, string> } = {}): Version {
    const bytes = Buffer.from(data as string)
    const version = this.#version(bucket, name, bytes.length, 'test', options.headers)
    for (const blob of version.blobs) {
      blob.data = bytes.subarray(blob.offset, blob.offset + blob.length)
      blob.checksum = CHECKSUMS[bucket.policy.checksum].of(blob.data)
      blob.cached = options.cached ?? options.tape === undefined
      if (options.tape) blob.tape = options.tape
    }
    this.#complete(bucket, version)
    return version
  }
  latest(bucket: Bucket, name: string): Version | undefined { return bucket.objects.get(name)?.find(v => v.latest && v.created) }
  data(bucket: Bucket, name: string): Buffer | undefined { const v = this.latest(bucket, name); return v && Buffer.concat(v.blobs.map(b => b.data!)) }
  activeJobs(): Job[] { return [...this.jobs.values()].filter(j => j.status === 'IN_PROGRESS') }
  requests(filter: (r: Logged) => boolean): Logged[] { return this.log.filter(filter) }

  get port(): number { return (this.#server!.address() as AddressInfo).port }
  async start(tls?: { key: string; cert: string }): Promise<this> {
    const handler: http.RequestListener = (q, s) => { void this.#serve(q, s) }
    this.#server = tls ? https.createServer(tls, handler) : http.createServer(handler)
    this.#server.on(tls ? 'secureConnection' : 'connection', (socket: Socket) => {
      const state = { idle: true }
      this.sockets.push(state)
      this.#states.set(socket, state)
      socket.on('error', () => undefined).once('close', () => { this.sockets.splice(this.sockets.indexOf(state), 1) })
    })
    await new Promise<void>(resolve => this.#server!.listen(0, '127.0.0.1', resolve))
    return this
  }
  async stop(): Promise<void> {
    this.#server?.closeAllConnections()
    await new Promise<void>(resolve => this.#server ? this.#server.close(() => resolve()) : resolve())
  }

  async #serve(q: http.IncomingMessage, s: http.ServerResponse): Promise<void> {
    const state = this.#states.get(q.socket)!
    state.idle = false
    s.once('finish', () => { state.idle = true })
    const [rawPath = '/', rawQuery = ''] = q.url!.split(/\?(.*)/s)
    const query: Record<string, string> = {}
    for (const part of rawQuery.split('&').filter(Boolean)) { const i = part.indexOf('='); query[decodeURIComponent(i < 0 ? part : part.slice(0, i))] = i < 0 ? '' : decodeURIComponent(part.slice(i + 1)) }
    const path = decodeURIComponent(rawPath)
    let reply: Reply
    try {
      const chunks: Buffer[] = []
      for await (const chunk of q) chunks.push(chunk as Buffer)
      const slash = path.indexOf('/', 1)
      const bucket = path.slice(1, slash < 0 ? undefined : slash)
      const call: Call = { method: q.method!, ...(bucket && { bucket }), key: slash < 0 ? '' : path.slice(slash + 1), query, headers: q.headers, body: Buffer.concat(chunks) }
      this.#authenticate(call, rawPath, rawQuery)
      if (['PUT', 'POST'].includes(call.method) && q.headers['content-length'] === undefined) throw new Failure(411, 'MissingContentLength', 'Content-Length is required')
      reply = await this.before?.(call) ?? (bucket === '_rest_' ? this.#rest(call) : this.#s3(call))
    } catch (e) {
      if (q.destroyed && !q.complete) return
      const f = e instanceof Failure ? e : new Failure(500, 'InternalError', String((e as Error).stack))
      reply = { status: f.status, headers: f.headers, body: `<Error><Code>${f.code}</Code><HttpErrorCode>${f.status}</HttpErrorCode><Message>${escapeXml(f.message)}</Message><Resource>${escapeXml(path)}</Resource><ResourceId>1</ResourceId></Error>` }
    }
    const status = reply.status ?? 200
    this.log.push({ method: q.method!, path, query, headers: q.headers, status })
    const body = Buffer.from((reply.body ?? '') as string)
    s.writeHead(status, { 'x-amz-request-id': String(this.log.length), 'content-length': body.length, ...reply.headers })
    if (this.stallAfter !== undefined && q.method === 'GET' && query.job && query.offset) { s.write(body.subarray(0, this.stallAfter)); return }
    s.end(q.method === 'HEAD' ? undefined : body)
  }

  /** Signature Version 2 in the Authorization header. Any checksum header takes the place of Content-MD5. */
  #authenticate(call: Call, rawPath: string, rawQuery: string): void {
    const { headers } = call
    const denied = (message: string) => new Failure(403, 'AccessDenied', message)
    const match = /^AWS ([^:]+):(.+)$/.exec(headers.authorization ?? '')
    if (!match) throw denied('Only Signature Version 2 is supported')
    if (match[1] !== this.user.accessKey) throw new Failure(403, 'InvalidAccessKeyId', 'The access id does not exist')
    if (!headers.date || Math.abs(Date.parse(headers.date) - Date.now()) > 900_000) throw new Failure(403, 'RequestTimeTooSkewed', 'Date is missing or wrong')
    const sums = Object.values(CHECKSUMS).map(c => headers[c.header]).filter(v => v !== undefined)
    if (sums.length > 1) throw new Failure(400, 'InvalidDigest', 'More than one checksum')
    const amz = Object.keys(headers).filter(k => k.startsWith('x-amz-')).sort().map(k => `${k}:${String(headers[k]).trim()}\n`).join('')
    const sub = rawQuery.split('&').filter(p => SIGNED_PARAMETERS.has(p.split('=')[0]!)).map(p => p.replace(/=$/, '')).sort()
    const text = [call.method, sums[0] ?? '', headers['content-type'] ?? '', headers.date, amz + rawPath + (sub.length ? '?' + sub.join('&') : '')].join('\n')
    if (createHmac('sha1', this.user.secretKey).update(text).digest('base64') !== match[2]) throw new Failure(403, 'SignatureDoesNotMatch', 'The signature does not match')
    for (const name of Object.keys(headers)) if (name.startsWith('x-amz-') && !name.startsWith('x-amz-meta-')) throw new Failure(400, 'InvalidArgument', `Header ${name} is not part of DS3`)
    const value = sums[0]
    if (value !== undefined) for (const c of Object.values(CHECKSUMS)) if (headers[c.header] !== undefined && c.of(call.body) !== value) throw new Failure(400, 'BadDigest', 'The checksum does not match the data')
  }

  #only(call: Call, ...names: string[]): void {
    for (const name of Object.keys(call.query)) if (!names.includes(name)) throw new Failure(400, 'InvalidArgument', `Parameter ${name} is not supported by ${call.method} ${call.bucket ?? ''}/${call.key}`)
  }
  #bucketBy(value: string | undefined): Bucket {
    const found = this.buckets.get(value ?? '') ?? [...this.buckets.values()].find(b => b.id === value)
    if (!found) throw new Failure(404, 'NoSuchBucket', `Bucket ${value} does not exist`)
    return found
  }
  #find(bucket: Bucket, name: string, versionId?: string): Version {
    const version = versionId === undefined ? this.latest(bucket, name) : bucket.objects.get(name)?.find(v => v.id === versionId && v.created)
    if (!version) throw new Failure(404, 'NoSuchKey', `Object ${name} does not exist`)
    return version
  }
  #version(bucket: Bucket, name: string, size: number, job: string, headers: Record<string, string> = {}): Version {
    const version: Version = { id: randomUUID(), name, size, latest: false, headers, job, blobs: Array.from({ length: Math.max(1, Math.ceil(size / this.blobSize)) }, (_, i) => ({ id: randomUUID(), offset: i * this.blobSize, length: Math.min(this.blobSize, size - i * this.blobSize), cached: false })) }
    bucket.objects.set(name, [version, ...bucket.objects.get(name) ?? []])
    return version
  }
  #complete(bucket: Bucket, version: Version): void {
    version.created = new Date()
    const keep = bucket.policy.versioning === 'KEEP_MULTIPLE_VERSIONS'
    const all = bucket.objects.get(version.name)!
    for (const v of all) v.latest = v === version
    bucket.objects.set(version.name, keep ? all : [version])
  }
  #delete(bucket: Bucket, name: string, versionId?: string): void {
    const version = this.#find(bucket, name, versionId)
    if (bucket.policy.versioning === 'KEEP_MULTIPLE_VERSIONS' && versionId === undefined) { for (const v of bucket.objects.get(name)!) v.latest = false; return }
    const rest = bucket.objects.get(name)!.filter(v => v !== version)
    if (rest.length) bucket.objects.set(name, rest); else bucket.objects.delete(name)
  }

  // ---- Amazon S3 operations
  #s3(call: Call): Reply {
    const { method, key, query } = call
    if (!call.bucket) {
      this.#only(call)
      if (method !== 'GET') throw new Failure(405, 'MethodNotAllowed', method)
      return { body: `<ListAllMyBucketsResult><Buckets>${[...this.buckets.values()].map(b => `<Bucket><CreationDate>${b.created.toISOString()}</CreationDate><Name>${escapeXml(b.name)}</Name></Bucket>`).join('')}</Buckets><Owner><DisplayName>${this.user.name}</DisplayName><ID>${this.user.id}</ID></Owner></ListAllMyBucketsResult>` }
    }
    if (!key && method === 'PUT') {
      this.#only(call)
      return this.#createBucket(call.bucket, undefined, 200)
    }
    const bucket = this.#bucketBy(call.bucket)
    if (!key) switch (method) {
      case 'HEAD': this.#only(call); return {}
      case 'GET': return this.#list(call, bucket)
      case 'DELETE':
        this.#only(call)
        if (bucket.objects.size) throw new Failure(409, 'BucketNotEmpty', 'The bucket is not empty')
        this.buckets.delete(bucket.name)
        return { status: 204 }
      case 'POST': return this.#deleteMany(call, bucket)
      default: throw new Failure(405, 'MethodNotAllowed', method)
    }
    switch (method) {
      case 'HEAD': this.#only(call, 'version_id'); return { headers: this.#headers(bucket, this.#find(bucket, key, query.version_id)) }
      case 'GET': this.#only(call, 'job', 'offset', 'version_id'); return this.#read(call, bucket)
      case 'PUT': this.#only(call, 'job', 'offset'); return this.#write(call, bucket)
      case 'DELETE': this.#only(call, 'version_id'); this.#delete(bucket, key, query.version_id); return { status: 204 }
      default: throw new Failure(405, 'MethodNotAllowed', `${method} on objects`)
    }
  }
  #etag(version: Version): string {
    const md5 = createHash('md5').update(version.blobs.length === 1 ? version.blobs[0]!.data! : version.blobs.map(b => b.checksum).join()).digest('hex')
    return version.blobs.length === 1 ? md5 : `${md5}-${version.blobs.length}`
  }
  /** The reference shows neither Last-Modified nor Content-Type. */
  #headers(bucket: Bucket, version: Version): Record<string, string> {
    return {
      ...version.headers, etag: `"${this.#etag(version)}"`, 'creation-date': version.created!.toISOString(), 'version-id': version.id, 'content-length': String(version.size),
      'ds3-blob-checksum-type': bucket.policy.checksum, ...Object.fromEntries(version.blobs.map(b => [`ds3-blob-checksum-offset-${b.offset}`, b.checksum!])),
    }
  }
  #list(call: Call, bucket: Bucket): Reply {
    this.#only(call, 'delimiter', 'marker', 'max-keys', 'prefix', 'versions')
    const { delimiter = '', marker = '', prefix = '' } = call.query
    const versions = 'versions' in call.query
    const max = Math.min(Number(call.query['max-keys'] ?? 1000), this.pageSize)
    let out = '', count = 0, last = '', truncated = false
    for (const name of [...bucket.objects.keys()].sort(byBytes)) {
      if (!name.startsWith(prefix)) continue
      const cut = delimiter ? name.indexOf(delimiter, prefix.length) : -1
      const entry = cut < 0 ? name : name.slice(0, cut + delimiter.length)
      if (byBytes(entry, marker) <= 0 || entry === last) continue
      const shown = bucket.objects.get(name)!.filter(v => versions || v.latest || !v.created)
      if (!shown.length) continue
      if (count >= max) { truncated = true; break }
      count++; last = entry
      if (cut >= 0) { out += `<CommonPrefixes><Prefix>${escapeXml(entry)}</Prefix></CommonPrefixes>`; continue }
      for (const v of shown) {
        const element = versions ? 'Version' : 'Contents'
        out += `<${element}>${v.created ? `<ETag>"${this.#etag(v)}"</ETag>` : '<ETag/>'}${versions ? `<IsLatest>${v.latest}</IsLatest>` : ''}<Key>${escapeXml(name)}</Key>${v.created ? `<LastModified>${v.created.toISOString()}</LastModified>` : '<LastModified/>'}<Owner><DisplayName>${this.user.name}</DisplayName><ID>${this.user.id}</ID></Owner><Size>${v.size}</Size><StorageClass/>${versions ? `<VersionId>${v.id}</VersionId>` : ''}</${element}>`
      }
    }
    return { body: `<ListBucketResult>${out}<CreationDate>${bucket.created.toISOString()}</CreationDate><Delimiter>${delimiter}</Delimiter><IsTruncated>${truncated}</IsTruncated><Marker>${escapeXml(marker)}</Marker><MaxKeys>${max}</MaxKeys><Name>${escapeXml(bucket.name)}</Name>${truncated && delimiter ? `<NextMarker>${escapeXml(last)}</NextMarker>` : '<NextMarker/>'}<Prefix>${escapeXml(prefix)}</Prefix></ListBucketResult>` }
  }
  #deleteMany(call: Call, bucket: Bucket): Reply {
    this.#only(call, 'delete')
    const root = this.#xml(call, 'Delete')
    if (!root.children.length || root.children.length > 1000) throw new Failure(400, 'MalformedXML', 'One to 1000 objects')
    return { body: `<DeleteResult>${root.children.map(o => {
      if (o.name !== 'Object' || o.children.some(c => c.name !== 'Key')) throw new Failure(400, 'MalformedXML', o.name)
      const name = textOf(o, 'Key')!
      try { this.#delete(bucket, name); return `<Deleted><Key>${escapeXml(name)}</Key></Deleted>` } catch (e) { return `<Error><Code>ObjectNotFound</Code><Key>${escapeXml(name)}</Key><Message>${escapeXml((e as Error).message)}</Message></Error>` }
    }).join('')}</DeleteResult>` }
  }

  // ---- blobs
  #jobBlob(call: Call, bucket: Bucket, type: Job['type']): { job: Job; chunk: JobChunk; item: JobBlob } {
    const { job: id, offset } = call.query
    if (id === undefined || offset === undefined) throw new Failure(400, 'InvalidArgument', 'This gateway only accepts transfers that belong to a job')
    const job = this.jobs.get(id)
    if (!job || job.status === 'CANCELED') throw new Failure(404, 'NOT_FOUND', `Job ${id} does not exist`)
    if (job.type !== type || job.bucket !== bucket) throw new Failure(409, 'CONFLICT', 'The job does not match the request')
    for (const chunk of job.chunks) for (const item of chunk.blobs) {
      if (item.version.name !== call.key || item.blob.offset !== Number(offset) || (call.query.version_id !== undefined && call.query.version_id !== item.version.id)) continue
      if (!chunk.allocated) throw new Failure(503, 'SERVICE_UNAVAILABLE', 'The chunk is not ready for client processing', { 'retry-after': String(this.retryAfter) })
      return { job, chunk, item }
    }
    throw new Failure(404, 'NOT_FOUND', `No blob of ${call.key} at ${offset} in this job`)
  }
  #finishBlob(job: Job, item: JobBlob): void {
    item.done = true
    job.touched = Date.now()
    if (job.chunks.every(c => c.blobs.every(b => b.done))) job.status = 'COMPLETED'
  }
  #write(call: Call, bucket: Bucket): Reply {
    const { job, item } = this.#jobBlob(call, bucket, 'PUT')
    if (item.done) throw new Failure(409, 'CONFLICT', 'The blob was already received')
    if (call.body.length !== item.blob.length) throw new Failure(400, 'BAD_REQUEST', `Expected ${item.blob.length} bytes, got ${call.body.length}`)
    const sum = CHECKSUMS[bucket.policy.checksum]
    if (bucket.policy.required && call.headers[sum.header] === undefined) throw new Failure(400, 'BAD_REQUEST', `The data policy requires a ${bucket.policy.checksum} checksum`)
    item.blob.data = this.corrupt?.(call.body) ?? call.body
    item.blob.checksum = sum.of(item.blob.data)
    item.blob.cached = true
    for (const [k, v] of Object.entries(call.headers)) if (k.startsWith('x-amz-meta-')) item.version.headers[k] = String(v)
    this.#finishBlob(job, item)
    if (item.version.blobs.every(b => b.data)) this.#complete(bucket, item.version)
    return { headers: { etag: `"${createHash('md5').update(call.body).digest('hex')}"` } }
  }
  #read(call: Call, bucket: Bucket): Reply {
    const { job, item: { blob }, item } = this.#jobBlob(call, bucket, 'GET')
    const headers: Record<string, string> = { etag: `"${this.#etag(item.version)}"`, 'content-type': 'application/octet-stream' }
    const range = call.headers.range
    this.#finishBlob(job, item)
    if (range === undefined) return { headers: { ...headers, [CHECKSUMS[bucket.policy.checksum].header]: blob.checksum! }, body: blob.data! }
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? []
    const from = Number(a) - blob.offset, to = Number(b) - blob.offset
    if (!(from >= 0 && to >= from && to < blob.length)) throw new Failure(416, 'InvalidRange', `${range} is outside of the blob`)
    return { status: 206, headers: { ...headers, 'content-range': `bytes ${a}-${b}/${item.version.size}` }, body: blob.data!.subarray(from, to + 1) }
  }

  // ---- DS3 operations
  #xml(call: Call, root: string): XmlNode {
    if (!call.body.length) throw new Failure(400, 'BAD_REQUEST', 'The request needs a payload')
    const node = parseXml(call.body)
    if (node.name !== root) throw new Failure(400, 'BAD_REQUEST', `Expected ${root}`)
    return node
  }
  #objects(call: Call, required: string[], optional: string[]): Record<string, string>[] {
    const nodes = this.#xml(call, 'Objects').children
    if (!nodes.length || nodes.length > 500_000) throw new Failure(400, 'BAD_REQUEST', 'One to 500,000 objects')
    return nodes.map(({ name, attrs }) => {
      const wrong = Object.keys(attrs).filter(a => !required.includes(a) && !optional.includes(a)).concat(required.filter(a => !attrs[a]))
      if (name !== 'Object' || wrong.length) throw new Failure(400, 'BAD_REQUEST', `Invalid object: ${wrong}`)
      return attrs
    })
  }
  #rest(call: Call): Reply {
    const [, type = '', id = ''] = /^([^/]*)\/?(.*?)\/?$/s.exec(call.key)!
    const route = `${call.method} ${type}${id ? '/' : ''}`
    switch (route) {
      case 'POST bucket': this.#only(call, 'name', 'data_policy_id', 'user_id', 'id'); return this.#createBucket(call.query.name ?? '', call.query.data_policy_id, 201)
      case 'GET bucket': this.#only(call, 'data_policy_id', 'name', 'user_id', 'page_length', 'page_offset'); return { body: `<Data>${[...this.buckets.values()].filter(b => [undefined, b.policy.id, b.policy.name].includes(call.query.data_policy_id)).map(b => `<Bucket>${this.#bucketXml(b)}</Bucket>`).join('')}</Data>` }
      case 'GET bucket/': this.#only(call); return { body: `<Data>${this.#bucketXml(this.#bucketBy(id))}</Data>` }
      case 'DELETE bucket/': {
        this.#only(call, 'force')
        const bucket = this.#bucketBy(id)
        if (bucket.objects.size && !('force' in call.query)) throw new Failure(409, 'CONFLICT', 'The bucket is not empty')
        this.buckets.delete(bucket.name)
        return { status: 204 }
      }
      case 'PUT bucket/': return this.#bucketOperation(call, this.#bucketBy(id))
      case 'GET data_policy': this.#admin(); this.#only(call); return { body: `<Data>${this.policies.map(p => `<DataPolicy>${this.#policyXml(p)}</DataPolicy>`).join('')}</Data>` }
      case 'GET data_policy/': this.#admin(); this.#only(call); return { body: `<Data>${this.#policyXml(this.#policyBy(id))}</Data>` }
      case 'PUT data_policy/': {
        this.#admin(); this.#only(call, 'versioning')
        const policy = this.#policyBy(id)
        const { versioning } = call.query
        if (versioning !== 'NONE' && versioning !== 'KEEP_LATEST' && versioning !== 'KEEP_MULTIPLE_VERSIONS') throw new Failure(400, 'BAD_REQUEST', 'versioning')
        policy.versioning = versioning
        return { body: `<Data>${this.#policyXml(policy)}</Data>` }
      }
      case 'GET data_persistence_rule': this.#admin(); this.#only(call); return { body: `<Data>${this.policies.flatMap(p => p.domains.map(d => `<DataPersistenceRule><DataPolicyId>${p.id}</DataPolicyId><Id>${randomUUID()}</Id><State>NORMAL</State><StorageDomainId>domain-${escapeXml(d)}</StorageDomainId><Type>PERMANENT</Type></DataPersistenceRule>`)).join('')}</Data>` }
      case 'GET storage_domain': this.#admin(); this.#only(call); return { body: `<Data>${[...new Set(this.policies.flatMap(p => p.domains))].map(d => `<StorageDomain><Id>domain-${escapeXml(d)}</Id><Name>${escapeXml(d)}</Name></StorageDomain>`).join('')}</Data>` }
      case 'GET job_chunk': return this.#chunks(call)
      case 'PUT job/': { this.#only(call, 'created_at', 'name', 'priority'); const job = this.#job(id); job.touched = Date.now(); return { body: this.#jobXml(job, job.chunks) } }
      case 'DELETE job/': {
        this.#only(call, 'force')
        const job = this.#job(id)
        if (job.status !== 'IN_PROGRESS') throw new Failure(404, 'NOT_FOUND', 'The job is not active')
        this.#endJob(job, 'force' in call.query ? 'cancel' : 'truncate')
        return { status: 204 }
      }
      case 'DELETE folder/': {
        this.#only(call, 'bucket_id', 'recursive')
        if (!('recursive' in call.query)) throw new Failure(400, 'BAD_REQUEST', 'recursive is required')
        const bucket = this.#bucketBy(call.query.bucket_id)
        const names = [...bucket.objects.keys()].filter(n => n.startsWith(id + '/') && this.latest(bucket, n))
        if (!names.length) throw new Failure(404, 'NOT_FOUND', `Folder ${id} does not exist`)
        for (const name of names) this.#delete(bucket, name)
        return { status: 204 }
      }
      case 'PUT object': {
        this.#only(call, 'bucket_id', 'name', 'version_id')
        const bucket = this.#bucketBy(call.query.bucket_id)
        if (bucket.policy.versioning !== 'KEEP_MULTIPLE_VERSIONS') throw new Failure(409, 'CONFLICT', 'The data policy keeps no versions')
        const all = bucket.objects.get(call.query.name ?? '') ?? []
        const version = all.find(v => v.created && (call.query.version_id === undefined || v.id === call.query.version_id))
        if (!version) throw new Failure(404, 'NOT_FOUND', 'No such version')
        for (const v of all) v.latest = v === version
        return { body: `<Data><BucketId>${bucket.id}</BucketId><CreationDate/><Id>${version.id}</Id><Latest>TRUE</Latest><Name>${escapeXml(version.name)}</Name><Type>DATA</Type></Data>` }
      }
      default: throw new Failure(405, 'METHOD_NOT_ALLOWED', route)
    }
  }
  #admin(): void { if (!this.administrator) throw new Failure(403, 'FORBIDDEN', 'Administrators only') }
  #policyBy(id: string): Policy {
    const policy = this.policies.find(p => p.id === id || p.name === id)
    if (!policy) throw new Failure(404, 'NOT_FOUND', `Data policy ${id} does not exist`)
    return policy
  }
  #job(id: string | undefined): Job {
    const job = this.jobs.get(id ?? '')
    if (!job || job.status === 'CANCELED') throw new Failure(404, 'NOT_FOUND', `Job ${id} does not exist`)
    return job
  }
  #createBucket(name: string, policyId: string | undefined, status: number): Reply {
    if (!name || /[:/ ]/.test(name) || name.length > 255) throw new Failure(400, 'InvalidBucketName', `Invalid bucket name ${name}`)
    if (this.buckets.has(name)) throw new Failure(409, 'BucketAlreadyExists', 'The bucket exists')
    if (policyId === undefined && this.policies.length > 1) throw new Failure(400, 'BAD_REQUEST', 'A data policy must be specified since there is more than one')
    const bucket = this.bucket(name, policyId === undefined ? this.policies[0]! : this.#policyBy(policyId))
    return { status, body: status === 201 ? `<Data>${this.#bucketXml(bucket)}</Data>` : '' }
  }
  #bucketXml(b: Bucket): string { return `<CreationDate>${b.created.toISOString()}</CreationDate><DataPolicyId>\n  ${b.policy.id}\n</DataPolicyId><Id>${b.id}</Id><LastPreferredChunkSizeInBytes/><LogicalUsedCapacity>0</LogicalUsedCapacity><Name>${escapeXml(b.name)}</Name><UserId>${this.user.id}</UserId>` }
  #policyXml(p: Policy): string { return `<AlwaysForcePutJobCreation>FALSE</AlwaysForcePutJobCreation><BlobbingEnabled>TRUE</BlobbingEnabled><ChecksumType>${p.checksum}</ChecksumType><DefaultBlobSize/><EndToEndCrcRequired>${bool(p.required)}</EndToEndCrcRequired><Id>${p.id}</Id><MaxVersionsToKeep>1000</MaxVersionsToKeep><Name>${escapeXml(p.name)}</Name><Versioning>${p.versioning}</Versioning>` }

  #bucketOperation(call: Call, bucket: Bucket): Reply {
    const operation = call.query.operation?.toUpperCase()
    switch (operation) {
      case 'VERIFY_SAFE_TO_START_BULK_PUT':
        this.#only(call, 'operation')
        if (this.degraded) throw new Failure(409, 'CONFLICT', 'A storage domain cannot write')
        return {}
      case 'START_BULK_PUT': {
        this.#only(call, 'operation', 'name', 'priority', 'max_upload_size')
        const objects = this.#objects(call, ['Name', 'Size'], [])
        if (this.degraded) throw new Failure(409, 'CONFLICT', 'A storage domain cannot write')
        if (new Set(objects.map(o => o.Name)).size !== objects.length) throw new Failure(400, 'BAD_REQUEST', 'Duplicate names')
        for (const o of objects) {
          if (!/^\d+$/.test(o.Size!)) throw new Failure(400, 'BAD_REQUEST', 'Size')
          const all = bucket.objects.get(o.Name!) ?? []
          if (all.some(v => !v.created)) throw new Failure(409, 'CONFLICT', `${o.Name} is part of an active job`)
          if (all.length && bucket.policy.versioning === 'NONE') throw new Failure(409, 'CONFLICT', `Object ${o.Name} already exists`)
        }
        const job = this.#newJob('PUT', bucket, 'NONE')
        this.#plan(job, objects.flatMap(o => { const version = this.#version(bucket, o.Name!, Number(o.Size), job.id); return version.blobs.map(blob => ({ version, blob, done: false })) }))
        return { body: this.#jobXml(job, job.chunks) }
      }
      case 'START_BULK_GET': case 'START_BULK_STAGE': {
        this.#only(call, 'operation', 'name', 'priority', ...(operation === 'START_BULK_GET' ? ['chunk_client_processing_order_guarantee'] : []))
        const wanted = this.#objects(call, ['Name'], ['Length', 'Offset', 'VersionId']).flatMap(o => {
          const version = this.#find(bucket, o.Name!, o.VersionId)
          const from = Number(o.Offset ?? 0), to = o.Length === undefined ? version.size : from + Number(o.Length)
          if (to > version.size) throw new Failure(400, 'BAD_REQUEST', 'The range exceeds the object')
          return version.blobs.filter(b => (b.offset < to && b.offset + b.length > from) || version.size === 0).map(blob => ({ version, blob, done: false }))
        })
        const offline = wanted.filter(w => !w.blob.cached && w.blob.tape && this.ejected.has(w.blob.tape)).map(w => w.blob.tape)
        if (offline.length) throw new Failure(409, 'CONFLICT', `Some of the data requested is offline (e.g. ejected, offline, or quiesced) and must first be brought online. Online: [${offline}]`)
        const job = this.#newJob('GET', bucket, call.query.chunk_client_processing_order_guarantee ?? 'IN_ORDER')
        this.#plan(job, wanted)
        if (operation === 'START_BULK_STAGE') { for (const w of wanted) w.blob.cached = true; job.status = 'COMPLETED' }
        return { body: this.#jobXml(job, job.chunks) }
      }
      case 'GET_PHYSICAL_PLACEMENT': {
        this.#only(call, 'operation', 'full_details', 'storage_domain')
        const found = this.#objects(call, ['Name'], ['VersionId']).flatMap(o => bucket.objects.get(o.Name!)?.filter(v => v.created && (o.VersionId === undefined ? v.latest : v.id === o.VersionId)) ?? [])
        return { body: `<Data>${found.flatMap(v => v.blobs.map(b => this.#blobXml(bucket, v, b, `<PhysicalPlacement><AzureTargets/><Ds3Targets/><Pools/><S3Targets/><Tapes>${b.tape ? `<Tape><BarCode>${b.tape}</BarCode><Id>${randomUUID()}</Id><State>${this.ejected.has(b.tape) ? 'EJECTED' : 'NORMAL'}</State></Tape>` : ''}</Tapes></PhysicalPlacement>`))).join('')}</Data>` }
      }
      default: throw new Failure(400, 'BAD_REQUEST', `Unsupported operation ${operation}`)
    }
  }

  // ---- jobs
  #newJob(type: Job['type'], bucket: Bucket, order: string): Job {
    const job: Job = { id: randomUUID(), type, bucket, order, status: 'IN_PROGRESS', chunks: [], touched: Date.now() }
    this.jobs.set(job.id, job)
    return job
  }
  #plan(job: Job, planned: JobBlob[]): void {
    const blobs = this.interleave ? planned.toSorted((a, b) => a.blob.offset - b.blob.offset) : planned
    for (let i = 0; i < blobs.length; i += this.blobsPerChunk) job.chunks.push({ id: randomUUID(), number: job.chunks.length + 1, blobs: blobs.slice(i, i + this.blobsPerChunk), allocated: false, polls: 0 })
  }
  #endJob(job: Job, how: 'cancel' | 'truncate'): void {
    job.status = 'CANCELED'
    job.ended = how
    if (job.type === 'PUT') for (const version of new Set(job.chunks.flatMap(c => c.blobs.map(b => b.version)))) {
      if (how === 'truncate' && version.created) continue
      const rest = job.bucket.objects.get(version.name)?.filter(v => v !== version) ?? []
      if (rest.length) job.bucket.objects.set(version.name, rest); else job.bucket.objects.delete(version.name)
    }
  }
  #blobXml(bucket: Bucket, v: Version, b: StoredBlob, content = ''): string {
    return `<Object Bucket="${escapeXml(bucket.name)}" Id="${b.id}" InCache="${bool(b.cached)}" Latest="${bool(v.latest)}" Length="${b.length}" Name="${escapeXml(v.name)}" Offset="${b.offset}" VersionId="${v.id}">${content}</Object>`
  }
  #jobXml(job: Job, chunks: JobChunk[]): string {
    return `<MasterObjectList Aggregating="FALSE" BucketName="${escapeXml(job.bucket.name)}" ChunkClientProcessingOrderGuarantee="${job.order}" JobId="${job.id}" Naked="FALSE" Name="Untitled" Priority="NORMAL" RequestType="${job.type}" Status="${job.status}" UserId="${this.user.id}" UserName="${this.user.name}"><Nodes><Node EndPoint="127.0.0.1" Id="${this.user.id}"/></Nodes>${chunks.map(c => `<Objects ChunkId="${c.id}" ChunkNumber="${c.number}">${c.blobs.map(b => this.#blobXml(job.bucket, b.version, b.blob)).join('')}</Objects>`).join('')}</MasterObjectList>`
  }
  #chunks(call: Call): Reply {
    this.#only(call, 'job', 'job_chunk', 'preferred_number_of_chunks')
    const job = this.#job(call.query.job)
    if (job.status === 'COMPLETED') throw new Failure(410, 'GONE', 'The job is completed')
    const open = (c: JobChunk) => c.blobs.some(b => !b.done)
    if (call.query.job_chunk !== undefined && !job.chunks.some(c => c.id === call.query.job_chunk)) throw new Failure(404, 'NOT_FOUND', 'No such chunk')
    for (const [i, chunk] of job.chunks.entries()) {
      if (chunk.allocated || !open(chunk)) continue
      if (job.type === 'PUT') { if (job.chunks.filter(c => c.allocated && open(c)).length < this.cacheChunks) chunk.allocated = true; continue }
      if (job.order === 'IN_ORDER' && job.chunks.slice(0, i).some(open)) break
      if (chunk.blobs.every(b => b.blob.cached) || chunk.polls++ >= this.tapePolls) { chunk.allocated = true; for (const b of chunk.blobs) b.blob.cached = true }
    }
    const ready = job.chunks.filter(c => c.allocated && open(c) && (call.query.job_chunk === undefined || c.id === call.query.job_chunk)).slice(0, Number(call.query.preferred_number_of_chunks ?? 3))
    return { ...(!ready.length && { headers: { 'retry-after': String(this.retryAfter) } }), body: this.#jobXml(job, ready) }
  }
}
