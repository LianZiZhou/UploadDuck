import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import mime from 'mime'
import type { Acl, Checksum, PathRef, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { sleep, throwIfAborted } from '../../core/util/async.ts'
import { createHasher } from '../../core/util/checksum.ts'
import { basename, encodeRfc3986 } from '../../core/util/paths.ts'
import { abortable, chunked } from '../../core/util/streams.ts'
import { predefinedAcl, toAccessControls } from './acl.ts'
import { backoff, locateObject, withSignal } from './api.ts'
import type { Location, StorageApi } from './api.ts'
import { objectItem, settingsOf, toBase64, toHex } from './items.ts'
import { OBJECT_FIELDS, STORAGE_CLASSES } from './types.ts'
import type { ObjectResource, ObjectSettings } from './types.ts'

/**
 * Files that fit into one chunk are sent with a single request, larger ones with a resumable upload session. A chunk is
 * kept in memory until the server has stored it. The size must be a multiple of 256 KiB; Google recommends at least 8 MiB.
 */
export const CHUNK_SIZE = 8 * 1024 * 1024
/** Attempts without any progress before an upload session is given up. */
const MAX_FAILURES = 5
/** Storing the last chunk of a large file takes longer than ordinary requests. */
const FINISH_TIMEOUT = 120_000

/** Everything that is stored along with the content. The access control list is separate, because buckets can have it disabled. */
export interface UploadSettings { settings: ObjectSettings; acl: Acl | undefined }

export function uploadSettings(api: StorageApi, file: PathRef, options: WriteOptions): UploadSettings {
  const settings = settingsOf(options.metadata ?? {})
  // It becomes a header, which must not contain line breaks.
  settings.contentType = (options.contentType ?? settings.contentType ?? mime.getType(basename(file.path)) ?? 'application/octet-stream').replace(/[^ -~]/g, '')
  if (options.modified !== undefined) settings.customTime = new Date(options.modified).toISOString()
  const storageClass = options.storageClass || api.context.options.getString('googlestorage.storageclass', '')
  // Files copied from another provider may come with the name of a class that does not exist here.
  if (STORAGE_CLASSES.some(c => c.id === storageClass)) settings.storageClass = storageClass
  const canned = api.context.options.getString('googlestorage.acl.default', '')
  return { settings, acl: options.acl ?? (canned ? { entries: [], canned } : undefined) }
}

interface AclParameters { query: { predefinedAcl?: string }; settings: Pick<ObjectSettings, 'acl'> }
function aclParameters(acl: Acl | undefined): AclParameters {
  if (acl?.canned) return { query: { predefinedAcl: predefinedAcl(acl.canned, false) }, settings: {} }
  return { query: {}, settings: acl?.entries.length ? { acl: toAccessControls(acl) } : {} }
}

export const checksumFields = (checksum: Checksum | undefined): { md5Hash?: string; crc32c?: string } =>
  checksum?.algorithm === 'md5' ? { md5Hash: toBase64(checksum.hash) } : checksum?.algorithm === 'crc32c' ? { crc32c: toBase64(checksum.hash) } : {}
/** Value of `x-goog-hash`; the server rejects content that does not match. */
export const hashHeader = (fields: { md5Hash?: string; crc32c?: string }): string =>
  [fields.crc32c && `crc32c=${fields.crc32c}`, fields.md5Hash && `md5=${fields.md5Hash}`].filter(Boolean).join(',')

/** Stores small content with one request (metadata and content in a `multipart/related` body). `create` refuses to replace anything. */
export async function insertObject(api: StorageApi, target: Location, data: Buffer, o: UploadSettings & { checksum?: Checksum; create?: boolean; signal?: AbortSignal }): Promise<ObjectResource> {
  const hasher = createHasher('crc32c')
  hasher.update(data)
  // A checksum of the caller has priority: it tells whether the file changed since it was calculated.
  const checksums = { crc32c: toBase64(hasher.digest()), ...checksumFields(o.checksum) }
  const send = (acl: AclParameters) => {
    const boundary = `uploadduck_${randomBytes(16).toString('hex')}`
    const head = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ ...o.settings, ...acl.settings, ...checksums, name: target.key })}\r\n`
      + `--${boundary}\r\nContent-Type: ${o.settings.contentType}\r\n\r\n`)
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
    const request = (): Promise<ObjectResource> => api.json<ObjectResource>({
      method: 'POST', url: uploadUrl(target.bucket), ...(o.create && { retries: 0 }), buckets: [target.bucket], ...withSignal(o.signal),
      query: { uploadType: 'multipart', ...acl.query, ifGenerationMatch: o.create ? 0 : undefined, fields: OBJECT_FIELDS },
      headers: { 'content-type': `multipart/related; boundary=${boundary}` },
      body: () => Readable.from([head, data, tail], { objectMode: false }), contentLength: head.length + data.length + tail.length,
    })
    if (!o.create) return request()
    return api.once(request, async started => {
      const found = await api.newObject(target, started, o.signal)
      return found?.crc32c === checksums.crc32c && found.contentType === o.settings.contentType ? found : undefined
    }, o.signal)
  }
  return o.acl ? api.withAcl(target.bucket, () => send(aclParameters(o.acl)), () => send(aclParameters(undefined))) : send(aclParameters(undefined))
}

const uploadUrl = (bucket: string): string => `/upload/storage/v1/b/${encodeRfc3986(bucket)}/o`

export async function write(api: StorageApi, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const target = locateObject(file)
  throwIfAborted(options.signal)
  // Failures are seen by whoever reads the stream, but it may be destroyed while nobody does.
  source.on('error', () => undefined)
  const chunks = chunked(abortable(source, options.signal), CHUNK_SIZE)
  try {
    const settings = uploadSettings(api, file, options)
    const first = (await chunks.next()).value ?? Buffer.alloc(0)
    const second = first.length === CHUNK_SIZE ? (await chunks.next()).value : undefined
    if (!second) assertSize(options.size, first.length)
    const object = second
      ? await uploadInSession(api, target, prepend([first, second], chunks), settings, options)
      : await insertObject(api, target, first, { ...settings, ...(options.checksum && { checksum: options.checksum }), ...withSignal(options.signal) })
    return { ref: { path: file.path, type: 'file' }, attributes: objectItem(target.bucket, object, false).attributes }
  } catch (e) {
    throw options.signal?.aborted ? new BackendError('canceled') : toBackendError(e, { path: file.path })
  } finally {
    source.destroy()
  }
}

function assertSize(expected: number | undefined, actual: number): void {
  if (expected !== undefined && expected !== actual) throw new BackendError('interoperability', `The file changed during the upload: expected ${expected} bytes, got ${actual}`)
}

async function* prepend(first: Buffer[], rest: AsyncIterable<Buffer>): AsyncGenerator<Buffer> { yield* first; yield* rest }

/** Resumable upload session: continues after connection failures with the first byte that the server has not stored. */
async function uploadInSession(api: StorageApi, target: Location, chunks: AsyncGenerator<Buffer>, o: UploadSettings, options: WriteOptions): Promise<ObjectResource> {
  const { signal } = options
  const sessionOf = (response: HttpResponse): UploadSession => {
    const location = response.header('location')
    if (!location) throw new BackendError('interoperability', 'The server did not return the address of the upload session')
    return new UploadSession(api, new URL(location, api.origin), signal)
  }
  const start = (acl: AclParameters) => api.repeat(() => api.send({
    method: 'POST', url: uploadUrl(target.bucket), buckets: [target.bucket], retries: 0, ...withSignal(signal),
    // Canceled in this moment, the session exists although its address has not arrived yet.
    late: async response => { await response.discard(); sessionOf(response).cancel() },
    query: { uploadType: 'resumable', name: target.key, ...acl.query, fields: OBJECT_FIELDS },
    headers: { 'x-upload-content-type': o.settings.contentType }, json: { ...o.settings, ...acl.settings, name: target.key },
  }), signal)
  const response = o.acl ? await api.withAcl(target.bucket, () => start(aclParameters(o.acl)), () => start(aclParameters(undefined))) : await start(aclParameters(undefined))
  const session = sessionOf(response)
  try {
    const hasher = createHasher('crc32c')
    let size = 0
    let current = (await chunks.next()).value as Buffer
    for (;;) {
      hasher.update(current)
      // Only the last request names the total size, so the end of the source has to be known before it is sent.
      const next = (await chunks.next()).value as Buffer | undefined
      const end = size + current.length
      if (next) await session.send(current, size)
      else {
        assertSize(options.size, end)
        const crc32c = hasher.digest()
        const object = await session.send(current, size, hashHeader({ crc32c: toBase64(crc32c), ...checksumFields(options.checksum) }))
        if (!object) throw new BackendError('interoperability', 'The server did not confirm the end of the upload')
        if (object.crc32c && toHex(object.crc32c) !== crc32c) throw new BackendError('checksum-mismatch', 'The stored file differs from the one that was sent')
        return object
      }
      size = end
      current = next
    }
  } catch (e) {
    session.cancel()
    throw e
  }
}

/** The address of a session allows uploads without login, so it must never leave this class in messages or logs. */
class UploadSession {
  readonly #api: StorageApi
  readonly #url: URL
  readonly #signal: AbortSignal | undefined
  constructor(api: StorageApi, url: URL, signal: AbortSignal | undefined) { this.#api = api; this.#url = url; this.#signal = signal }

  /** Stores `data`, which starts at `offset`. With `hash` it is the end of the file, and the new object is returned. */
  async send(data: Buffer, offset: number, hash?: string): Promise<ObjectResource | undefined> {
    const total = hash === undefined ? '*' : String(offset + data.length)
    let stored = 0
    let unknown = false
    for (let failures = 0; ;) {
      let delay = 0
      try {
        const rest = unknown ? Buffer.alloc(0) : data.subarray(stored)
        const range = rest.length ? `${offset + stored}-${offset + data.length - 1}` : '*'
        const response = await this.#put(rest, `bytes ${range}/${total}`, hash)
        if (response.status !== 308) return await response.json<ObjectResource>()
        await response.discard()
        const position = Number(/-(\d+)$/.exec(response.header('range') ?? '')?.[1] ?? -1) + 1 - offset
        if (position < 0 || position > data.length) throw new BackendError('interoperability', 'The server lost a part of the upload')
        if (position > stored) failures = 0
        // The answer to a mere question for the position is no failed attempt.
        else if (!unknown) failures++
        stored = position
        unknown = false
        if (stored === data.length && hash === undefined) return undefined
      } catch (e) {
        const error = toBackendError(e)
        // An expired session cannot be continued, but the transfer can start again.
        if (error.status === 404 || error.status === 410) throw new BackendError('retriable', 'The upload session has expired', { status: error.status })
        if (!error.retriable) throw error
        if (++failures >= MAX_FAILURES) throw error
        this.#api.context.log.info('Continue upload after failure', { failures, reason: error.message })
        delay = error.retryAfter ?? backoff(failures - 1)
        unknown = true
      }
      if (failures >= MAX_FAILURES) throw new BackendError('retriable', 'The server does not accept more data')
      if (delay) await sleep(delay, this.#signal)
    }
  }

  /** Releases the stored parts. Runs in the background, because the caller already reports a failure. */
  cancel(): void {
    this.#api.http.send({ method: 'DELETE', url: this.#url, noAuth: true, allow: true, retries: 0, timeout: 10_000 }).catch(() => { /* expires by itself */ })
  }

  #put(body: Buffer, range: string, hash: string | undefined): Promise<HttpResponse> {
    return this.#api.http.request({
      method: 'PUT', url: this.#url, body, headers: { 'content-range': range, 'x-goog-hash': hash },
      noAuth: true, redirect: 'manual', allow: [308], retries: 0, ...withSignal(this.#signal), ...(hash !== undefined && { timeout: FINISH_TIMEOUT }),
    })
  }
}
