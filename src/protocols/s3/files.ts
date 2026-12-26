import { PassThrough, Readable } from 'node:stream'
import type { Checksum, MkdirOptions, OpOptions, PathRef, ReadOptions, RemoteItem, WriteAttributes, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { emptyStream, readAll } from '../../core/util/streams.ts'
import { isFolder, isRoot, keyOf, makeItem } from '../../core/util/paths.ts'
import { asS3Checksum, checksumFrom, checksumOf, ChecksumStream, encodedLength, hexToBase64, md5FromEtag, unquote } from './checksum.ts'
import type { S3Checksum } from './checksum.ts'
import { createBucket } from './buckets.ts'
import { S3Error } from './errors.ts'
import { prefixExists } from './listing.ts'
import { uploadStream } from './multipart.ts'
import { attributesFrom, bucketOf, checksumMode, etagIsMd5, FOLDER_TYPE, isBucket, objectOf, uploadHeaders, versionQuery } from './objects.ts'
import type { ObjectId } from './objects.ts'
import type { S3Session } from './session.ts'
import type { S3Request } from './types.ts'

/** Largest object that one PUT or copy request can create. */
export const MAX_PUT_SIZE = 5 * 1024 ** 3

function notFound(ref: PathRef): BackendError { return new BackendError('not-found', undefined, { path: ref.path }) }
export function rejectPending(ref: PathRef): void {
  if (ref.fileId !== undefined) throw new BackendError('unsupported', 'The upload of this file was not completed', { path: ref.path })
}

/** HEAD request of an object, a version or a placeholder. */
export async function head(s: S3Session, id: ObjectId, options: { version?: PathRef; checksums?: boolean; allow?: number[]; signal?: AbortSignal } = {}): Promise<HttpResponse> {
  const mode = options.checksums ? checksumMode(s) : {}
  const look = (headers: Record<string, string>) => s.send({
    method: 'HEAD', ...id, headers, ...(options.version && { query: versionQuery(options.version) }), ...(options.allow && { allow: options.allow }), ...(options.signal && { signal: options.signal }),
  })
  try { return await look(mode) } catch (e) {
    // The checksum of a file encrypted with KMS is only for those who may use the key; everything else about it is not.
    if (!Object.keys(mode).length || !(e instanceof S3Error) || e.status !== 403) throw e
    return look({})
  }
}

export async function stat(s: S3Session, ref: PathRef, options: OpOptions = {}): Promise<RemoteItem> {
  const { signal } = options
  throwIfAborted(signal)
  if (isRoot(ref)) return makeItem('/', 'directory')
  const bucket = bucketOf(ref)
  if (isBucket(ref)) {
    await s.send({ method: 'HEAD', bucket, ...(signal && { signal }) })
    const region = await s.bucketRegion(bucket, signal)
    return makeItem(ref.path, 'volume', { region }, { region })
  }
  rejectPending(ref)
  const extra = ref.versionId === undefined ? {} : { versionId: ref.versionId }
  const response = await head(s, objectOf(ref), { version: ref, checksums: true, allow: [404, 405], ...(signal && { signal }) })
  if (response.status === 405 && response.header('x-amz-delete-marker') === 'true') {
    const modified = Date.parse(response.header('last-modified') ?? '')
    return makeItem(ref.path, ref.type, { previousVersion: true, deleteMarker: true, ...(Number.isFinite(modified) && { modified }) }, extra)
  }
  if (response.ok) {
    const attributes = attributesFrom(s, response)
    const version = response.header('x-amz-version-id')
    // Not part of the ref, because deleting a ref with version id is permanent.
    if (version && version !== 'null' && ref.versionId === undefined) attributes.custom = { ...attributes.custom, 's3.version': version }
    if (isFolder(ref)) delete attributes.size
    return makeItem(ref.path, isFolder(ref) ? 'directory' : 'file', attributes, extra)
  }
  if (response.status !== 404) throw new S3Error('unsupported', undefined, { s3Code: '' }, { status: response.status, path: ref.path })
  // A folder without placeholder exists as long as it contains something.
  if (isFolder(ref) && await prefixExists(s, bucket, keyOf(ref.path) + '/', signal)) return makeItem(ref.path, 'directory')
  throw notFound(ref)
}

export async function read(s: S3Session, file: PathRef, options: ReadOptions = {}): Promise<Readable> {
  const { signal, offset = 0, length } = options
  if (isFolder(file)) throw new BackendError('unsupported', 'A folder cannot be downloaded as file', { path: file.path })
  rejectPending(file)
  if (length === 0) { await stat(s, file, options); return emptyStream() }
  const range = rangeHeader(offset, length)
  let response: HttpResponse
  try {
    response = await s.request({ ...objectOf(file), query: versionQuery(file), accelerate: true, ...(range && { headers: { range } }), ...(signal && { signal }) })
  } catch (e) {
    // Nothing left to read.
    if (range && e instanceof S3Error && e.status === 416) return emptyStream()
    throw e
  }
  const served = response.status === 206 ? /^bytes (\d+)-/.exec(response.header('content-range') ?? '')?.[1] : '0'
  if (range && Number(served ?? offset) !== offset) {
    response.body.destroy()
    // The first code makes the caller start over with the whole file.
    throw new BackendError(response.status === 206 ? 'interoperability' : 'unsupported', 'Server does not support reading a part of the file', { path: file.path })
  }
  const content = contentOf(response, signal)
  return length !== undefined && response.status !== 206 ? Readable.from(beginning(content, length), { objectMode: false }) : content
}

/** For servers that send the whole file although only its beginning was asked for. */
async function* beginning(content: Readable, length: number): AsyncGenerator<Buffer> {
  let left = length
  for await (const chunk of content as AsyncIterable<Buffer>) {
    yield chunk.subarray(0, left)
    left -= chunk.length
    if (left <= 0) return
  }
}

/** Response body whose errors are BackendErrors. */
function contentOf(response: HttpResponse, signal?: AbortSignal): Readable {
  const out = new PassThrough()
  response.body.once('error', e => out.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost' })))
  response.body.once('close', () => { if (!response.body.readableEnded && !out.destroyed) out.destroy(new BackendError(signal?.aborted ? 'canceled' : 'connection-lost')) })
  out.once('close', () => response.body.destroy())
  return response.body.pipe(out)
}

// ---- upload

/** Bodies up to this size are held in memory, which allows to sign and repeat them. */
const SMALL = 1024 * 1024

/** Algorithm of the checksum that AWS verifies while it receives an object; compatible stores often reject such headers. */
export function storedChecksum(s: S3Session): S3Checksum | undefined {
  return s.aws && s.credentials && !s.legacySignature ? asS3Checksum(s.options.getString('s3.upload.checksum.algorithm', 'crc64nvme')) : undefined
}

/** Buckets with object lock demand that the algorithm is announced, or a Content-MD5. */
const announce = (algorithm: string) => ({ 'x-amz-sdk-checksum-algorithm': algorithm.toUpperCase() })
function checksumHeader(c: Checksum): Record<string, string> {
  return c.algorithm === 'md5' ? { 'content-md5': hexToBase64(c.hash) } : { ...announce(c.algorithm), ['x-amz-checksum-' + c.algorithm]: hexToBase64(c.hash) }
}

export interface UploadBody {
  request: Partial<S3Request>
  /** Checksum of the bytes that were sent. */
  sent(): Checksum | undefined
  /** Their MD5, unless the server verifies another checksum. */
  md5(): Checksum | undefined
}

/** Checksum of the caller in a form that S3 verifies. */
function usableChecksum({ checksum, required }: { checksum?: Checksum; required?: S3Checksum }): Checksum | undefined {
  return checksum && (checksum.algorithm === 'md5' || asS3Checksum(checksum.algorithm)) && (!required || checksum.algorithm === required) ? checksum : undefined
}

/** Request fields for content in memory, which can be signed and sent again. */
export function memoryBody(s: S3Session, data: Buffer, options: { checksum?: Checksum; required?: S3Checksum }): UploadBody {
  const sent = usableChecksum(options) ?? checksumOf(options.required ?? storedChecksum(s) ?? 'md5', data)
  // Compatible stores may know no other checksum.
  const md5 = sent.algorithm === 'md5' ? sent : s.aws ? undefined : checksumOf('md5', data)
  const headers = { ...(md5 && checksumHeader(md5)), ...((s.aws || options.required) && checksumHeader(sent)) }
  return { request: { body: data, headers, ...(sent.algorithm === 'sha256' && { payloadHash: sent.hash }) }, sent: () => sent, md5: () => md5 }
}

/** Request fields that send `size` bytes of `source` so that the server detects damaged content. `required` names the algorithm the upload was created with. */
export async function uploadBody(s: S3Session, source: Readable, size: number, options: { checksum?: Checksum; required?: S3Checksum }): Promise<UploadBody> {
  if (size <= SMALL) {
    const data = await readAll(source)
    if (data.length !== size) throw new BackendError('invalid-argument', `Expected ${size} bytes, got ${data.length}`)
    return memoryBody(s, data, options)
  }
  const required = options.required ?? storedChecksum(s)
  const usable = usableChecksum(options)
  // Compatible stores do not verify every checksum, so their ETag is compared in any case.
  const meter = new ChecksumStream(usable?.algorithm === 'md5' || (usable && s.aws) ? undefined : required ?? 'md5', size)
  const request: Partial<S3Request> = {
    once: true, contentLength: size, expectContinue: s.options.getBoolean('s3.upload.expect-continue', true),
    body: () => {
      source.once('error', e => meter.destroy(e))
      meter.once('close', () => { if (!source.readableEnded) source.destroy() })
      return source.pipe(meter)
    },
  }
  if (usable?.algorithm === 'sha256') request.payloadHash = usable.hash
  if (usable && (s.aws || usable.algorithm === 'md5')) request.headers = checksumHeader(usable)
  if (!usable && required) {
    request.headers = announce(required)
    request.trailer = { name: 'x-amz-checksum-' + required, valueLength: encodedLength(required), value: () => hexToBase64(meter.checksum!.hash) }
  }
  return { request, sent: () => usable ?? meter.checksum, md5: () => [usable, meter.checksum].find(c => c?.algorithm === 'md5') }
}

/** The ETag tells what the server has received. */
export function verifyReceived(path: string, response: HttpResponse, sent: Checksum | undefined): void {
  const received = md5FromEtag(unquote(response.header('etag')))
  if (sent && received && etagIsMd5(response) && received.hash !== sent.hash) throw new BackendError('checksum-mismatch', undefined, { path })
}

/** Runs an upload; its source is released when it fails or is canceled, even while waiting for data. */
export async function consuming<T>(source: Readable, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  const cancel = () => { source.destroy(new BackendError('canceled')) }
  source.on('error', () => { /* reported by whoever reads the source */ })
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    throwIfAborted(signal)
    return await run()
  } catch (e) {
    source.destroy()
    throw signal?.aborted ? new BackendError('canceled') : toBackendError(e)
  } finally { signal?.removeEventListener('abort', cancel) }
}

export function write(s: S3Session, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const { size, signal } = options
  return consuming(source, signal, async () => {
    if (options.append) throw new BackendError('unsupported', 'S3 cannot append to files')
    if (size === undefined || size > s.options.getNumber('s3.upload.put.limit', MAX_PUT_SIZE)) return await uploadStream(s, file, source, options)
    const id = objectOf(file)
    const headers = uploadHeaders(s, file.path, options)
    const body = await uploadBody(s, source, size, options)
    const response = await s.send({ method: 'PUT', ...id, accelerate: true, ...body.request, headers: { ...headers, ...body.request.headers }, ...(signal && { signal }) })
    verifyReceived(file.path, response, body.md5())
    return written(file, size, options, response, body.sent(), unquote(response.header('etag')))
  })
}

/** Result of an upload from the headers of the last answer. */
export function written(file: PathRef, size: number | undefined, options: WriteAttributes, response: HttpResponse, checksum: Checksum | undefined, etag: string | undefined): WriteResult {
  const version = response.header('x-amz-version-id')
  const modified = options.modified ?? Date.parse(response.header('date') ?? '')
  return {
    ref: { path: file.path, type: 'file' },
    attributes: {
      ...(size !== undefined && { size }), ...(Number.isFinite(modified) && { modified }), ...(etag && { etag }), ...(checksum && { checksum }),
      ...(options.contentType && { contentType: options.contentType }), ...(options.storageClass && { storageClass: options.storageClass }),
      ...(version && version !== 'null' && { custom: { 's3.version': version } }),
    },
  }
}

// ---- folders

export async function mkdir(s: S3Session, directory: PathRef, options: MkdirOptions = {}): Promise<RemoteItem> {
  const { signal } = options
  if (isRoot(directory)) throw new BackendError('conflict', undefined, { path: directory.path })
  if (isBucket(directory)) return createBucket(s, directory, options)
  const id = objectOf({ ...directory, type: 'directory' })
  if (await prefixExists(s, id.bucket, id.key, signal)) throw new BackendError('conflict', 'The folder exists already', { path: directory.path })
  const headers = uploadHeaders(s, directory.path, { contentType: FOLDER_TYPE, ...(options.storageClass && { storageClass: options.storageClass }) })
  await s.send({ method: 'PUT', ...id, headers: { ...headers, 'content-md5': '1B2M2Y8AsgTpgAmY7PhCfg==' }, body: new Uint8Array(0), ...(signal && { signal }) })
  return makeItem(directory.path, 'directory', { modified: Date.now(), contentType: FOLDER_TYPE })
}

export async function touch(s: S3Session, file: PathRef, options: WriteAttributes & OpOptions = {}): Promise<RemoteItem> {
  const { ref, attributes } = await write(s, file, emptyStream(), { ...options, size: 0 })
  return makeItem(ref.path, 'file', attributes)
}

/** Checksum the server stored for the content. */
export async function checksum(s: S3Session, file: PathRef, algorithm?: string, options: OpOptions = {}): Promise<Checksum | undefined> {
  const response = await head(s, objectOf(file), { version: file, checksums: true, ...(options.signal && { signal: options.signal }) })
  const md5 = etagIsMd5(response) ? md5FromEtag(unquote(response.header('etag'))) : undefined
  if (algorithm === 'md5') return md5
  const stored = checksumFrom(a => algorithm === undefined || a === algorithm ? response.header('x-amz-checksum-' + a) : undefined, response.header('x-amz-checksum-type'))
  return stored ?? (algorithm === undefined ? md5 : undefined)
}