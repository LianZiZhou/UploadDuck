import { createHash, createPublicKey, createVerify, randomBytes } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { createHasher } from '../../../src/core/util/checksum.ts'
import { Violation, checkBody, parseCall, select } from './spec.ts'
import type { Call } from './spec.ts'

/**
 * Cloud Storage in memory, written from the JSON API and XML API references. It is strict: requests that the references do
 * not allow are answered with an error and additionally collected in `violations`.
 */
const UPLOAD_UNIT = 256 * 1024
const MIN_PART = 5 * 1024 * 1024
const PROJECT_NUMBER = '867489160491'

export interface Version { meta: any; acl: any[]; data: Buffer; live: boolean }
interface Bucket { meta: any; acl: any[]; policy: any; requesterPays: boolean; objects: Map<string, Version[]> }
interface Session { bucket: string; meta: any; query: Record<string, string>; data: Buffer; done?: any }
interface XmlUpload { bucket: string; key: string; initiated: string; headers: Record<string, string>; parts: Map<number, { data: Buffer; etag: string }> }
export interface Logged { method: string; path: string; query: Record<string, string>; headers: http.IncomingHttpHeaders; body: Buffer }
export interface Fault { status: number; reason?: string; message?: string; headers?: Record<string, string> }

class ApiError extends Error {
  readonly status: number
  readonly reason: string
  readonly headers: Record<string, string>
  constructor(status: number, reason: string, message: string, headers: Record<string, string> = {}) { super(message); this.status = status; this.reason = reason; this.headers = headers }
}
const notFound = (what: string) => new ApiError(404, 'notFound', what)

const hash = (algorithm: 'md5' | 'crc32c', data: Buffer): string => { const h = createHasher(algorithm); h.update(data); return Buffer.from(h.digest(), 'hex').toString('base64') }
const byName = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))
const escape = (s: string): string => s.replace(/[&<>]/g, c => `&#${c.charCodeAt(0)};`)

function merge(target: any, patch: any): void {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k]
    else if (typeof v === 'object' && !Array.isArray(v)) { target[k] ??= {}; merge(target[k], v) } else target[k] = v
  }
}

const SETTABLE = ['contentType', 'contentEncoding', 'contentDisposition', 'contentLanguage', 'cacheControl', 'metadata', 'customTime', 'storageClass']
const CLASSES = ['STANDARD', 'NEARLINE', 'COLDLINE', 'ARCHIVE', 'MULTI_REGIONAL', 'REGIONAL', 'DURABLE_REDUCED_AVAILABILITY']

export class GoogleStorage {
  readonly buckets = new Map<string, Bucket>()
  readonly sessions = new Map<string, Session>()
  readonly uploads = new Map<string, XmlUpload>()
  readonly violations: string[] = []
  readonly requests: Logged[] = []
  readonly tokens = new Set(['test-token'])
  readonly projects = new Set(['test-project'])
  /** Key of the service account that may ask for tokens. */
  account: { email: string; key: KeyObject } | undefined
  /** JSON API method ids the caller has no permission for. */
  readonly denied = new Set<string>()
  /** Largest page of a listing. */
  pageSize = 1000
  /** Sends the same page token forever. */
  sameToken = false
  /** Bytes copied by one rewrite call. */
  rewriteSize = Infinity
  /** Whether `objects.move` exists. */
  moveSupported = true
  /** Called for every request, including the calls in a batch. Return a fault, or `reset` to cut the connection. */
  before: ((request: Logged) => Fault | 'reset' | undefined) | undefined
  /** Called for every request; true executes it and then cuts the connection instead of answering. */
  lose: ((request: Logged) => boolean) | undefined
  /** Bytes of the next chunk of a session that are stored before the connection breaks. */
  breakAfter: number | undefined
  /** Changes content on its way into the store. */
  corrupt = false
  /** Bytes of a download that are sent before the server falls silent. */
  stallAfter: number | undefined
  origin = ''
  #server: http.Server | undefined
  #generation = BigInt(Date.now()) * 1000n

  async start(): Promise<void> {
    this.#server = http.createServer((q, s) => { void this.#handle(q, s) })
    await new Promise<void>(r => this.#server!.listen(0, '127.0.0.1', r))
    this.origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }
  async stop(): Promise<void> { this.#server?.closeAllConnections(); await new Promise(r => this.#server?.close(r)) }
  get connections(): Promise<number> { return new Promise((resolve, reject) => this.#server!.getConnections((e, n) => e ? reject(e) : resolve(n))) }

  addBucket(name: string, o: { uniform?: boolean; versioning?: boolean; requesterPays?: boolean; meta?: object } = {}): Bucket {
    const now = new Date().toISOString()
    const bucket: Bucket = {
      requesterPays: o.requesterPays ?? false, objects: new Map(),
      acl: [{ entity: `project-owners-${PROJECT_NUMBER}`, role: 'OWNER' }, { entity: `project-editors-${PROJECT_NUMBER}`, role: 'OWNER' }, { entity: `project-viewers-${PROJECT_NUMBER}`, role: 'READER' }],
      policy: { kind: 'storage#policy', version: 1, etag: 'CAE=', bindings: [{ role: 'roles/storage.legacyBucketOwner', members: ['projectEditor:test-project', 'projectOwner:test-project'] }] },
      meta: {
        kind: 'storage#bucket', id: name, name, projectNumber: PROJECT_NUMBER, metageneration: '1', timeCreated: now, updated: now, location: 'US', locationType: 'multi-region', storageClass: 'STANDARD', etag: 'CAE=',
        iamConfiguration: { uniformBucketLevelAccess: { enabled: o.uniform ?? false }, publicAccessPrevention: 'inherited' }, ...(o.versioning && { versioning: { enabled: true } }), ...o.meta,
      },
    }
    this.buckets.set(name, bucket)
    return bucket
  }
  /** Stores an object without going through the API. */
  put(bucket: string, name: string, data: string | Buffer = '', meta: object = {}): Version { return this.#store(bucket, { name, ...meta }, Buffer.from(data as string), {}) }
  live(bucket: string, name: string): Version | undefined { return this.buckets.get(bucket)?.objects.get(name)?.find(v => v.live) }

  // ---- transport

  async #handle(q: http.IncomingMessage, s: http.ServerResponse): Promise<void> {
    const at = q.url!.indexOf('?')
    const path = at < 0 ? q.url! : q.url!.slice(0, at)
    const query = Object.fromEntries(new URLSearchParams(at < 0 ? '' : q.url!.slice(at + 1)))
    const session = q.method === 'PUT' && query.upload_id !== undefined ? this.sessions.get(query.upload_id) : undefined
    const chunks: Buffer[] = []
    try {
      for await (const c of q) chunks.push(c as Buffer)
    } catch { return }
    const request: Logged = { method: q.method!, path, query, headers: q.headers, body: Buffer.concat(chunks) }
    this.requests.push(request)
    const xml = !/^\/(storage|upload|download|batch|token)(\/|$)/.test(path)
    const fail = (e: ApiError) => {
      if (query.alt === 'media') { s.writeHead(e.status, { 'content-type': 'text/html; charset=UTF-8', ...e.headers }); s.end(e.message); return }
      s.writeHead(e.status, { 'content-type': xml ? 'application/xml; charset=UTF-8' : 'application/json; charset=UTF-8', ...e.headers })
      s.end(xml ? `<?xml version='1.0' encoding='UTF-8'?><Error><Code>${e.reason}</Code><Message>${escape(e.message)}</Message></Error>` : errorBody(e))
    }
    try {
      if (this.lose?.(request)) { s.writeHead = () => s; s.write = () => true; s.end = () => { q.socket.destroy(); return s } }
      const fault = this.before?.(request)
      if (fault === 'reset') { q.socket.destroy(); return }
      if (fault) throw new ApiError(fault.status, fault.reason ?? (fault.status < 500 ? 'invalid' : 'backendError'), fault.message ?? 'Injected', fault.headers)
      if (path === '/token') return this.#token(request, s)
      if (query.upload_id !== undefined && /^(PUT|DELETE)$/.test(q.method!)) return this.#session(request, s, session)
      if (xml && query['X-Goog-Signature']) return this.#signed(request, s)
      this.#authorize(q.headers)
      if (path === '/batch/storage/v1') return this.#batch(request, s)
      if (path.startsWith('/upload/')) return this.#upload(request, s)
      if (xml) return this.#xml(request, s)
      const media = path.startsWith('/download/')
      const reply = this.#json(request.method, path.slice((media ? '/download' : '').length), query, request.body, q.headers['content-type'])
      if (reply?.media) return this.#media(reply.media, q, s)
      if (media) throw new ApiError(400, 'notDownload', 'Not a download')
      if (reply === undefined) { s.writeHead(204); s.end(); return }
      s.writeHead(200, { 'content-type': 'application/json; charset=UTF-8' })
      s.end(JSON.stringify(reply))
    } catch (e) {
      if (e instanceof Violation) { this.violations.push(`${q.method} ${q.url}: ${e.message}`); fail(new ApiError(400, 'invalid', e.message)) }
      else if (e instanceof ApiError) fail(e)
      else { this.violations.push(`${q.method} ${q.url}: ${(e as Error).stack}`); fail(new ApiError(400, 'invalid', 'Mock failure')) }
    }
  }

  #authorize(headers: http.IncomingHttpHeaders): void {
    const token = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1]
    if (!token) throw new ApiError(401, 'required', 'Login Required')
    if (!this.tokens.has(token)) throw new ApiError(401, 'authError', 'Invalid Credentials')
  }

  /** RFC 7523, https://developers.google.com/identity/protocols/oauth2/service-account */
  #token({ method, body, headers }: Logged, s: http.ServerResponse): void {
    const reject = (description: string) => { s.writeHead(400, { 'content-type': 'application/json' }); s.end(JSON.stringify({ error: 'invalid_grant', error_description: description })) }
    const form = new URLSearchParams(body.toString())
    const [head = '', claims = '', signature = ''] = (form.get('assertion') ?? '').split('.')
    const json = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, any>
    if (method !== 'POST' || headers['content-type'] !== 'application/x-www-form-urlencoded' || form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return reject('Bad request')
    if (json(head).alg !== 'RS256' || json(head).typ !== 'JWT') return reject('Invalid JWT header')
    const c = json(claims), now = Date.now() / 1000
    if (!this.account || c.iss !== this.account.email) return reject('Invalid grant: account not found')
    if (!createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(createPublicKey(this.account.key), signature, 'base64url')) return reject('Invalid JWT Signature.')
    if (c.aud !== `${this.origin}/token` || Math.abs(c.iat - now) > 60 || c.exp - c.iat > 3600 || !/devstorage\.full_control/.test(c.scope)) return reject('Invalid JWT')
    const token = `service-${randomBytes(6).toString('hex')}`
    this.tokens.add(token)
    s.writeHead(200, { 'content-type': 'application/json' })
    s.end(JSON.stringify({ access_token: token, expires_in: 3599, token_type: 'Bearer' }))
  }

  /** https://cloud.google.com/storage/docs/batch */
  #batch({ headers, body }: Logged, s: http.ServerResponse): void {
    const boundary = /^multipart\/mixed; boundary="?([^"]+)"?$/.exec(headers['content-type'] ?? '')?.[1]
    if (!boundary) throw new Violation('A batch needs multipart/mixed')
    // RFC 2046, section 5.1.1: the line break before a delimiter belongs to the delimiter, not to the part.
    const parts = `\r\n${body.toString()}`.split(`\r\n--${boundary}`)
    if (parts.shift() !== '' || !/^--\r\n$/.test(parts.pop() ?? '')) throw new Violation('Invalid multipart body')
    if (parts.length > 100) throw new Violation('More than 100 calls in a batch')
    const out = parts.map(part => {
      const match = /^\r\nContent-Type: application\/http\r\n(?:Content-Transfer-Encoding: binary\r\n)?Content-ID: <([^>]+)>\r\n\r\n(\w+) (\/storage\/v1\/\S+) HTTP\/1\.1\r\n((?:[\w-]+: [^\r]+\r\n)*)\r\n([^]*)$/.exec(part)
      if (!match) throw new Violation(`Invalid call in a batch: ${JSON.stringify(part)}`)
      const [, id, method, url, , inner] = match as unknown as [string, string, string, string, string, string]
      const at = url.indexOf('?')
      const path = at < 0 ? url : url.slice(0, at)
      const query = Object.fromEntries(new URLSearchParams(at < 0 ? '' : url.slice(at + 1)))
      let status = 204, text = '', extra = ''
      try {
        const fault = this.before?.({ method, path, query, headers: { batch: 'true' }, body: Buffer.from(inner) })
        if (fault && fault !== 'reset') throw new ApiError(fault.status, fault.reason ?? (fault.status < 500 ? 'invalid' : 'backendError'), fault.message ?? 'Injected', fault.headers)
        const reply = this.#json(method, path, query, Buffer.from(inner), 'application/json')
        if (reply !== undefined) { status = 200; text = JSON.stringify(reply) }
      } catch (e) {
        if (!(e instanceof ApiError)) throw e
        status = e.status; text = errorBody(e)
        extra = Object.entries(e.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')
      }
      return `--batch_reply\r\nContent-Type: application/http\r\nContent-ID: <response-${id}>\r\n\r\nHTTP/1.1 ${status} X\r\n${extra}Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}\r\n`
    })
    s.writeHead(200, { 'content-type': 'multipart/mixed; boundary=batch_reply' })
    s.end(`${out.join('')}--batch_reply--\r\n`)
  }

  // ---- JSON API

  #bucket(name: string, userProject: string | undefined, xml = false): Bucket {
    const bucket = this.buckets.get(name)
    if (!bucket) throw xml ? new ApiError(404, 'NoSuchBucket', 'The specified bucket does not exist.') : notFound('The specified bucket does not exist.')
    if (userProject !== undefined && !this.projects.has(userProject)) throw new ApiError(400, xml ? 'UserProjectInvalid' : 'userProjectInvalid', 'User project specified in the request is invalid.')
    if (bucket.requesterPays && !userProject) throw new ApiError(400, xml ? 'UserProjectMissing' : 'required', 'Bucket is a requester pays bucket but no user project provided.')
    return bucket
  }
  #uniform(bucket: Bucket): boolean { return bucket.meta.iamConfiguration.uniformBucketLevelAccess.enabled }

  #version(bucket: Bucket, key: string, generation: string | undefined): Version {
    const version = bucket.objects.get(key)?.find(v => generation === undefined ? v.live : v.meta.generation === generation)
    if (!version) throw notFound(`No such object: ${bucket.meta.name}/${key}`)
    return version
  }

  /** Preconditions on the live version of the target; 0 means that there is none. */
  #precondition(bucket: Bucket, key: string, query: Record<string, string>): void {
    const live = bucket.objects.get(key)?.find(v => v.live)
    if (query.ifGenerationMatch !== undefined && query.ifGenerationMatch !== (live?.meta.generation ?? '0')) throw new ApiError(412, 'conditionNotMet', 'At least one of the pre-conditions you specified did not hold.')
  }

  #checkAcl(acl: any[], object: boolean): any[] {
    for (const { entity, role } of acl) {
      if (!/^(allUsers|allAuthenticatedUsers|(user|group|domain)-.+|project-(owners|editors|viewers)-\d+)$/.test(entity)) throw new ApiError(400, 'invalid', `Invalid entity ${entity}`)
      if (!(object ? ['OWNER', 'READER'] : ['OWNER', 'WRITER', 'READER']).includes(role)) throw new ApiError(400, 'invalid', `Invalid role ${role}`)
    }
    return acl
  }
  #predefined(name: string): any[] {
    const owner = { entity: 'user-owner@example.com', role: 'OWNER', email: 'owner@example.com' }
    const reader = (entity: string) => ({ entity, role: 'READER' })
    const more: Record<string, any[]> = {
      private: [], publicRead: [reader('allUsers')], authenticatedRead: [reader('allAuthenticatedUsers')], publicReadWrite: [{ entity: 'allUsers', role: 'WRITER' }],
      bucketOwnerRead: [reader(`project-owners-${PROJECT_NUMBER}`)], bucketOwnerFullControl: [{ entity: `project-owners-${PROJECT_NUMBER}`, role: 'OWNER' }],
      projectPrivate: [{ entity: `project-owners-${PROJECT_NUMBER}`, role: 'OWNER' }, { entity: `project-editors-${PROJECT_NUMBER}`, role: 'OWNER' }, reader(`project-viewers-${PROJECT_NUMBER}`)],
    }
    return [...more[name]!, owner]
  }

  /** Creates a new generation, which becomes the live one. */
  #store(bucketName: string, meta: any, content: Buffer, o: { predefinedAcl?: string | undefined; parts?: number }): Version {
    const bucket = this.buckets.get(bucketName)!
    const { name, acl, md5Hash, crc32c } = meta
    if (!name || /[\r\n]/.test(name) || name === '.' || name === '..' || Buffer.byteLength(name) > 1024) throw new ApiError(400, 'invalid', 'Invalid object name')
    if (this.#uniform(bucket) && (acl || o.predefinedAcl)) throw uniformError('insert legacy ACL for an object')
    if (meta.storageClass && !CLASSES.includes(meta.storageClass)) throw new ApiError(400, 'invalid', `Invalid storage class ${meta.storageClass}`)
    const data = this.corrupt && content.length ? Buffer.concat([Buffer.from([content[0]! ^ 1]), content.subarray(1)]) : content
    const actual = { md5Hash: hash('md5', data), crc32c: hash('crc32c', data) }
    if (crc32c && crc32c !== actual.crc32c) throw new ApiError(400, 'invalid', `Provided CRC32C "${crc32c}" doesn't match calculated CRC32C "${actual.crc32c}".`)
    if (md5Hash && md5Hash !== actual.md5Hash) throw new ApiError(400, 'invalid', `Provided MD5 hash "${md5Hash}" doesn't match calculated MD5 hash "${actual.md5Hash}".`)
    const generation = String(++this.#generation)
    const now = new Date().toISOString()
    const version: Version = {
      live: true, data, acl: this.#uniform(bucket) ? [] : acl ? this.#checkAcl(acl, true) : this.#predefined(o.predefinedAcl ?? 'projectPrivate'),
      meta: {
        kind: 'storage#object', id: `${bucketName}/${name}/${generation}`, name, bucket: bucketName, generation, metageneration: '1', storageClass: bucket.meta.storageClass,
        ...Object.fromEntries(SETTABLE.filter(k => meta[k] !== undefined).map(k => [k, meta[k]])), size: String(data.length), crc32c: actual.crc32c, ...(!o.parts && { md5Hash: actual.md5Hash }),
        etag: Buffer.from(generation).toString('base64'), timeCreated: now, updated: now, timeStorageClassUpdated: now, ...(o.parts && { componentCount: o.parts }),
      },
    }
    this.#retire(bucket, name)
    bucket.objects.set(name, [...bucket.objects.get(name) ?? [], version])
    return version
  }

  /** The live version is replaced or deleted: it becomes noncurrent with versioning, and vanishes otherwise. */
  #retire(bucket: Bucket, key: string): void {
    const versions = bucket.objects.get(key) ?? []
    const live = versions.find(v => v.live)
    if (!live) return
    if (bucket.meta.versioning?.enabled) { live.live = false; live.meta.timeDeleted = new Date().toISOString() } else this.#remove(bucket, key, live)
  }
  #remove(bucket: Bucket, key: string, version: Version): void {
    const rest = bucket.objects.get(key)!.filter(v => v !== version)
    if (rest.length) bucket.objects.set(key, rest)
    else bucket.objects.delete(key)
  }

  #resource(bucket: Bucket, v: Version, projection: string | undefined): any {
    return { ...v.meta, ...(projection === 'full' && { acl: v.acl.map(a => ({ kind: 'storage#objectAccessControl', ...a })), ...(!this.#uniform(bucket) && { owner: { entity: 'user-owner@example.com' } }) }) }
  }

  #json(method: string, path: string, query: Record<string, string>, raw: Buffer, contentType: string | undefined): any {
    if (raw.length && !/^application\/json/.test(contentType ?? '')) throw new Violation(`Unexpected content type ${contentType}`)
    const call = parseCall(method, path.replace(/^\/storage\/v1\//, ''), query, raw.length ? JSON.parse(raw.toString()) : undefined)
    if (this.denied.has(call.id)) throw new ApiError(403, 'forbidden', `user@example.com does not have ${call.id} access. Permission denied on resource (or it may not exist).`)
    const reply = call.id.startsWith('buckets.') ? this.#bucketCall(call) : call.id.startsWith('objects.') ? this.#objectCall(call) : this.#aclCall(call)
    return reply?.media ? reply : select(reply, call.fields)
  }

  #bucketCall({ id, params, query, body }: Call): any {
    if (id === 'buckets.list' || id === 'buckets.insert') {
      if (!this.projects.has(query.project!)) throw new ApiError(400, 'invalid', `Unknown project id: ${query.project}`)
      if (id === 'buckets.list') {
        const names = [...this.buckets.keys()].sort(byName).filter(n => !query.pageToken || byName(n, query.pageToken) > 0)
        const page = names.slice(0, Math.min(Number(query.maxResults ?? 1000), this.pageSize))
        return { kind: 'storage#buckets', ...(page.length && { items: page.map(n => this.buckets.get(n)!.meta) }), ...(page.length < names.length && { nextPageToken: page.at(-1) }) }
      }
      if (!/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(body?.name ?? '')) throw new ApiError(400, 'invalid', `Invalid bucket name: '${body?.name}'`)
      if (this.buckets.has(body.name)) throw new ApiError(409, 'conflict', 'Your previous request to create the named bucket succeeded and you already own it.')
      if (body.storageClass && !CLASSES.includes(body.storageClass)) throw new ApiError(400, 'invalid', 'Invalid storage class')
      const uniform = body.iamConfiguration?.uniformBucketLevelAccess?.enabled ?? false
      if (uniform && (query.predefinedAcl || body.acl)) throw uniformError('use ACL API to set bucket policy')
      const bucket = this.addBucket(body.name, { uniform, meta: { location: (body.location ?? 'US').toUpperCase(), storageClass: body.storageClass ?? 'STANDARD' } })
      if (query.predefinedAcl) bucket.acl = this.#predefined(query.predefinedAcl)
      return bucket.meta
    }
    const bucket = this.#bucket(params.bucket!, query.userProject)
    switch (id) {
      case 'buckets.get': return { ...bucket.meta, ...(query.projection === 'full' && { acl: bucket.acl }) }
      case 'buckets.delete':
        if (bucket.objects.size) throw new ApiError(409, 'conflict', 'The bucket you tried to delete is not empty.')
        this.buckets.delete(params.bucket!)
        return undefined
      case 'buckets.patch': {
        if (query.ifMetagenerationMatch !== undefined && query.ifMetagenerationMatch !== bucket.meta.metageneration) throw new ApiError(412, 'conditionNotMet', 'Precondition failed')
        const { acl, ...rest } = body
        if ((acl || query.predefinedAcl) && this.#uniform(bucket)) throw uniformError('use ACL API to update bucket policy')
        if (query.predefinedAcl && !(Array.isArray(acl) && !acl.length)) throw new Violation('A predefined ACL needs an empty acl property')
        if (rest.logging?.logBucket && !this.buckets.has(rest.logging.logBucket)) throw new ApiError(400, 'invalid', 'The specified log bucket does not exist')
        if (acl) bucket.acl = this.#checkAcl(acl, false)
        if (query.predefinedAcl) bucket.acl = this.#predefined(query.predefinedAcl)
        merge(bucket.meta, rest)
        bucket.meta.metageneration = String(Number(bucket.meta.metageneration) + 1)
        bucket.meta.updated = new Date().toISOString()
        return bucket.meta
      }
      case 'buckets.getIamPolicy': {
        if (Number(query.optionsRequestedPolicyVersion ?? 1) >= 3) return bucket.policy
        return { ...bucket.policy, bindings: bucket.policy.bindings.map((b: any) => ({ role: b.condition ? `${b.role}_withcond_1` : b.role, members: b.members })) }
      }
      case 'buckets.setIamPolicy': {
        if (body.etag !== bucket.policy.etag) throw new ApiError(412, 'conditionNotMet', 'The policy was changed')
        for (const b of body.bindings) {
          if (!/^(roles|projects|organizations)\//.test(b.role)) throw new ApiError(400, 'invalid', `Role ${b.role} does not exist`)
          if (b.condition && body.version !== 3) throw new ApiError(400, 'invalid', 'Conditions need policy version 3')
          for (const m of b.members) if (!/^(allUsers|allAuthenticatedUsers|(user|serviceAccount|group):[^@]+@.+|(domain|projectOwner|projectEditor|projectViewer|deleted):.+)$/.test(m)) throw new ApiError(400, 'invalid', `Invalid member ${m}`)
        }
        bucket.policy = { ...bucket.policy, ...body, etag: `CAE${randomBytes(3).toString('hex')}=` }
        return bucket.policy
      }
    }
    throw new Violation(`The mock does not know ${id}`)
  }

  #list(bucket: Bucket, query: Record<string, string>): any {
    const { prefix = '', delimiter, startOffset, endOffset } = query
    if (this.sameToken) return { kind: 'storage#objects', nextPageToken: 'same' }
    const after = query.pageToken ? JSON.parse(Buffer.from(query.pageToken, 'base64url').toString()) as { name: string; generation?: string } : undefined
    const items: any[] = [], prefixes: string[] = []
    const limit = Math.min(Number(query.maxResults ?? 1000), this.pageSize)
    let last: { name: string; generation?: string } | undefined
    for (const name of [...bucket.objects.keys()].sort(byName)) {
      if (!name.startsWith(prefix) || (startOffset !== undefined && byName(name, startOffset) < 0) || (endOffset !== undefined && byName(name, endOffset) >= 0)) continue
      const cut = delimiter ? name.indexOf(delimiter, prefix.length) : -1
      const folder = cut < 0 ? undefined : name.slice(0, cut + delimiter!.length)
      if (after && (after.generation === undefined ? name.startsWith(after.name) || byName(name, after.name) < 0 : byName(name, after.name) < 0)) continue
      const versions = bucket.objects.get(name)!.filter(v => (v.live || query.versions === 'true') && !(after?.generation !== undefined && after.name === name && BigInt(v.meta.generation) <= BigInt(after.generation)))
      if (!versions.length) continue
      const full = () => items.length + prefixes.length >= limit
      const more = () => ({ kind: 'storage#objects', nextPageToken: Buffer.from(JSON.stringify(last)).toString('base64url'), ...(items.length && { items }), ...(prefixes.length && { prefixes }) })
      if (folder !== undefined) {
        if (prefixes.at(-1) !== folder) { if (full()) return more(); prefixes.push(folder); last = { name: folder } }
        if (query.includeTrailingDelimiter === 'true' && name === folder) items.push(...versions.map(v => this.#resource(bucket, v, query.projection)))
        continue
      }
      for (const v of versions) { if (full()) return more(); items.push(this.#resource(bucket, v, query.projection)); last = { name, generation: v.meta.generation } }
    }
    return { kind: 'storage#objects', ...(items.length && { items }), ...(prefixes.length && { prefixes }) }
  }

  #objectCall({ id, params, query, body }: Call): any {
    const bucket = this.#bucket(params.bucket ?? params.sourceBucket!, query.userProject)
    const key = params.object ?? params.sourceObject!
    switch (id) {
      case 'objects.list': return this.#list(bucket, query)
      case 'objects.get': {
        const version = this.#version(bucket, key, query.generation)
        return query.alt === 'media' ? { media: version } : this.#resource(bucket, version, query.projection)
      }
      case 'objects.delete': {
        const version = this.#version(bucket, key, query.generation)
        this.#precondition(bucket, key, query)
        if (query.generation !== undefined) this.#remove(bucket, key, version)
        else this.#retire(bucket, key)
        return undefined
      }
      case 'objects.patch': {
        const version = this.#version(bucket, key, query.generation)
        this.#precondition(bucket, key, query)
        if (query.ifMetagenerationMatch !== undefined && query.ifMetagenerationMatch !== version.meta.metageneration) throw new ApiError(412, 'conditionNotMet', 'Precondition failed')
        const { acl, ...rest } = body
        for (const k of Object.keys(rest)) if (!SETTABLE.includes(k) || k === 'storageClass') throw new Violation(`${k} cannot be patched`)
        if (rest.customTime === null || (rest.customTime && version.meta.customTime && Date.parse(rest.customTime) < Date.parse(version.meta.customTime))) throw new ApiError(400, 'invalid', 'Custom time cannot be removed or set to an earlier date.')
        if (query.predefinedAcl && !(Array.isArray(acl) && !acl.length)) throw new Violation('A predefined ACL needs an empty acl property')
        if (acl || query.predefinedAcl) {
          if (this.#uniform(bucket)) throw uniformError('update access control for an object')
          version.acl = query.predefinedAcl ? this.#predefined(query.predefinedAcl) : this.#checkAcl(acl, true)
        }
        merge(version.meta, rest)
        version.meta.metageneration = String(Number(version.meta.metageneration) + 1)
        version.meta.updated = new Date().toISOString()
        return this.#resource(bucket, version, query.projection)
      }
      case 'objects.move': {
        if (!this.moveSupported) throw notFound('Not Found')
        const version = this.#version(bucket, key, undefined)
        this.#precondition(bucket, params.destinationObject!, query)
        if (query.ifSourceGenerationMatch !== undefined && query.ifSourceGenerationMatch !== version.meta.generation) throw new ApiError(412, 'conditionNotMet', 'Precondition failed')
        if (key === params.destinationObject) throw new ApiError(400, 'invalid', 'The source and destination must have different names')
        const moved = this.#store(bucket.meta.name, { ...version.meta, md5Hash: undefined, crc32c: undefined, name: params.destinationObject }, version.data, { parts: version.meta.componentCount })
        moved.acl = version.acl
        this.#retire(bucket, key)
        return this.#resource(bucket, moved, query.projection)
      }
      case 'objects.rewrite': {
        const target = this.#bucket(params.destinationBucket!, query.userProject)
        const source = this.#version(bucket, key, query.sourceGeneration)
        this.#precondition(target, params.destinationObject!, query)
        const total = source.data.length
        const done = Number(query.rewriteToken ? Buffer.from(query.rewriteToken, 'base64url').toString() : 0) + this.rewriteSize
        const reply = { kind: 'storage#rewriteResponse', objectSize: String(total) }
        if (done < total) return { ...reply, done: false, totalBytesRewritten: String(done), rewriteToken: Buffer.from(String(done)).toString('base64url') }
        // Only an empty body copies the editable metadata; access control and storage class are never copied.
        const { storageClass: _, ...copied } = source.meta
        const meta = body && Object.keys(body).length ? body : copied
        const stored = this.#store(params.destinationBucket!, { ...meta, md5Hash: undefined, crc32c: undefined, name: params.destinationObject }, source.data, { predefinedAcl: query.destinationPredefinedAcl, parts: source.meta.componentCount })
        return { ...reply, done: true, totalBytesRewritten: String(total), resource: this.#resource(target, stored, query.projection) }
      }
    }
    throw new Violation(`The mock does not know ${id}`)
  }

  #aclCall({ id, params, query, body }: Call): any {
    const bucket = this.#bucket(params.bucket!, query.userProject)
    if (this.#uniform(bucket)) throw uniformError(`get legacy ACL for ${params.object ? 'an object' : 'a bucket'}`)
    const version = params.object ? this.#version(bucket, params.object, query.generation) : undefined
    const acl = version?.acl ?? bucket.acl
    if (id.endsWith('.list')) return { kind: `storage#${id.slice(0, -5)}`, items: acl }
    if (!id.endsWith('.insert')) throw new Violation(`The mock does not know ${id}`)
    this.#checkAcl([body], Boolean(version))
    if (bucket.meta.iamConfiguration.publicAccessPrevention === 'enforced' && /^all/.test(body.entity)) throw new ApiError(412, 'conditionNotMet', 'The member bindings allUsers and allAuthenticatedUsers are not allowed since public access prevention is enforced.')
    const rest = acl.filter(a => a.entity !== body.entity)
    acl.splice(0, acl.length, ...rest, body)
    return body
  }

  /** https://cloud.google.com/storage/docs/transcoding */
  #media(version: Version, q: http.IncomingMessage, s: http.ServerResponse): void {
    const { meta } = version
    const packed = meta.contentEncoding === 'gzip'
    const unpack = packed && (meta.contentType === 'application/gzip' || !/gzip/.test(q.headers['accept-encoding'] ?? ''))
    const data = unpack ? gunzipSync(version.data) : version.data
    const headers: http.OutgoingHttpHeaders = {
      'content-type': meta.contentType ?? 'application/octet-stream', 'x-goog-generation': meta.generation, 'x-goog-stored-content-length': version.data.length, 'x-goog-stored-content-encoding': meta.contentEncoding ?? 'identity',
      'x-goog-hash': [`crc32c=${meta.crc32c}`, ...(meta.md5Hash ? [`md5=${meta.md5Hash}`] : [])], ...(packed && !unpack && { 'content-encoding': 'gzip' }),
    }
    const range = unpack ? null : /^bytes=(\d+)-(\d*)$/.exec(q.headers.range ?? '')
    if (q.headers.range && !range && !unpack) throw new Violation(`Invalid range ${q.headers.range}`)
    if (this.stallAfter !== undefined) { s.writeHead(200, { ...headers, 'content-length': data.length }); s.write(data.subarray(0, this.stallAfter)); return }
    if (!range) { s.writeHead(200, { ...headers, 'content-length': data.length }); s.end(data); return }
    const start = Number(range[1]), end = Math.min(range[2] ? Number(range[2]) : Infinity, data.length - 1)
    if (start >= data.length) throw new ApiError(416, 'requestedRangeNotSatisfiable', 'Request range not satisfiable')
    s.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 })
    s.end(data.subarray(start, end + 1))
  }

  // ---- uploads with the JSON API

  #upload({ method, path, query, headers, body }: Logged, s: http.ServerResponse): void {
    const { uploadType, ...rest } = query
    if (method !== 'POST') throw new ApiError(405, 'methodNotAllowed', 'Method not allowed')
    const type = headers['content-type'] ?? ''
    let meta: any, data = Buffer.alloc(0)
    if (uploadType === 'multipart') {
      const boundary = /^multipart\/related; boundary="?([^"]+)"?$/.exec(type)?.[1]
      if (!boundary) throw new Violation('An upload with metadata needs multipart/related')
      const mark = Buffer.from(`--${boundary}`)
      const second = body.indexOf(mark, mark.length), end = body.lastIndexOf(mark)
      const [head = '', json = ''] = body.subarray(mark.length + 2, second - 2).toString().split(/\r\n\r\n([^]*)/)
      if (body.indexOf(mark) !== 0 || end <= second || body.subarray(end + mark.length).toString() !== '--\r\n' || !/^Content-Type: application\/json/.test(head)) throw new Violation('Invalid multipart/related body')
      const content = body.indexOf('\r\n\r\n', second)
      const mediaType = /Content-Type: (.*)$/.exec(body.subarray(second, content).toString())?.[1]
      meta = JSON.parse(json)
      if (meta.contentType !== undefined && mediaType !== meta.contentType) throw new Violation(`Different content types ${mediaType} and ${meta.contentType}`)
      data = Buffer.from(body.subarray(content + 4, end - 2))
    } else if (uploadType === 'resumable') {
      if (body.length && !/^application\/json/.test(type)) throw new Violation(`Unexpected content type ${type}`)
      meta = body.length ? JSON.parse(body.toString()) : {}
      if (query.name !== undefined && meta.name !== undefined && meta.name !== query.name) throw new Violation('Different names in URL and body')
    } else throw new Violation(`Unexpected upload type ${uploadType}`)
    checkBody('Object', meta)
    for (const k of Object.keys(meta)) if (![...SETTABLE, 'name', 'acl', 'md5Hash', 'crc32c'].includes(k)) throw new Violation(`${k} cannot be set`)
    const call = parseCall('POST', path.replace(/^\/upload\/storage\/v1\//, ''), rest, undefined)
    if (this.denied.has('objects.insert')) throw new ApiError(403, 'forbidden', 'user@example.com does not have storage.objects.create access to the Google Cloud Storage object.')
    const name = call.params.bucket!
    const bucket = this.#bucket(name, query.userProject)
    this.#precondition(bucket, meta.name, query)
    if (uploadType === 'resumable') {
      if (this.#uniform(bucket) && (meta.acl || query.predefinedAcl)) throw uniformError('insert legacy ACL for an object')
      const id = randomBytes(24).toString('base64url')
      this.sessions.set(id, { bucket: name, meta, query, data: Buffer.alloc(0) })
      s.writeHead(200, { location: `${this.origin}${path}?uploadType=resumable&name=${encodeURIComponent(meta.name)}&upload_id=${id}`, 'x-guploader-uploadid': id, 'content-length': 0 })
      s.end()
      return
    }
    const reply = select(this.#resource(bucket, this.#store(name, meta, data, query), query.projection), call.fields)
    s.writeHead(200, { 'content-type': 'application/json; charset=UTF-8' })
    s.end(JSON.stringify(reply))
  }

  /** https://cloud.google.com/storage/docs/performing-resumable-uploads */
  #session({ method, query, headers, body }: Logged, s: http.ServerResponse, session: Session | undefined): void {
    if (method === 'DELETE') { this.sessions.delete(query.upload_id!); s.writeHead(499, 'Client Closed Request', { 'content-length': 0 }); s.end(); return }
    if (!session) throw new ApiError(410, 'gone', 'The upload session is not available')
    const reply = () => { s.writeHead(200, { 'content-type': 'application/json; charset=UTF-8' }); s.end(JSON.stringify(session.done)) }
    const position = () => { s.writeHead(308, 'Resume Incomplete', { ...(session.data.length && { range: `bytes=0-${session.data.length - 1}` }), 'content-length': 0 }); s.end() }
    if (session.done) return reply()
    const [, first, last, total] = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+|\*)$/.exec(headers['content-range'] ?? '') ?? []
    if (total === undefined) throw new Violation(`Invalid Content-Range ${headers['content-range']}`)
    if (first === undefined) { if (body.length) throw new Violation('A status request has no body') } else {
      const start = Number(first), end = Number(last) + 1
      if (body.length !== end - start) throw new Violation('Content-Range does not match the length of the body')
      if (end !== Number(total) && body.length % UPLOAD_UNIT) throw new ApiError(400, 'invalid', 'Chunks must be a multiple of 256 KiB')
      if (start > session.data.length) throw new ApiError(400, 'invalid', 'The chunk leaves a gap')
      const fresh = body.subarray(session.data.length - start)
      if (this.breakAfter !== undefined) {
        session.data = Buffer.concat([session.data, fresh.subarray(0, this.breakAfter - this.breakAfter % UPLOAD_UNIT)])
        this.breakAfter = undefined
        s.socket!.destroy()
        return
      }
      session.data = Buffer.concat([session.data, fresh])
    }
    if (session.data.length !== Number(total)) return position()
    const given = Object.fromEntries((String(headers['x-goog-hash'] ?? '')).split(',').filter(Boolean).map(h => [h.slice(0, h.indexOf('=')), h.slice(h.indexOf('=') + 1)]))
    const { fields, projection } = session.query
    const { uploadType: _, name: _n, ...rest } = session.query
    try {
      const version = this.#store(session.bucket, { ...session.meta, ...(given.md5 && { md5Hash: given.md5 }), ...(given.crc32c && { crc32c: given.crc32c }) }, session.data, session.query)
      session.done = select(this.#resource(this.buckets.get(session.bucket)!, version, projection), fields ? parseCall('POST', 'b/x/o', rest, undefined).fields : undefined)
    } catch (e) { this.sessions.delete(query.upload_id!); throw e }
    reply()
  }

  // ---- XML API

  /** https://cloud.google.com/storage/docs/multipart-uploads */
  #xml({ method, path, query, headers, body }: Logged, s: http.ServerResponse): void {
    const [, bucketName = '', ...segments] = path.split('/').map(decodeURIComponent)
    const key = segments.join('/')
    for (const [k, v] of Object.entries(headers)) {
      if (!k.startsWith('x-goog-')) continue
      if (!/^x-goog-(acl|custom-time|storage-class|user-project|hash|meta-.+)$/.test(k)) throw new Violation(`Unknown header ${k}`)
      if (/[^ -~]/.test(String(v))) throw new Violation(`Header ${k} is not ASCII`)
    }
    const bucket = this.#bucket(bucketName, headers['x-goog-user-project'] as string | undefined, true)
    const send = (xml: string, extra = {}) => { s.writeHead(200, { 'content-type': 'application/xml; charset=UTF-8', ...extra }); s.end(`<?xml version='1.0' encoding='UTF-8'?>${xml}`) }
    const ns = "xmlns='http://s3.amazonaws.com/doc/2006-03-01/'"
    if (method === 'GET' && !key && 'uploads' in query) {
      const all = [...this.uploads].filter(([, u]) => u.bucket === bucketName && u.key.startsWith(query.prefix ?? '')).sort(([a, x], [b, y]) => byName(x.key, y.key) || byName(a, b))
        .filter(([id, u]) => !query['key-marker'] || byName(u.key, query['key-marker']) > 0 || (u.key === query['key-marker'] && byName(id, query['upload-id-marker'] ?? '') > 0))
      const page = all.slice(0, this.pageSize)
      const more = page.length < all.length
      return send(`<ListMultipartUploadsResult ${ns}><Bucket>${bucketName}</Bucket><IsTruncated>${more}</IsTruncated>${more ? `<NextKeyMarker>${escape(page.at(-1)![1].key)}</NextKeyMarker><NextUploadIdMarker>${page.at(-1)![0]}</NextUploadIdMarker>` : ''}`
        + page.map(([id, u]) => `<Upload><Key>${escape(u.key)}</Key><UploadId>${id}</UploadId><StorageClass>STANDARD</StorageClass><Initiated>${u.initiated}</Initiated></Upload>`).join('') + '</ListMultipartUploadsResult>')
    }
    if (method === 'POST' && 'uploads' in query) {
      if (!key || headers['content-length'] !== '0') throw new Violation('Invalid request for a new upload')
      if (headers['x-goog-acl'] && this.#uniform(bucket)) throw new ApiError(400, 'InvalidArgument', 'Cannot insert legacy ACL for an object when uniform bucket-level access is enabled.')
      const id = randomBytes(18).toString('base64url')
      this.uploads.set(id, { bucket: bucketName, key, initiated: new Date().toISOString(), headers: headers as Record<string, string>, parts: new Map() })
      return send(`<InitiateMultipartUploadResult ${ns}><Bucket>${bucketName}</Bucket><Key>${escape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
    }
    const upload = this.uploads.get(query.uploadId ?? '')
    if (query.uploadId === undefined) throw new Violation('The mock only knows uploads in parts')
    if (!upload || upload.key !== key || upload.bucket !== bucketName) throw new ApiError(404, 'NoSuchUpload', 'The requested upload was not found.')
    if (method === 'DELETE') { this.uploads.delete(query.uploadId); s.writeHead(204); s.end(); return }
    if (method === 'PUT') {
      const number = Number(query.partNumber)
      if (!(number >= 1 && number <= 10_000)) throw new Violation(`Invalid part number ${query.partNumber}`)
      const data = this.corrupt ? Buffer.concat([Buffer.from([body[0]! ^ 1]), body.subarray(1)]) : body
      const hashes = { md5: hash('md5', data), crc32c: hash('crc32c', data) }
      for (const [, name, value] of String(headers['x-goog-hash'] ?? '').matchAll(/(md5|crc32c)=([^,]+)/g)) if (hashes[name as 'md5'] !== value) throw new ApiError(400, 'BadDigest', `The ${name} you specified did not match what we received.`)
      const etag = `"${createHash('md5').update(data).digest('hex')}"`
      upload.parts.set(number, { data, etag })
      s.writeHead(200, { etag, 'x-goog-hash': [`crc32c=${hashes.crc32c}`, `md5=${hashes.md5}`], 'content-length': 0 })
      s.end()
      return
    }
    if (method === 'GET') {
      const all = [...upload.parts].sort(([a], [b]) => a - b).filter(([n]) => n > Number(query['part-number-marker'] ?? 0))
      const page = all.slice(0, this.pageSize)
      const more = page.length < all.length
      return send(`<ListPartsResult ${ns}><IsTruncated>${more}</IsTruncated>${more ? `<NextPartNumberMarker>${page.at(-1)![0]}</NextPartNumberMarker>` : ''}`
        + page.map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><LastModified>${upload.initiated}</LastModified><ETag>${p.etag}</ETag><Size>${p.data.length}</Size></Part>`).join('') + '</ListPartsResult>')
    }
    if (method !== 'POST') throw new Violation(`Unexpected ${method}`)
    const listed = [...body.toString().matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)].map(m => ({ number: Number(m[1]), etag: m[2]!.replace(/&quot;/g, '"') }))
    if (!listed.length || !/^(<\?xml[^>]*\?>\s*)?<CompleteMultipartUpload>/.test(body.toString())) throw new Violation(`Invalid list of parts: ${body.toString()}`)
    const parts = listed.map(({ number, etag }, i) => {
      if (i && number <= listed[i - 1]!.number) throw new ApiError(400, 'InvalidPartOrder', 'The list of parts was not in ascending order.')
      const part = upload.parts.get(number)
      if (part?.etag !== etag) throw new ApiError(400, 'InvalidPart', 'One or more of the specified parts could not be found.')
      if (part.data.length < MIN_PART && i < listed.length - 1) throw new ApiError(400, 'InvalidArgument', 'A part is smaller than the minimum of 5 MiB.')
      return part.data
    })
    const h = upload.headers
    const metadata = Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith('x-goog-meta-')).map(([k, v]) => [k.slice(12), v]))
    const version = this.#store(bucketName, {
      name: key, contentType: h['content-type'], contentEncoding: h['content-encoding'], contentDisposition: h['content-disposition'], contentLanguage: h['content-language'], cacheControl: h['cache-control'],
      storageClass: h['x-goog-storage-class'], customTime: h['x-goog-custom-time'], ...(Object.keys(metadata).length && { metadata }),
    }, Buffer.concat(parts), { parts: parts.length, predefinedAcl: h['x-goog-acl']?.replace(/-(.)/g, (_, c: string) => c.toUpperCase()) })
    this.uploads.delete(query.uploadId)
    send(`<CompleteMultipartUploadResult ${ns}><Location>${this.origin}${path}</Location><Bucket>${bucketName}</Bucket><Key>${escape(key)}</Key><ETag>"x-${parts.length}"</ETag></CompleteMultipartUploadResult>`, { 'x-goog-hash': `crc32c=${version.meta.crc32c}` })
  }

  /** https://cloud.google.com/storage/docs/authentication/canonical-requests */
  #signed({ method, path, query, headers }: Logged, s: http.ServerResponse): void {
    const { 'X-Goog-Signature': signature = '', ...rest } = query
    const date = query['X-Goog-Date'] ?? ''
    const [email, day, ...scope] = (query['X-Goog-Credential'] ?? '').split('/')
    const strict = (v: string) => encodeURIComponent(v).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    const search = Object.keys(rest).sort().map(k => `${strict(k)}=${strict(rest[k]!)}`).join('&')
    const names = (query['X-Goog-SignedHeaders'] ?? '').split(';')
    const canonical = [method, path, search, ...names.map(n => `${n}:${headers[n]}`), '', names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n')
    const text = ['GOOG4-RSA-SHA256', date, `${day}/${scope.join('/')}`, createHash('sha256').update(canonical).digest('hex')].join('\n')
    const valid = this.account && email === this.account.email && scope.join('/') === 'auto/storage/goog4_request' && query['X-Goog-Algorithm'] === 'GOOG4-RSA-SHA256' && date.startsWith(day!)
      && createVerify('RSA-SHA256').update(text).verify(createPublicKey(this.account.key), signature, 'hex')
    if (!valid) throw new ApiError(403, 'SignatureDoesNotMatch', 'Access denied.')
    const issued = Date.parse(date.replace(/^(....)(..)(..T..)(..)(..Z)$/, '$1-$2-$3:$4:$5'))
    if (Date.now() > issued + Number(query['X-Goog-Expires']) * 1000) throw new ApiError(400, 'ExpiredToken', 'Invalid argument.')
    const [, bucketName = '', ...segments] = path.split('/').map(decodeURIComponent)
    const version = this.#version(this.#bucket(bucketName, query.userProject, true), segments.join('/'), query.generation)
    s.writeHead(200, { 'content-length': version.data.length })
    s.end(version.data)
  }
}

const uniformError = (what: string) => new ApiError(400, 'invalid', `Cannot ${what} when uniform bucket-level access is enabled. Read more at https://cloud.google.com/storage/docs/uniform-bucket-level-access`)
const errorBody = (e: ApiError): string => JSON.stringify({ error: { code: e.status, message: e.message, errors: [{ message: e.message, domain: 'global', reason: e.reason }] } })
