import type { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import type { Checksum, MultipartFeature, MultipartUpload, OpOptions, PartOptions, PathRef, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { childrenOf, escapeXml, textOf } from '../../core/net/xml.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { retry, throwIfAborted } from '../../core/util/async.ts'
import { chunked } from '../../core/util/streams.ts'
import { asS3Checksum, checksumFrom, hexToBase64, md5FromEtag, unquote } from './checksum.ts'
import type { S3Checksum } from './checksum.ts'
import { hasCode } from './errors.ts'
import { consuming, head, MAX_PUT_SIZE, memoryBody, storedChecksum, uploadBody, verifyReceived, written } from './files.ts'
import type { UploadBody } from './files.ts'
import { pendingUploads } from './listing.ts'
import { etagIsMd5, LONG_TIMEOUT, objectOf, uploadHeaders } from './objects.ts'
import type { S3Session } from './session.ts'
import type { S3Request } from './types.ts'

const MIN_PART = 5 * 1024 * 1024
const MIB = 1024 * 1024
/** Cloudflare R2, MEGA S4 and Outscale document that all parts but the last must have the same size. */
const EQUAL_PARTS = /\.(r2\.cloudflarestorage\.com|s4\.mega\.io|outscale\.com)$/

const equalParts = (s: S3Session): boolean => EQUAL_PARTS.test(s.endpoint.hostname)

function maxParts(s: S3Session): number {
  // Scaleway documents a lower limit than the 10,000 parts of Amazon.
  return s.options.getNumber('s3.upload.multipart.parts', s.endpoint.hostname.endsWith('.scw.cloud') ? 1000 : 10_000)
}
function partSize(s: S3Session, size: number): number {
  const needed = Math.ceil(size / maxParts(s) / MIB) * MIB
  if (needed > MAX_PUT_SIZE) throw new BackendError('invalid-argument', 'The file is larger than the server accepts')
  return Math.max(MIN_PART, s.options.getNumber('s3.upload.multipart.size', 10 * MIB), needed)
}

export async function createUpload(s: S3Session, file: PathRef, options: WriteOptions): Promise<MultipartUpload> {
  // Reports files that are too large before anything is sent.
  partSize(s, options.size ?? 0)
  return startUpload(s, file, uploadHeaders(s, file.path, options), storedChecksum(s), options)
}

/** `checksum` is the algorithm every part has to come with. */
export function startUpload(s: S3Session, file: PathRef, headers: Record<string, string>, checksum: S3Checksum | undefined, { signal }: OpOptions): Promise<MultipartUpload> {
  // One checksum of the whole object can be verified after a download, one of all part checksums cannot.
  const checksums = checksum ? { 'x-amz-checksum-algorithm': checksum.toUpperCase(), ...(checksum.startsWith('crc') && { 'x-amz-checksum-type': 'FULL_OBJECT' }) } : {}
  const open = async (): Promise<MultipartUpload> => {
    const { root, response } = await s.document({ method: 'POST', ...objectOf(file), query: { uploads: '' }, headers: { ...headers, ...checksums }, retries: 0 })
    const id = textOf(root, 'UploadId')
    if (!id) throw new BackendError('interoperability', 'Server did not return an upload id', { path: file.path })
    const time = Date.parse(response.header('date') ?? '')
    const state = { ...(checksum && { checksum }), ...(!etagIsMd5(response) && { encrypted: 'true' }) }
    // The clock of the server, because the date is compared with that of the finished file.
    return { id, file: { path: file.path, type: file.type }, createdAt: Number.isFinite(time) ? time : s.now().getTime(), ...(Object.keys(state).length > 0 && { state }) }
  }
  return retry(async () => {
    // Neither a login nor the search for the bucket has to go on after a cancellation.
    await s.credentials?.get(signal)
    await s.bucketRegion(objectOf(file).bucket, signal)
    throwIfAborted(signal)
    const opening = open()
    try { return await untilAborted(opening, signal) } catch (e) {
      // Canceled in this moment, the upload exists although its id has not arrived yet. It would stay and cost money.
      if (signal?.aborted) s.cleanUp(opening.then(upload => discardUpload(s, upload))).catch(() => {})
      throw e
    }
  }, { retries: s.options.getNumber('connection.retry', 1), delay: 500, ...(signal && { signal }) })
}

function requiredChecksum(upload: MultipartUpload): { required?: S3Checksum } {
  const required = asS3Checksum(upload.state?.checksum)
  return required ? { required } : {}
}
function uploadPart(s: S3Session, upload: MultipartUpload, number: number, source: Readable, part: PartOptions): Promise<UploadedPart> {
  return consuming(source, part.signal, async () => sendPart(s, upload, number, part.size, await uploadBody(s, source, part.size, { ...part, ...requiredChecksum(upload) }), part))
}
async function sendPart(s: S3Session, upload: MultipartUpload, number: number, size: number, body: UploadBody, { signal }: OpOptions): Promise<UploadedPart> {
  const response = await s.send({ method: 'PUT', ...objectOf(upload.file), query: { partNumber: number, uploadId: upload.id }, accelerate: true, ...body.request, ...(signal && { signal }) })
  const checksum = body.sent()
  verifyReceived(upload.file.path, response, body.md5())
  const etag = unquote(response.header('etag'))
  return { number, size, ...(etag && { etag }), ...(checksum && { checksum }) }
}

async function listParts(s: S3Session, upload: MultipartUpload, options: OpOptions = {}): Promise<UploadedPart[]> {
  const parts: UploadedPart[] = []
  let marker: string | undefined
  for (;;) {
    const root = await s.xml({ ...objectOf(upload.file), query: { uploadId: upload.id, 'part-number-marker': marker }, ...(options.signal && { signal: options.signal }) })
    for (const node of childrenOf(root, 'Part')) {
      const etag = unquote(textOf(node, 'ETag'))
      // Without a checksum nobody could tell the parts of another version of the file. A wrong one only starts the upload anew.
      const checksum = checksumFrom(a => textOf(node, 'Checksum' + a.toUpperCase())) ?? (upload.state?.encrypted ? undefined : md5FromEtag(etag))
      parts.push({ number: Number(textOf(node, 'PartNumber')), size: Number(textOf(node, 'Size')), ...(etag && { etag }), ...(checksum && { checksum }) })
    }
    const next = textOf(root, 'NextPartNumberMarker')
    if (textOf(root, 'IsTruncated') !== 'true' || !next || next === marker) return parts
    marker = next
  }
}

/** ETag that S3 gives to a file whose parts have these ETags; undefined when they are no MD5 checksums. */
function combinedEtag(parts: UploadedPart[]): string | undefined {
  const hash = createHash('md5')
  for (const { etag } of parts) { const md5 = md5FromEtag(etag); if (!md5) return undefined; hash.update(Buffer.from(md5.hash, 'hex')) }
  return `${hash.digest('hex')}-${parts.length}`
}

/** The object that `upload` has become. An older file with the same name may have the same size and number of parts. */
async function findCompleted(s: S3Session, upload: MultipartUpload, parts: UploadedPart[], size: number, options: OpOptions): Promise<HttpResponse | undefined> {
  const found = await head(s, objectOf(upload.file), options).catch(() => undefined)
  const etag = unquote(found?.header('etag'))
  if (!found || !etag || Number(found.header('content-length')) !== size) return undefined
  if (etag === combinedEtag(parts)) return found
  const created = Date.parse(found.header('last-modified') ?? '')
  // S3 dates the object back to the begin of the upload, cut to seconds.
  return etag.endsWith('-' + parts.length) && upload.createdAt !== undefined && created + 5000 > upload.createdAt ? found : undefined
}

export async function completeUpload(s: S3Session, upload: MultipartUpload, parts: UploadedPart[], options: OpOptions = {}): Promise<WriteResult> {
  const algorithm = upload.state?.checksum
  const sorted = [...parts].sort((a, b) => a.number - b.number)
  const body = '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' + sorted.map(p => {
    const name = p.checksum && p.checksum.algorithm === algorithm ? 'Checksum' + algorithm!.toUpperCase() : undefined
    return `<Part><PartNumber>${p.number}</PartNumber><ETag>"${escapeXml(p.etag ?? '')}"</ETag>${name ? `<${name}>${hexToBase64(p.checksum!.hash)}</${name}>` : ''}</Part>`
  }).join('') + '</CompleteMultipartUpload>'
  const size = parts.reduce((sum, p) => sum + p.size, 0)
  const request: S3Request = {
    method: 'POST', ...objectOf(upload.file), query: { uploadId: upload.id }, body, timeout: LONG_TIMEOUT,
    headers: { 'content-type': 'application/xml', ...(s.aws && !s.legacySignature && { 'x-amz-mp-object-size': size }) }, ...(options.signal && { signal: options.signal }),
  }
  let response: HttpResponse
  let etag: string | undefined
  let checksum: Checksum | undefined
  try {
    const answer = await s.document(request)
    response = answer.response
    etag = unquote(textOf(answer.root, 'ETag'))
    checksum = checksumFrom(a => textOf(answer.root, 'Checksum' + a.toUpperCase()), textOf(answer.root, 'ChecksumType'))
  } catch (e) {
    // The first attempt may have succeeded although its answer got lost.
    const found = hasCode(e, 'NoSuchUpload') ? await findCompleted(s, upload, sorted, size, options) : undefined
    if (!found) throw e
    response = found
    etag = unquote(found.header('etag'))
  }
  return written(upload.file, size, {}, response, checksum, etag)
}

export async function abortUpload(s: S3Session, upload: MultipartUpload, options: OpOptions = {}): Promise<void> {
  try {
    await s.cleanUp(s.send({ method: 'DELETE', ...objectOf(upload.file), query: { uploadId: upload.id }, ...(options.signal && { signal: options.signal }) }))
  } catch (e) { if (!hasCode(e, 'NoSuchUpload')) throw e }
}

async function pending(s: S3Session, file: PathRef, options: OpOptions = {}): Promise<MultipartUpload[]> {
  const { bucket, key } = objectOf(file)
  const uploads = await pendingUploads(s, { bucket, prefix: key, ...(options.signal && { signal: options.signal }) })
  return uploads.filter(u => u.key === key).sort((a, b) => (b.initiated ?? 0) - (a.initiated ?? 0)).map(u => {
    const algorithm = asS3Checksum(u.algorithm)
    return { id: u.id, file: { path: file.path, type: 'file' }, ...(u.initiated !== undefined && { createdAt: u.initiated }), ...(algorithm && { state: { checksum: algorithm } }) }
  })
}

/** Removes an upload after a failure or cancellation, without the signal of the operation. */
export async function discardUpload(s: S3Session, upload: MultipartUpload): Promise<void> {
  await abortUpload(s, upload, { signal: AbortSignal.timeout(15_000) }).catch(() => s.context.log.warn('Cannot remove an incomplete upload', { path: upload.file.path }))
}

/** Uploads a stream of unknown or excessive size; keeps one part in memory. */
export async function uploadStream(s: S3Session, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const size = options.size === undefined ? partSize(s, 0) : partSize(s, options.size)
  let upload: MultipartUpload | undefined
  const parts: UploadedPart[] = []
  let total = 0
  // The size of ten thousand equal parts limits a stream of unknown length, so later parts get larger where that is possible.
  const growing = options.size === undefined && !equalParts(s)
  const pieces = () => growing ? 2 ** Math.floor(parts.length / Math.ceil(maxParts(s) / 10)) : 1
  let waiting: Buffer[] = []
  const send = async () => {
    if (parts.length === maxParts(s)) throw new BackendError('invalid-argument', 'The file is too large for an upload of unknown size', { path: file.path })
    const data = Buffer.concat(waiting)
    waiting = []
    parts.push(await sendPart(s, upload!, parts.length + 1, data.length, memoryBody(s, data, requiredChecksum(upload!)), options))
    total += data.length
  }
  try {
    upload = await createUpload(s, file, options)
    for await (const data of chunked(source, size)) {
      waiting.push(data)
      if (waiting.length >= pieces()) await send()
    }
    // Completing an upload needs at least one part, which may be empty.
    if (waiting.length || !parts.length) await send()
    if (options.size !== undefined && total !== options.size) throw new BackendError('invalid-argument', `Expected ${options.size} bytes, got ${total}`)
    const { ref, attributes } = await completeUpload(s, upload, parts, options)
    return { ref, attributes: { ...attributes, ...(options.modified !== undefined && { modified: options.modified }) } }
  } catch (e) {
    if (upload) await discardUpload(s, upload)
    throw e
  }
}

export function multipartFeature(s: S3Session): MultipartFeature {
  return {
    threshold: Math.max(MIN_PART, s.options.getNumber('s3.upload.multipart.threshold', 100 * MIB)),
    minPartSize: MIN_PART, maxParts: maxParts(s), parallel: true,
    partSize: size => partSize(s, size),
    ...(equalParts(s) && { partMultiple: 'equal' as const }),
    create: (file, options) => createUpload(s, file, options),
    pending: (file, options) => pending(s, file, options),
    uploadPart: (upload, number, source, part) => uploadPart(s, upload, number, source, part),
    listParts: (upload, options) => listParts(s, upload, options),
    complete: (upload, parts, options) => completeUpload(s, upload, parts, options),
    abort: (upload, options) => abortUpload(s, upload, options),
  }
}
