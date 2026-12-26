import type { Readable } from 'node:stream'
import type { MultipartFeature, MultipartUpload, OpOptions, PartOptions, PathRef, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { childrenOf, escapeXml, textOf } from '../../core/net/xml.ts'
import { bufferStream, chunked } from '../../core/util/streams.ts'
import { asS3Checksum, checksumFrom, hexToBase64, unquote } from './checksum.ts'
import type { S3Checksum } from './checksum.ts'
import { hasCode } from './errors.ts'
import { consuming, head, storedChecksum, uploadBody, verifyReceived, written } from './files.ts'
import { pendingUploads } from './listing.ts'
import { LONG_TIMEOUT, objectOf, uploadHeaders } from './objects.ts'
import type { S3Session } from './session.ts'
import type { S3Request } from './types.ts'

const MIN_PART = 5 * 1024 * 1024
const MIB = 1024 * 1024
/** Cloudflare R2, MEGA S4 and Outscale document that all parts but the last must have the same size. */
const EQUAL_PARTS = /\.(r2\.cloudflarestorage\.com|s4\.mega\.io|outscale\.com)$/

function maxParts(s: S3Session): number {
  // Scaleway documents a lower limit than the 10,000 parts of Amazon.
  return s.options.getNumber('s3.upload.multipart.parts', s.endpoint.hostname.endsWith('.scw.cloud') ? 1000 : 10_000)
}
function partSize(s: S3Session, size: number): number {
  const needed = Math.ceil(size / maxParts(s) / MIB) * MIB
  return Math.max(MIN_PART, s.options.getNumber('s3.upload.multipart.size', 10 * MIB), needed)
}

export async function createUpload(s: S3Session, file: PathRef, options: WriteOptions): Promise<MultipartUpload> {
  return startUpload(s, file, uploadHeaders(s, file.path, options), storedChecksum(s), options)
}

/** `checksum` is the algorithm every part has to come with. */
export async function startUpload(s: S3Session, file: PathRef, headers: Record<string, string>, checksum: S3Checksum | undefined, options: OpOptions): Promise<MultipartUpload> {
  // One checksum of the whole object can be verified after a download, one of all part checksums cannot.
  const checksums = checksum ? { 'x-amz-checksum-algorithm': checksum.toUpperCase(), ...(checksum.startsWith('crc') && { 'x-amz-checksum-type': 'FULL_OBJECT' }) } : {}
  const root = await s.xml({ method: 'POST', ...objectOf(file), query: { uploads: '' }, headers: { ...headers, ...checksums }, ...(options.signal && { signal: options.signal }) })
  const id = textOf(root, 'UploadId')
  if (!id) throw new BackendError('interoperability', 'Server did not return an upload id', { path: file.path })
  return { id, file: { path: file.path, type: file.type }, createdAt: Date.now(), ...(checksum && { state: { checksum } }) }
}

function uploadPart(s: S3Session, upload: MultipartUpload, number: number, source: Readable, part: PartOptions): Promise<UploadedPart> {
  const { signal } = part
  return consuming(source, signal, async () => {
    const required = asS3Checksum(upload.state?.checksum)
    const body = await uploadBody(s, source, part.size, { ...part, ...(required && { required }) })
    const response = await s.send({ method: 'PUT', ...objectOf(upload.file), query: { partNumber: number, uploadId: upload.id }, accelerate: true, ...body.request, ...(signal && { signal }) })
    const checksum = body.sent()
    verifyReceived(s, upload.file.path, response, checksum)
    const etag = unquote(response.header('etag'))
    return { number, size: part.size, ...(etag && { etag }), ...(checksum && { checksum }) }
  })
}

async function listParts(s: S3Session, upload: MultipartUpload, options: OpOptions = {}): Promise<UploadedPart[]> {
  const parts: UploadedPart[] = []
  let marker: string | undefined
  for (;;) {
    const root = await s.xml({ ...objectOf(upload.file), query: { uploadId: upload.id, 'part-number-marker': marker }, ...(options.signal && { signal: options.signal }) })
    for (const node of childrenOf(root, 'Part')) {
      const etag = unquote(textOf(node, 'ETag'))
      const checksum = checksumFrom(a => textOf(node, 'Checksum' + a.toUpperCase()))
      parts.push({ number: Number(textOf(node, 'PartNumber')), size: Number(textOf(node, 'Size')), ...(etag && { etag }), ...(checksum && { checksum }) })
    }
    const next = textOf(root, 'NextPartNumberMarker')
    if (textOf(root, 'IsTruncated') !== 'true' || !next || next === marker) return parts
    marker = next
  }
}

export async function completeUpload(s: S3Session, upload: MultipartUpload, parts: UploadedPart[], options: OpOptions = {}): Promise<WriteResult> {
  const algorithm = upload.state?.checksum
  const sorted = [...parts].sort((a, b) => a.number - b.number)
  const body = '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' + sorted.map(p => {
    const name = p.checksum && p.checksum.algorithm === algorithm ? 'Checksum' + algorithm!.toUpperCase() : undefined
    return `<Part><PartNumber>${p.number}</PartNumber><ETag>"${escapeXml(p.etag ?? '')}"</ETag>${name ? `<${name}>${hexToBase64(p.checksum!.hash)}</${name}>` : ''}</Part>`
  }).join('') + '</CompleteMultipartUpload>'
  const id = objectOf(upload.file)
  const size = parts.reduce((sum, p) => sum + p.size, 0)
  const request: S3Request = {
    method: 'POST', ...id, query: { uploadId: upload.id }, body, timeout: LONG_TIMEOUT,
    headers: { 'content-type': 'application/xml', ...(s.aws && !s.legacySignature && { 'x-amz-mp-object-size': size }) }, ...(options.signal && { signal: options.signal }),
  }
  let response: HttpResponse
  let etag: string | undefined
  try {
    const answer = await s.document(request)
    response = answer.response
    etag = unquote(textOf(answer.root, 'ETag'))
  } catch (e) {
    // The first attempt may have succeeded although its answer got lost.
    if (!hasCode(e, 'NoSuchUpload')) throw e
    const found = await head(s, id, options).catch(() => undefined)
    etag = unquote(found?.header('etag'))
    if (!found || !etag?.endsWith('-' + sorted.length) || Number(found.header('content-length')) !== size) throw e
    response = found
  }
  return written(upload.file, size, {}, response, undefined, etag)
}

export async function abortUpload(s: S3Session, upload: MultipartUpload, options: OpOptions = {}): Promise<void> {
  try {
    await s.send({ method: 'DELETE', ...objectOf(upload.file), query: { uploadId: upload.id }, ...(options.signal && { signal: options.signal }) })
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

/** Uploads a stream of unknown or excessive size; keeps one part in memory. */
export async function uploadStream(s: S3Session, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const size = options.size === undefined ? partSize(s, 0) : partSize(s, options.size)
  let upload: MultipartUpload | undefined
  const parts: UploadedPart[] = []
  let total = 0
  try {
    upload = await createUpload(s, file, options)
    for await (const data of chunked(source, size)) {
      if (parts.length === maxParts(s)) throw new BackendError('invalid-argument', 'The file is too large for an upload of unknown size', { path: file.path })
      parts.push(await uploadPart(s, upload, parts.length + 1, bufferStream(data), { offset: total, size: data.length, ...(options.signal && { signal: options.signal }) }))
      total += data.length
    }
    if (options.size !== undefined && total !== options.size) throw new BackendError('invalid-argument', `Expected ${options.size} bytes, got ${total}`)
    // Completing an upload needs at least one part, which may be empty.
    if (!parts.length) parts.push(await uploadPart(s, upload, 1, bufferStream(new Uint8Array(0)), { offset: 0, size: 0, ...(options.signal && { signal: options.signal }) }))
    const { ref, attributes } = await completeUpload(s, upload, parts, options)
    return { ref, attributes: { ...attributes, ...(options.modified !== undefined && { modified: options.modified }) } }
  } catch (e) {
    if (upload) await abortUpload(s, upload).catch(() => s.context.log.warn('Cannot remove the incomplete upload', { path: file.path }))
    throw e
  }
}

export function multipartFeature(s: S3Session): MultipartFeature {
  return {
    threshold: Math.max(MIN_PART, s.options.getNumber('s3.upload.multipart.threshold', 100 * MIB)),
    minPartSize: MIN_PART, maxParts: maxParts(s), parallel: true,
    partSize: size => partSize(s, size),
    ...(EQUAL_PARTS.test(s.endpoint.hostname) && { partMultiple: 'equal' as const }),
    create: (file, options) => createUpload(s, file, options),
    pending: (file, options) => pending(s, file, options),
    uploadPart: (upload, number, source, part) => uploadPart(s, upload, number, source, part),
    listParts: (upload, options) => listParts(s, upload, options),
    complete: (upload, parts, options) => completeUpload(s, upload, parts, options),
    abort: (upload, options) => abortUpload(s, upload, options),
  }
}
