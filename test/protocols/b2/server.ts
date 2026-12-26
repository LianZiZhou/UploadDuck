import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Strict stand-in for B2, written from https://www.backblaze.com/apidocs. Requests that the reference does not allow are
 * answered with the documented errors. Each host role has a server of its own, so that calls to the wrong host fail.
 */

export const MASTER = { id: 'master0001', key: 'K001masterSecret' }
export const ALL_CAPABILITIES = ['listKeys', 'writeKeys', 'deleteKeys', 'listBuckets', 'listAllBucketNames', 'readBuckets', 'writeBuckets', 'deleteBuckets', 'readBucketEncryption', 'writeBucketEncryption', 'listFiles', 'readFiles', 'shareFiles', 'writeFiles', 'deleteFiles']
const ACCOUNT = 'acct0001'
const REGION = 'us-west-001'
const MIN_PART = 5_000_000
const MAX_SINGLE = 5_000_000_000

interface Key { key: string; capabilities: string[]; buckets?: string[]; prefix?: string }
interface Encryption { mode: string | null; algorithm: string | null }
interface Part { sha1: string; size: number; data?: Buffer; time: number }
export interface MockFile {
  action: 'upload' | 'start' | 'hide'
  id: string
  name: string
  size: number
  /** Missing for `virtual` files, whose size is all that matters. */
  data?: Buffer
  sha1: string | null
  type: string
  info: Record<string, string>
  encryption: Encryption
  time: number
  parts: Map<number, Part>
}
export interface MockBucket {
  id: string
  name: string
  type: string
  info: Record<string, string>
  cors: unknown[]
  lifecycle: Record<string, unknown>[]
  encryption: Encryption
  revision: number
  /** Newest first within a name. */
  files: MockFile[]
}
interface UploadTarget { bucket: MockBucket; file?: MockFile; token: string; busy: boolean; valid: boolean }
interface Fault { operation: string; status?: number; code?: string; message?: string; headers?: Record<string, string>; /** Closes the connection. */ reset?: 'before' | 'after'; times: number }
export interface LoggedCall { operation: string; version: string; body: Record<string, any>; headers: IncomingMessage['headers'] }

class ApiError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string = code) { super(message); this.status = status; this.code = code }
}
const bad = (message: string) => new ApiError(400, 'bad_request', message)

type Kind = 'string' | 'int' | 'object' | 'array' | 'strings'
/** Fields of the request bodies; `!` marks required ones. */
const FIELDS: Record<string, Record<string, `${Kind}${'' | '!'}`>> = {
  b2_list_buckets: { accountId: 'string!', bucketId: 'string', bucketName: 'string', bucketTypes: 'strings' },
  b2_create_bucket: { accountId: 'string!', bucketName: 'string!', bucketType: 'string!', bucketInfo: 'object', corsRules: 'array', lifecycleRules: 'array', defaultServerSideEncryption: 'object' },
  b2_update_bucket: { accountId: 'string!', bucketId: 'string!', bucketType: 'string', bucketInfo: 'object', corsRules: 'array', lifecycleRules: 'array', defaultServerSideEncryption: 'object', ifRevisionIs: 'int' },
  b2_delete_bucket: { accountId: 'string!', bucketId: 'string!' },
  b2_list_file_names: { bucketId: 'string!', startFileName: 'string', maxFileCount: 'int', prefix: 'string', delimiter: 'string' },
  b2_list_file_versions: { bucketId: 'string!', startFileName: 'string', startFileId: 'string', maxFileCount: 'int', prefix: 'string', delimiter: 'string' },
  b2_list_unfinished_large_files: { bucketId: 'string!', namePrefix: 'string', startFileId: 'string', maxFileCount: 'int' },
  b2_get_file_info: { fileId: 'string!' },
  b2_get_upload_url: { bucketId: 'string!' },
  b2_start_large_file: { bucketId: 'string!', fileName: 'string!', contentType: 'string!', fileInfo: 'object', serverSideEncryption: 'object' },
  b2_get_upload_part_url: { fileId: 'string!' },
  b2_list_parts: { fileId: 'string!', startPartNumber: 'int', maxPartCount: 'int' },
  b2_finish_large_file: { fileId: 'string!', partSha1Array: 'strings!' },
  b2_cancel_large_file: { fileId: 'string!' },
  b2_copy_file: { sourceFileId: 'string!', destinationBucketId: 'string', fileName: 'string!', range: 'string', metadataDirective: 'string', contentType: 'string', fileInfo: 'object', destinationServerSideEncryption: 'object' },
  b2_copy_part: { sourceFileId: 'string!', largeFileId: 'string!', partNumber: 'int!', range: 'string' },
  b2_hide_file: { bucketId: 'string!', fileName: 'string!' },
  b2_delete_file_version: { fileName: 'string!', fileId: 'string!' },
  b2_get_download_authorization: { bucketId: 'string!', fileNamePrefix: 'string!', validDurationInSeconds: 'int!' },
}
const CAPABILITY: Record<string, string> = {
  b2_list_buckets: 'listBuckets', b2_create_bucket: 'writeBuckets', b2_update_bucket: 'writeBuckets', b2_delete_bucket: 'deleteBuckets',
  b2_list_file_names: 'listFiles', b2_list_file_versions: 'listFiles', b2_list_unfinished_large_files: 'listFiles', b2_get_file_info: 'readFiles',
  b2_get_upload_url: 'writeFiles', b2_start_large_file: 'writeFiles', b2_get_upload_part_url: 'writeFiles', b2_list_parts: 'writeFiles', b2_finish_large_file: 'writeFiles',
  b2_cancel_large_file: 'writeFiles', b2_copy_file: 'writeFiles', b2_copy_part: 'writeFiles', b2_hide_file: 'writeFiles', b2_delete_file_version: 'deleteFiles',
  b2_get_download_authorization: 'shareFiles',
}
const TYPES: Record<string, string> = { txt: 'text/plain', jpg: 'image/jpeg', html: 'text/html', json: 'application/json', pdf: 'application/pdf' }

const sha1 = (data: Buffer) => createHash('sha1').update(data).digest('hex')
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
/** Decodes strictly: characters that B2 wants to see escaped are errors. */
export function decodeB2(value: string): string {
  if (!/^(?:[A-Za-z0-9._\-/~!$'()*;=:@+]|%[0-9A-Fa-f]{2})*$/.test(value)) throw bad(`Bad character in percent-encoded string: ${value}`)
  try { return decodeURIComponent(value.replaceAll('+', ' ')) } catch { throw bad('Percent-encoded string is not UTF-8') }
}
function checkFileName(name: string): void {
  if (!name || Buffer.byteLength(name) > 1024) throw bad('File names must contain between 1 and 1024 bytes')
  if (/[\0-\x1f\x7f]/.test(name)) throw bad('File names must not contain control characters')
}

export class B2Server {
  readonly keys = new Map<string, Key>([[MASTER.id, { key: MASTER.key, capabilities: ALL_CAPABILITIES }]])
  readonly buckets: MockBucket[] = []
  readonly calls: LoggedCall[] = []
  readonly faults: Fault[] = []
  /** Sees every call before it is carried out. */
  onCall: ((operation: string) => void | Promise<void>) | undefined
  readonly #tokens = new Map<string, { key: Key; expired: boolean }>()
  readonly #downloads = new Map<string, { bucket: string; prefix: string; expires: number }>()
  readonly #targets = new Map<string, UploadTarget>()
  readonly #servers: https.Server[] = []
  #ports: Record<'auth' | 'api' | 'download' | 'upload', number> = { auth: 0, api: 0, download: 0, upload: 0 }
  #serial = 0
  #clock = Date.UTC(2024, 0, 1)
  /** Most uploads that were in progress at the same time. */
  peak = 0
  /** Milliseconds to keep an upload URL busy after receiving the content. */
  latency = 0
  /** Answers every download with the whole file. */
  ignoreRanges = false
  /** Sends half of a download and then falls silent. */
  stallDownloads = false
  /** Requests whose transfer has not ended. */
  readonly open = new Set<IncomingMessage>()
  #uploading = 0

  get port(): number { return this.#ports.auth }
  get downloadUrl(): string { return this.#url('download') }
  #url(role: 'auth' | 'api' | 'download' | 'upload'): string { return `https://127.0.0.1:${this.#ports[role]}` }

  async start(): Promise<this> {
    const tls = { cert: readFileSync(new URL('./fixtures/cert.pem', import.meta.url)), key: readFileSync(new URL('./fixtures/key.pem', import.meta.url)) }
    const handlers = { auth: this.#authorize, api: this.#api, download: this.#download, upload: this.#upload }
    for (const role of ['auth', 'api', 'download', 'upload'] as const) {
      const server = https.createServer(tls, (request, response) => {
        this.open.add(request)
        for (const end of [response, request.socket]) end.once('close', () => { this.open.delete(request) })
        handlers[role].call(this, request, response).catch((e: unknown) => {
          if (response.destroyed || response.headersSent) return
          const error = e instanceof ApiError ? e : new ApiError(500, 'internal_error', String(e))
          this.#reply(response, error.status, { status: error.status, code: error.code, message: error.message })
        })
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      this.#ports[role] = (server.address() as AddressInfo).port
      this.#servers.push(server)
    }
    return this
  }

  async stop(): Promise<void> {
    await Promise.all(this.#servers.map(s => new Promise(resolve => { s.close(resolve); s.closeAllConnections() })))
  }

  // ---- set up and inspection
  bucket(name: string, type = 'allPrivate'): MockBucket {
    const bucket: MockBucket = { id: `b${String(++this.#serial).padStart(23, '0')}`, name, type, info: {}, cors: [], lifecycle: [], encryption: { mode: 'SSE-B2', algorithm: 'AES256' }, revision: 1, files: [] }
    this.buckets.push(bucket)
    return bucket
  }
  put(bucket: MockBucket, name: string, data: string | Buffer = '', extra: Partial<MockFile> = {}): MockFile {
    const content = Buffer.from(data as string)
    return this.#add(bucket, { action: 'upload', name, size: content.length, data: content, sha1: sha1(content), type: 'text/plain', info: {}, encryption: bucket.encryption, ...extra })
  }
  key(id: string, key: Omit<Key, 'key'>): { username: string; password: string } {
    this.keys.set(id, { key: `secret-${id}`, ...key })
    return { username: id, password: `secret-${id}` }
  }
  versions(bucket: MockBucket, name?: string): MockFile[] { return bucket.files.filter(f => name === undefined || f.name === name) }
  text(bucket: MockBucket, name: string): string | undefined { return this.#current(bucket, name)?.data?.toString() }
  count(operation: string): number { return this.calls.filter(c => c.operation === operation).length }
  last(operation: string): LoggedCall { return this.calls.findLast(c => c.operation === operation)! }
  expireTokens(): void { for (const t of this.#tokens.values()) t.expired = true }
  expireUploadUrls(): void { for (const t of this.#targets.values()) t.valid = false }
  fail(operation: string, fault: Omit<Fault, 'operation' | 'times'>, times = 1): void { this.faults.push({ operation, times, ...fault }) }
  downloadTokens(): { prefix: string; expires: number }[] { return [...this.#downloads.values()] }

  #add(bucket: MockBucket, file: Omit<MockFile, 'id' | 'time' | 'parts'>): MockFile {
    const added: MockFile = { id: `4_z${bucket.id}_f${String(++this.#serial).padStart(16, '0')}_d20240101_m000000_c001_v0001001_t0001`, time: this.#clock += 1000, parts: new Map(), ...file }
    const at = bucket.files.findIndex(f => compare(f.name, added.name) >= 0)
    bucket.files.splice(at < 0 ? bucket.files.length : at, 0, added)
    return added
  }
  #current(bucket: MockBucket, name: string): MockFile | undefined {
    const newest = bucket.files.find(f => f.name === name && f.action !== 'start')
    return newest?.action === 'upload' ? newest : undefined
  }
  #find(id: string): { bucket: MockBucket; file: MockFile } | undefined {
    for (const bucket of this.buckets) { const file = bucket.files.find(f => f.id === id); if (file) return { bucket, file } }
    return undefined
  }
  #bucketById(id: string): MockBucket {
    const bucket = this.buckets.find(b => b.id === id)
    if (!bucket) throw new ApiError(400, 'bad_bucket_id', `Bucket ${id} does not exist`)
    return bucket
  }
  #unfinished(id: string): { bucket: MockBucket; file: MockFile } {
    const found = this.#find(id)
    if (found?.file.action !== 'start') throw bad(`No active upload for: ${id}`)
    return found
  }

  // ---- transport
  #reply(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const data = Buffer.from(JSON.stringify(body))
    response.writeHead(status, { 'content-type': 'application/json;charset=utf-8', 'content-length': data.length, ...headers })
    response.end(data)
  }
  /** Returns true when the request was dealt with. */
  #fault(operation: string, request: IncomingMessage, response: ServerResponse, phase: 'before' | 'after'): boolean {
    const fault = this.faults.find(f => f.operation === operation && f.times > 0 && (f.reset ?? 'before') === phase)
    if (!fault) return false
    fault.times--
    if (fault.reset) request.socket.destroy()
    else this.#reply(response, fault.status!, { status: fault.status, code: fault.code, message: fault.message ?? '' }, fault.headers)
    return true
  }
  async #body(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks)
  }

  // ---- b2_authorize_account
  async #authorize(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const version = /^\/b2api\/(v[34])\/b2_authorize_account$/.exec(request.url!)?.[1]
    if (!version || request.method !== 'GET') throw new ApiError(404, 'not_found', `Unknown call ${request.method} ${request.url}`)
    this.calls.push({ operation: 'b2_authorize_account', version, body: {}, headers: request.headers })
    if (this.#fault('b2_authorize_account', request, response, 'before')) return
    const [id, secret] = Buffer.from(/^Basic (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '', 'base64').toString().split(':')
    const key = this.keys.get(id!)
    if (!key || key.key !== secret) throw new ApiError(401, 'unauthorized', '')
    if (version === 'v3' && (key.buckets?.length ?? 0) > 1) throw new ApiError(401, 'unsupported', 'Multi-bucket keys need v4')
    const token = `4_${id}_${randomBytes(12).toString('base64')}_acct`
    this.#tokens.set(token, { key, expired: false })
    const buckets = key.buckets?.map(b => ({ id: b, name: this.buckets.find(x => x.id === b)?.name ?? null })) ?? null
    const restriction = version === 'v4' ? { allowed: { buckets, capabilities: key.capabilities, namePrefix: key.prefix ?? null } }
      : { bucketId: buckets?.[0]?.id ?? null, bucketName: buckets?.[0]?.name ?? null, capabilities: key.capabilities, namePrefix: key.prefix ?? null, infoType: 'storageApi' }
    this.#reply(response, 200, {
      accountId: ACCOUNT, authorizationToken: token, applicationKeyExpirationTimestamp: null,
      apiInfo: { storageApi: { absoluteMinimumPartSize: MIN_PART, recommendedPartSize: 100_000_000, apiUrl: this.#url('api'), downloadUrl: this.#url('download'), s3ApiUrl: `https://s3.${REGION}.backblazeb2.com`, ...restriction } },
    })
  }

  #session(token: string | undefined): Key {
    if (!token) throw new ApiError(401, 'missing_auth_token', 'Authorization is missing')
    const session = this.#tokens.get(token)
    if (!session) throw new ApiError(401, 'bad_auth_token', 'Invalid authorization token')
    if (session.expired) throw new ApiError(401, 'expired_auth_token', 'Authorization token has expired')
    return session.key
  }
  #allow(key: Key, capability: string, bucket?: MockBucket, name?: string): void {
    if (!key.capabilities.includes(capability) || (bucket && key.buckets && !key.buckets.includes(bucket.id)) || (name !== undefined && !name.startsWith(key.prefix ?? ''))) throw new ApiError(401, 'unauthorized', 'unauthorized')
  }

  // ---- JSON calls
  async #api(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const [, version, operation] = /^\/b2api\/(v[34])\/(b2_\w+)$/.exec(request.url!) ?? []
    const fields = FIELDS[operation ?? '']
    if (!version || !operation || !fields) throw new ApiError(404, 'not_found', `Unknown call ${request.url}`)
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'only POST is supported here')
    const text = (await this.#body(request)).toString('utf8')
    let body: Record<string, any>
    try { body = JSON.parse(text) } catch { throw bad('Invalid JSON') }
    this.calls.push({ operation, version, body, headers: request.headers })
    await this.onCall?.(operation)
    if (this.#fault(operation, request, response, 'before')) return
    const key = this.#session(request.headers.authorization)
    this.#validate(fields, body)
    if (body.accountId !== undefined && body.accountId !== ACCOUNT) throw bad('Invalid accountId')
    if (!key.capabilities.includes(CAPABILITY[operation]!)) throw new ApiError(401, 'unauthorized', 'unauthorized')
    const result = this.#run(operation, body, key)
    if (this.#fault(operation, request, response, 'after')) return
    this.#reply(response, 200, result)
  }

  #validate(fields: Record<string, string>, body: Record<string, any>): void {
    for (const name of Object.keys(body)) if (!(name in fields)) throw bad(`unknown field: ${name}`)
    for (const [name, rule] of Object.entries(fields)) {
      const value = body[name] as unknown
      if (value === undefined || value === null) { if (rule.endsWith('!')) throw bad(`required field ${name} is missing`); continue }
      const kind = rule.replace('!', '')
      const valid = kind === 'int' ? Number.isSafeInteger(value) : kind === 'array' ? Array.isArray(value) : kind === 'strings' ? Array.isArray(value) && value.every(v => typeof v === 'string') : kind === 'object' ? typeof value === 'object' && !Array.isArray(value) : typeof value === kind
      if (!valid) throw bad(`field ${name} has the wrong type`)
    }
  }

  #run(operation: string, b: Record<string, any>, key: Key): unknown {
    switch (operation) {
      case 'b2_list_buckets': {
        if (key.buckets && !b.bucketId && !b.bucketName) throw new ApiError(401, 'unauthorized', 'unauthorized')
        const found = this.buckets.filter(x => (!b.bucketId || x.id === b.bucketId) && (!b.bucketName || x.name.toLowerCase() === b.bucketName.toLowerCase()))
        for (const x of found) this.#allow(key, 'listBuckets', x)
        return { buckets: found.sort((x, y) => compare(x.name, y.name)).map(x => this.#bucketJson(x, key)) }
      }
      case 'b2_create_bucket': {
        const name = b.bucketName as string
        if (!/^[A-Za-z0-9.-]{6,63}$/.test(name) || /^b2-|^\.|\.$|\.\.|^\d+\.\d+\.\d+\.\d+$/i.test(name)) throw new ApiError(400, 'invalid_bucket_name', `Invalid bucket name: ${name}`)
        if (!['allPublic', 'allPrivate'].includes(b.bucketType)) throw bad('Invalid bucketType')
        if (this.buckets.some(x => x.name.toLowerCase() === name.toLowerCase())) throw new ApiError(400, 'duplicate_bucket_name', 'Bucket name is already in use.')
        return this.#bucketJson(this.bucket(name, b.bucketType), key)
      }
      case 'b2_update_bucket': return this.#updateBucket(b, key)
      case 'b2_delete_bucket': {
        const bucket = this.#bucketById(b.bucketId)
        this.#allow(key, 'deleteBuckets', bucket)
        if (bucket.files.length) throw new ApiError(400, 'cannot_delete_non_empty_bucket', 'Cannot delete non-empty bucket')
        this.buckets.splice(this.buckets.indexOf(bucket), 1)
        return this.#bucketJson(bucket, key)
      }
      case 'b2_list_file_names': case 'b2_list_file_versions': return this.#listFiles(operation === 'b2_list_file_versions', b, key)
      case 'b2_list_unfinished_large_files': {
        const bucket = this.#bucketById(b.bucketId)
        this.#allow(key, 'listFiles', bucket, b.namePrefix ?? '')
        const max = b.maxFileCount || 100
        if (max < 0 || max > 100) throw bad(`maxFileCount out of range: ${max}`)
        const all = bucket.files.filter(f => f.action === 'start' && f.name.startsWith(b.namePrefix ?? '')).sort((x, y) => x.time - y.time)
        const from = b.startFileId ? all.findIndex(f => f.id >= b.startFileId) : 0
        return { files: all.slice(from, from + max).map(f => this.#fileJson(bucket, f)), nextFileId: all[from + max]?.id ?? null }
      }
      case 'b2_get_file_info': {
        const found = this.#find(b.fileId)
        if (!found) throw new ApiError(404, 'not_found', 'File is not in B2 Cloud Storage')
        if (found.file.action === 'start') throw bad('File is not finished')
        this.#allow(key, 'readFiles', found.bucket, found.file.name)
        return this.#fileJson(found.bucket, found.file)
      }
      case 'b2_get_upload_url': {
        const bucket = this.#bucketById(b.bucketId)
        this.#allow(key, 'writeFiles', bucket)
        return { bucketId: bucket.id, ...this.#target({ bucket }, `b2_upload_file/${bucket.id}`) }
      }
      case 'b2_get_upload_part_url': {
        const { bucket, file } = this.#unfinished(b.fileId)
        this.#allow(key, 'writeFiles', bucket, file.name)
        return { fileId: file.id, ...this.#target({ bucket, file }, `b2_upload_part/${file.id}`) }
      }
      case 'b2_start_large_file': {
        const bucket = this.#bucketById(b.bucketId)
        this.#allow(key, 'writeFiles', bucket, b.fileName)
        const info = this.#checkInfo(b.fileName, b.fileInfo ?? {})
        return this.#fileJson(bucket, this.#add(bucket, { action: 'start', name: b.fileName, size: 0, sha1: 'none', type: this.#type(b.contentType, b.fileName), info, encryption: this.#encryption(b.serverSideEncryption, bucket) }))
      }
      case 'b2_list_parts': {
        const { file } = this.#unfinished(b.fileId)
        const max = b.maxPartCount ?? 100
        if (max < 1 || max > 1000) throw bad(`maxPartCount out of range: ${max}`)
        const parts = [...file.parts].sort(([x], [y]) => x - y).filter(([n]) => n >= (b.startPartNumber ?? 1))
        return { parts: parts.slice(0, max).map(([n, p]) => this.#partJson(file, n, p)), nextPartNumber: parts[max]?.[0] ?? null }
      }
      case 'b2_finish_large_file': return this.#finish(b.fileId, b.partSha1Array, key)
      case 'b2_cancel_large_file': {
        const { bucket, file } = this.#unfinished(b.fileId)
        this.#allow(key, 'writeFiles', bucket, file.name)
        bucket.files.splice(bucket.files.indexOf(file), 1)
        return { fileId: file.id, accountId: ACCOUNT, bucketId: bucket.id, fileName: file.name }
      }
      case 'b2_copy_file': return this.#copyFile(b, key)
      case 'b2_copy_part': {
        const { bucket, file } = this.#unfinished(b.largeFileId)
        this.#allow(key, 'writeFiles', bucket, file.name)
        if (b.partNumber < 1 || b.partNumber > 10_000) throw bad('partNumber out of range')
        const { size, data } = this.#source(b.sourceFileId, b.range, key)
        if (size > MAX_SINGLE) throw new ApiError(400, 'source_too_large', 'The source file being copied is too large.')
        const part: Part = { size, sha1: data ? sha1(data) : sha1(Buffer.from(`virtual ${b.partNumber}`)), time: this.#clock += 1000, ...(data && { data }) }
        file.parts.set(b.partNumber, part)
        return this.#partJson(file, b.partNumber, part)
      }
      case 'b2_hide_file': {
        const bucket = this.#bucketById(b.bucketId)
        this.#allow(key, 'writeFiles', bucket, b.fileName)
        const newest = bucket.files.find(f => f.name === b.fileName && f.action !== 'start')
        if (!newest) throw new ApiError(404, 'not_found', `File not present: ${b.fileName}`)
        if (newest.action === 'hide') throw new ApiError(400, 'already_hidden', `File already hidden: ${b.fileName}`)
        return this.#fileJson(bucket, this.#add(bucket, { action: 'hide', name: b.fileName, size: 0, sha1: null, type: 'application/x-bz-hide-marker', info: {}, encryption: { mode: null, algorithm: null } }))
      }
      case 'b2_delete_file_version': {
        const found = this.#find(b.fileId)
        if (!found || found.file.name !== b.fileName) throw new ApiError(400, 'file_not_present', `File not present: ${b.fileName} ${b.fileId}`)
        this.#allow(key, 'deleteFiles', found.bucket, found.file.name)
        found.bucket.files.splice(found.bucket.files.indexOf(found.file), 1)
        return { fileId: b.fileId, fileName: b.fileName }
      }
      case 'b2_get_download_authorization': {
        const bucket = this.#bucketById(b.bucketId)
        this.#allow(key, 'shareFiles', bucket, b.fileNamePrefix)
        if (b.validDurationInSeconds < 1 || b.validDurationInSeconds > 604_800) throw bad('validDurationInSeconds out of range')
        const token = `3_${randomBytes(15).toString('base64')}_dnld`
        this.#downloads.set(token, { bucket: bucket.name, prefix: b.fileNamePrefix, expires: Date.now() + b.validDurationInSeconds * 1000 })
        return { bucketId: bucket.id, fileNamePrefix: b.fileNamePrefix, authorizationToken: token }
      }
      default: throw new ApiError(404, 'not_found', operation)
    }
  }

  #updateBucket(b: Record<string, any>, key: Key): unknown {
    const bucket = this.#bucketById(b.bucketId)
    this.#allow(key, 'writeBuckets', bucket)
    if (b.ifRevisionIs !== undefined && b.ifRevisionIs !== bucket.revision) throw new ApiError(409, 'conflict', 'The ifRevisionIs test failed.')
    if (b.bucketType !== undefined && !['allPublic', 'allPrivate'].includes(b.bucketType)) throw bad('Invalid bucketType')
    for (const rule of (b.lifecycleRules ?? []) as Record<string, unknown>[]) {
      const { fileNamePrefix, ...days } = rule
      if (typeof fileNamePrefix !== 'string') throw bad('fileNamePrefix is required')
      const names = ['daysFromHidingToDeleting', 'daysFromUploadingToHiding', 'daysFromStartingToCancelingUnfinishedLargeFiles']
      if (Object.keys(days).some(k => !names.includes(k))) throw bad('unknown field in lifecycle rule')
      const values = Object.values(days).filter(v => v !== null)
      if (!values.length || values.some(v => !Number.isInteger(v) || (v as number) < 1)) throw bad('Lifecycle rule without effect or with an invalid number of days')
    }
    if (b.defaultServerSideEncryption !== undefined) {
      this.#allow(key, 'writeBucketEncryption', bucket)
      // Since 2026 an unencrypted default is reset to SSE-B2.
      if (b.defaultServerSideEncryption.mode !== null) this.#encryption(b.defaultServerSideEncryption, bucket)
      bucket.encryption = { mode: 'SSE-B2', algorithm: 'AES256' }
    }
    if (b.bucketType !== undefined) bucket.type = b.bucketType
    if (b.bucketInfo !== undefined) bucket.info = b.bucketInfo
    if (b.corsRules !== undefined) bucket.cors = b.corsRules
    if (b.lifecycleRules !== undefined) bucket.lifecycle = b.lifecycleRules
    bucket.revision++
    return this.#bucketJson(bucket, key)
  }

  #listFiles(versions: boolean, b: Record<string, any>, key: Key): unknown {
    const bucket = this.#bucketById(b.bucketId)
    const prefix: string = b.prefix ?? ''
    this.#allow(key, 'listFiles', bucket, prefix)
    const max = b.maxFileCount || 100
    if (max < 0 || max > 10_000) throw new ApiError(400, 'out_of_range', `maxFileCount out of range: ${max}`)
    if (b.startFileId && !b.startFileName) throw bad('startFileName must also be provided')
    const rows: { name: string; id: string | null; json: unknown }[] = []
    let last: string | undefined
    for (const file of bucket.files) {
      if (!file.name.startsWith(prefix)) continue
      if (!versions && this.#current(bucket, file.name) !== file) continue
      const slash = b.delimiter ? file.name.indexOf(b.delimiter, prefix.length) : -1
      if (slash < 0) { rows.push({ name: file.name, id: file.id, json: this.#fileJson(bucket, file) }); continue }
      const folder = file.name.slice(0, slash + b.delimiter.length)
      if (folder !== last) rows.push({ name: folder, id: null, json: { accountId: ACCOUNT, bucketId: bucket.id, action: 'folder', contentLength: 0, contentSha1: null, contentType: null, fileId: null, fileInfo: {}, fileName: folder, uploadTimestamp: 0 } })
      last = folder
    }
    let from = b.startFileName ? rows.findIndex(r => compare(r.name, b.startFileName) >= 0) : 0
    if (from < 0) from = rows.length
    if (b.startFileId) { const exact = rows.findIndex(r => r.name === b.startFileName && r.id === b.startFileId); if (exact >= 0) from = exact }
    const next = rows[from + max]
    return { files: rows.slice(from, from + max).map(r => r.json), nextFileName: next?.name ?? null, ...(versions && { nextFileId: next?.id ?? null }) }
  }

  #finish(id: string, hashes: string[], key: Key): unknown {
    const { bucket, file } = this.#unfinished(id)
    this.#allow(key, 'writeFiles', bucket, file.name)
    if (file.parts.size < 2) throw bad('large files must have at least 2 parts')
    if (hashes.length !== file.parts.size) throw bad(`number of hashes (${hashes.length}) does not match number of parts (${file.parts.size})`)
    const parts = hashes.map((hash, i) => {
      const part = file.parts.get(i + 1)
      if (!part) throw bad(`part number ${i + 1} has not been uploaded`)
      if (part.sha1 !== hash) throw bad(`hash of part ${i + 1} does not match`)
      if (i < hashes.length - 1 && part.size < MIN_PART) throw bad(`part number ${i + 1} is smaller than ${MIN_PART} bytes`)
      return part
    })
    // The date is that of the start; the file takes its place among the versions of the same name.
    bucket.files.splice(bucket.files.indexOf(file), 1)
    file.action = 'upload'
    file.size = parts.reduce((sum, p) => sum + p.size, 0)
    if (parts.every(p => p.data)) file.data = Buffer.concat(parts.map(p => p.data!))
    const at = bucket.files.findIndex(f => compare(f.name, file.name) > 0 || (f.name === file.name && f.time < file.time))
    bucket.files.splice(at < 0 ? bucket.files.length : at, 0, file)
    return this.#fileJson(bucket, file)
  }

  #copyFile(b: Record<string, any>, key: Key): unknown {
    const { file, size, data, bucket } = this.#source(b.sourceFileId, b.range, key)
    const target = b.destinationBucketId ? this.#bucketById(b.destinationBucketId) : bucket
    this.#allow(key, 'writeFiles', target, b.fileName)
    if (size > MAX_SINGLE) throw new ApiError(400, 'source_too_large', 'The source file being copied is too large.')
    const replace = b.metadataDirective === 'REPLACE'
    if (!replace && (b.contentType || b.fileInfo)) throw bad('contentType and fileInfo need metadataDirective REPLACE')
    if (replace && !b.contentType) throw bad('metadataDirective REPLACE needs a contentType')
    const info = this.#checkInfo(b.fileName, replace ? b.fileInfo ?? {} : file.info)
    const copy = this.#add(target, {
      action: 'upload', name: b.fileName, size, sha1: data ? sha1(data) : 'none', type: replace ? this.#type(b.contentType, b.fileName) : file.type, info,
      encryption: this.#encryption(b.destinationServerSideEncryption, target), ...(data && { data }),
    })
    return this.#fileJson(target, copy)
  }

  #source(id: string, range: string | undefined, key: Key): { bucket: MockBucket; file: MockFile; size: number; data?: Buffer } {
    const found = this.#find(id)
    if (found?.file.action !== 'upload') throw new ApiError(404, 'not_found', `File not present: ${id}`)
    const { file, bucket } = found
    this.#allow(key, 'readFiles', bucket, file.name)
    if (!range) return { file, bucket, size: file.size, ...(file.data && { data: file.data }) }
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? []
    if (!first || Number(last) >= file.size || Number(first) > Number(last)) throw new ApiError(416, 'range_not_satisfiable', 'The Range header in the request is valid but cannot be satisfied for the file.')
    return { file, bucket, size: Number(last) - Number(first) + 1, ...(file.data && { data: file.data.subarray(Number(first), Number(last) + 1) }) }
  }

  #type(type: string, name: string): string { return type === 'b2/x-auto' ? TYPES[/\.([^./]+)$/.exec(name)?.[1] ?? ''] ?? 'application/octet-stream' : type }
  #encryption(value: Encryption | undefined, bucket: MockBucket): Encryption {
    if (!value) return bucket.encryption
    if (value.mode !== 'SSE-B2' || value.algorithm !== 'AES256') throw bad('Unsupported server-side encryption')
    return { mode: 'SSE-B2', algorithm: 'AES256' }
  }
  #checkInfo(name: string, info: Record<string, unknown>): Record<string, string> {
    checkFileName(name)
    let size = Buffer.byteLength(name)
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(info)) {
      if (typeof v !== 'string') throw bad(`file info ${k} must be a string`)
      if (!/^[a-z0-9\-_.`~!#$%^&*'|+]+$/i.test(k)) throw bad(`bad file info name ${k}`)
      size += Buffer.byteLength(k) + Buffer.byteLength(v)
      out[k.toLowerCase()] = v
    }
    // The limit for encrypted files, which is what all of them are.
    if (size > 2048) throw bad('File name and file info are too long')
    return out
  }

  #bucketJson(b: MockBucket, key: Key): unknown {
    const readable = key.capabilities.includes('readBucketEncryption')
    return {
      accountId: ACCOUNT, bucketId: b.id, bucketName: b.name, bucketType: b.type, bucketInfo: b.info, corsRules: b.cors, lifecycleRules: b.lifecycle, revision: b.revision, options: ['s3'],
      defaultServerSideEncryption: { isClientAuthorizedToRead: readable, value: readable ? b.encryption : null },
    }
  }
  #fileJson(bucket: MockBucket, f: MockFile): unknown {
    return {
      accountId: ACCOUNT, action: f.action, bucketId: bucket.id, contentLength: f.size, contentSha1: f.sha1, contentMd5: null, contentType: f.type, fileId: f.id, fileInfo: f.info, fileName: f.name,
      ...(f.action !== 'hide' && { serverSideEncryption: f.encryption }), uploadTimestamp: f.time,
    }
  }
  #partJson(file: MockFile, partNumber: number, p: Part): unknown { return { fileId: file.id, partNumber, contentLength: p.size, contentSha1: p.sha1, contentMd5: null, uploadTimestamp: p.time } }

  // ---- uploads
  #target(target: { bucket: MockBucket; file?: MockFile }, path: string): { uploadUrl: string; authorizationToken: string } {
    const url = `/b2api/v3/${path}/c001_v0001001_t${String(++this.#serial).padStart(4, '0')}`
    const token = `4_${randomBytes(12).toString('base64')}_upld`
    this.#targets.set(url, { ...target, token, busy: false, valid: true })
    return { uploadUrl: this.#url('upload') + url, authorizationToken: token }
  }

  async #upload(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { headers } = request
    const target = this.#targets.get(request.url!)
    if (!target) throw new ApiError(404, 'not_found', 'Unknown upload URL')
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Only POST is supported')
    const operation = target.file ? 'b2_upload_part' : 'b2_upload_file'
    this.calls.push({ operation, version: 'v3', body: { url: request.url }, headers })
    // Refusals close the connection without waiting for the content.
    response.shouldKeepAlive = false
    if (this.#fault(operation, request, response, 'before')) return
    if (!headers.authorization) throw new ApiError(401, 'missing_auth_token', '')
    if (headers.authorization !== target.token) throw new ApiError(401, 'bad_auth_token', 'Invalid authorization token')
    if (!target.valid) throw new ApiError(401, 'expired_auth_token', 'Authorization token has expired')
    if (target.busy) throw new ApiError(400, 'auth_token_limit', 'The auth token is already being used')
    if (headers['transfer-encoding'] || headers['content-length'] === undefined) throw new ApiError(411, 'length_required', 'The Content-Length header is missing')
    for (const name of ['content-disposition', 'content-encoding', 'content-language', 'content-location', 'content-range', 'expires']) if (headers[name] !== undefined) throw bad(`${name} is not allowed`)
    const expected = headers['x-bz-content-sha1'] as string | undefined
    if (!expected || !/^([0-9a-f]{40}|hex_digits_at_end|do_not_verify)$/.test(expected)) throw bad('Invalid X-Bz-Content-Sha1')
    target.busy = true
    this.peak = Math.max(this.peak, ++this.#uploading)
    try {
      let data = await this.#body(request)
      if (this.latency) await delay(this.latency)
      if (data.length !== Number(headers['content-length'])) throw new ApiError(408, 'request_timeout', 'The service timed out reading the uploaded file')
      let hash = expected
      if (expected === 'hex_digits_at_end') { hash = data.subarray(-40).toString('latin1'); data = data.subarray(0, -40) }
      if (expected !== 'do_not_verify' && sha1(data) !== hash) throw bad('Sha1 did not match data received')
      const result = target.file ? this.#storePart(target.file, headers, data) : this.#storeFile(target.bucket, headers, data)
      if (this.#fault(operation, request, response, 'after')) return
      response.shouldKeepAlive = true
      this.#reply(response, 200, result)
    } finally { target.busy = false; this.#uploading-- }
  }

  #storeFile(bucket: MockBucket, headers: IncomingMessage['headers'], data: Buffer): unknown {
    const name = decodeB2((headers['x-bz-file-name'] as string | undefined) ?? '')
    if (!headers['content-type']) throw bad('Content-Type is missing')
    if (data.length > MAX_SINGLE) throw bad('File is too large')
    const info = Object.fromEntries(Object.entries(headers).filter(([k]) => k.startsWith('x-bz-info-')).map(([k, v]) => [k.slice(10), decodeB2(String(v))]))
    const sse = headers['x-bz-server-side-encryption'] as string | undefined
    return this.#fileJson(bucket, this.#add(bucket, {
      action: 'upload', name, size: data.length, data, sha1: sha1(data), type: this.#type(headers['content-type'], name), info: this.#checkInfo(name, info),
      encryption: this.#encryption(sse === undefined ? undefined : { mode: 'SSE-B2', algorithm: sse }, bucket),
    }))
  }
  #storePart(file: MockFile, headers: IncomingMessage['headers'], data: Buffer): unknown {
    const number = Number(headers['x-bz-part-number'])
    if (!Number.isInteger(number) || number < 1 || number > 10_000) throw bad('Invalid X-Bz-Part-Number')
    if (file.action !== 'start') throw bad(`No active upload for: ${file.id}`)
    if (!data.length || data.length > MAX_SINGLE) throw bad('Invalid part size')
    const part: Part = { size: data.length, data, sha1: sha1(data), time: this.#clock += 1000 }
    file.parts.set(number, part)
    return this.#partJson(file, number, part)
  }

  // ---- downloads
  async #download(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'method not allowed')
    const [path, query = ''] = request.url!.split('?') as [string, string?]
    const params = new URLSearchParams(query)
    let found: { bucket: MockBucket; file: MockFile } | undefined
    const byId = /^\/b2api\/v[34]\/b2_download_file_by_id$/.test(path)
    const operation = byId ? 'b2_download_file_by_id' : 'b2_download_file_by_name'
    this.calls.push({ operation, version: 'v3', body: Object.fromEntries(params), headers: request.headers })
    if (this.#fault(operation, request, response, 'before')) return
    if (byId) {
      found = this.#find(params.get('fileId') ?? '')
      if (found && found.file.action !== 'upload') found = undefined
    } else {
      const [, bucketName, name] = /^\/file\/([^/]+)\/(.+)$/.exec(path) ?? []
      if (!bucketName || !name) throw new ApiError(404, 'not_found', 'Unknown path')
      const bucket = this.buckets.find(b => b.name === decodeB2(bucketName))
      const file = bucket && this.#current(bucket, decodeB2(name))
      this.#checkDownload(request.headers.authorization ?? params.get('Authorization') ?? undefined, bucket, decodeB2(name))
      found = bucket && file && { bucket, file }
    }
    if (byId) this.#checkDownload(request.headers.authorization, found?.bucket, found?.file.name ?? '')
    if (!found) throw new ApiError(404, 'not_found', 'File with such name does not exist.')
    const { file } = found
    const data = file.data ?? Buffer.alloc(0)
    const [, from = '0', to = ''] = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '') ?? []
    const end = to === '' ? data.length : Math.min(Number(to) + 1, data.length)
    // Ranges that are invalid or cover the whole file are answered with the whole file.
    const partial = !this.ignoreRanges && request.headers.range !== undefined && Number(from) < data.length && Number(from) < end && end - Number(from) < data.length
    const content = partial ? data.subarray(Number(from), end) : data
    response.writeHead(partial ? 206 : 200, {
      'content-type': file.type, 'content-length': content.length, 'x-bz-file-id': file.id, 'x-bz-content-sha1': file.sha1 ?? 'none', 'x-bz-upload-timestamp': file.time,
      ...(partial && { 'content-range': `bytes ${from}-${end - 1}/${data.length}` }),
    })
    if (this.stallDownloads) { response.write(content.subarray(0, content.length / 2)); return }
    if (this.faults.some(f => f.operation === 'download body' && f.times-- > 0)) { response.write(content.subarray(0, content.length / 2), () => request.socket.destroy()); return }
    response.end(content)
  }

  #checkDownload(token: string | undefined, bucket: MockBucket | undefined, name: string): void {
    if (token === undefined && bucket?.type === 'allPublic') return
    const share = this.#downloads.get(token ?? '')
    if (share) {
      if (share.bucket !== bucket?.name || !name.startsWith(share.prefix) || share.expires < Date.now()) throw new ApiError(401, 'unauthorized', 'unauthorized')
      return
    }
    this.#allow(this.#session(token), 'readFiles', bucket, name)
  }
}
