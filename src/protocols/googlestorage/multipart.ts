import { Readable } from 'node:stream'
import type { MultipartFeature, MultipartUpload, OpOptions, PartOptions, PathRef, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { buildXml, childrenOf, textOf } from '../../core/net/xml.ts'
import { createHasher } from '../../core/util/checksum.ts'
import { encodeRfc3986 } from '../../core/util/paths.ts'
import { toAccessControls, xmlAcl } from './acl.ts'
import { locateObject, objectUrl, withSignal, xmlUrl } from './api.ts'
import type { StorageApi } from './api.ts'
import { reasonOf } from './errors.ts'
import { HEADER_NAMES, objectItem, propertyOf, toBase64 } from './items.ts'
import { getObject } from './list.ts'
import { checksumFields, hashHeader, uploadSettings } from './upload.ts'
import { OBJECT_FIELDS } from './types.ts'
import type { ObjectResource, ObjectSettings } from './types.ts'

/**
 * Uploads in parallel parts use the multipart uploads of the XML API. Resumable sessions of the JSON API accept data in
 * order only, and composing temporary objects would leave them behind after a failure.
 */
const MIB = 1024 * 1024
const MAX_PARTS = 10_000
const MIN_PART_SIZE = 5 * MIB
/** Assembling the parts can take several minutes according to the documentation. */
const COMPLETE_TIMEOUT = 600_000

/** Custom metadata as header: names are case-insensitive there, and only ASCII is transferred reliably. */
const fitsHeader = ([name, value]: [string, string]): boolean => /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) && /^[!-~]([ -~]*[!-~])?$/.test(value)

interface Prepared { headers: Record<string, string>; patch: ObjectSettings }
/** What cannot be sent as header is applied to the finished object. */
function prepare(settings: ObjectSettings): Prepared {
  const headers: Record<string, string> = {}
  const patch: ObjectSettings = {}
  for (const name of HEADER_NAMES) {
    const value = settings[propertyOf(name)]
    if (!value) continue
    if (fitsHeader(['x', value])) headers[name.toLowerCase()] = value
    else patch[propertyOf(name)] = value
  }
  if (settings.storageClass) headers['x-goog-storage-class'] = settings.storageClass
  if (settings.customTime) headers['x-goog-custom-time'] = settings.customTime
  const metadata = Object.entries(settings.metadata ?? {})
  if (metadata.every(fitsHeader)) for (const [name, value] of metadata) headers[`x-goog-meta-${name}`] = value
  else patch.metadata = settings.metadata!
  return { headers, patch }
}

async function create(api: StorageApi, file: PathRef, options: WriteOptions): Promise<MultipartUpload> {
  const target = locateObject(file)
  const { settings, acl } = uploadSettings(api, file, options)
  const { headers, patch } = prepare(settings)
  if (acl && !acl.canned && acl.entries.length) patch.acl = toAccessControls(acl)
  const start = (extra: Record<string, string>) => api.request({ method: 'POST', url: `${xmlUrl(target)}?uploads`, headers: { ...headers, ...extra }, buckets: [target.bucket], xml: true, ...withSignal(options.signal) })
  const response = acl?.canned ? await api.withAcl(target.bucket, () => start({ 'x-goog-acl': xmlAcl(acl.canned!) }), () => start({})) : await start({})
  const id = textOf(await response.xml(), 'UploadId')
  if (!id) throw new BackendError('interoperability', 'The server did not return an upload ID')
  return { id, file: { path: file.path, type: 'file' }, createdAt: Date.now(), ...(Object.keys(patch).length && { state: { patch: JSON.stringify(patch) } }) }
}

async function uploadPart(api: StorageApi, upload: MultipartUpload, number: number, source: Readable, part: PartOptions): Promise<UploadedPart> {
  const target = locateObject(upload.file)
  source.on('error', () => undefined)
  const hasher = createHasher('crc32c')
  const content = async function* () {
    let size = 0
    for await (const chunk of source as AsyncIterable<Buffer>) { hasher.update(chunk); size += chunk.length; yield chunk }
    if (size !== part.size) throw new BackendError('interoperability', `The file changed during the upload: expected ${part.size} bytes, got ${size}`)
  }
  try {
    const response = await api.send({
      method: 'PUT', url: xmlUrl(target), query: { partNumber: number, uploadId: upload.id }, buckets: [target.bucket], xml: true,
      headers: { 'x-goog-hash': hashHeader(checksumFields(part.checksum)) || undefined },
      body: Readable.from(content(), { objectMode: false }), contentLength: part.size, ...withSignal(part.signal),
    })
    const etag = response.header('etag')
    if (!etag) throw new BackendError('interoperability', 'The server did not confirm the uploaded part')
    const hash = hasher.digest()
    const stored = /crc32c=([A-Za-z0-9+/=]+)/.exec(response.header('x-goog-hash') ?? '')?.[1]
    if (stored && stored !== toBase64(hash)) throw new BackendError('checksum-mismatch', `Part ${number} was damaged during the upload`)
    return { number, size: part.size, etag, checksum: { algorithm: 'crc32c', hash } }
  } catch (e) {
    const error = toBackendError(e)
    if (error.status !== 401) throw error
    // The content cannot be sent again from here. The transfer repeats the part with a new token.
    await api.tokens.renew()
    throw new BackendError('expired-token', error.message, { status: 401, cause: e })
  } finally {
    source.destroy()
  }
}

async function listParts(api: StorageApi, upload: MultipartUpload, { signal }: OpOptions = {}): Promise<UploadedPart[]> {
  const target = locateObject(upload.file)
  const parts: UploadedPart[] = []
  let marker: string | undefined
  do {
    const response = await api.request({ url: xmlUrl(target), query: { uploadId: upload.id, 'part-number-marker': marker }, buckets: [target.bucket], xml: true, ...withSignal(signal) })
    const root = await response.xml()
    for (const p of childrenOf(root, 'Part')) {
      const etag = textOf(p, 'ETag')
      parts.push({ number: Number(textOf(p, 'PartNumber')), size: Number(textOf(p, 'Size')), ...(etag && { etag }) })
    }
    marker = textOf(root, 'IsTruncated') === 'true' ? textOf(root, 'NextPartNumberMarker') : undefined
  } while (marker)
  return parts
}

async function pending(api: StorageApi, file: PathRef, { signal }: OpOptions = {}): Promise<MultipartUpload[]> {
  const { bucket, key } = locateObject(file)
  const uploads: MultipartUpload[] = []
  let markers: { 'key-marker'?: string | undefined; 'upload-id-marker'?: string | undefined } | undefined = {}
  while (markers) {
    const response = await api.request({ url: `/${encodeRfc3986(bucket)}?uploads`, query: { prefix: key, ...markers }, buckets: [bucket], xml: true, ...withSignal(signal) })
    const root = await response.xml()
    const page = childrenOf(root, 'Upload')
    for (const u of page) {
      const id = textOf(u, 'UploadId')
      const createdAt = Date.parse(textOf(u, 'Initiated') ?? '')
      if (id && textOf(u, 'Key') === key) uploads.push({ id, file: { path: file.path, type: 'file' }, ...(createdAt && { createdAt }) })
    }
    // Uploads are sorted by name, and with this prefix the exact name comes first.
    const more = textOf(root, 'IsTruncated') === 'true' && page.every(u => textOf(u, 'Key') === key)
    markers = more ? { 'key-marker': textOf(root, 'NextKeyMarker'), 'upload-id-marker': textOf(root, 'NextUploadIdMarker') } : undefined
  }
  return uploads.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
}

async function complete(api: StorageApi, upload: MultipartUpload, parts: UploadedPart[], { signal }: OpOptions = {}): Promise<WriteResult> {
  const target = locateObject(upload.file)
  const ordered = [...parts].sort((a, b) => a.number - b.number)
  try {
    const response = await api.request({
      method: 'POST', url: xmlUrl(target), query: { uploadId: upload.id }, buckets: [target.bucket], xml: true, timeout: COMPLETE_TIMEOUT, ...withSignal(signal),
      headers: { 'content-type': 'application/xml' }, body: buildXml({ CompleteMultipartUpload: { Part: ordered.map(p => ({ PartNumber: p.number, ETag: p.etag })) } }),
    })
    const root = await response.xml()
    // Failures while the parts are assembled are reported after the status line was sent.
    if (root.name === 'Error') throw new BackendError('retriable', textOf(root, 'Message') ?? 'The server could not assemble the parts')
  } catch (e) {
    if (reasonOf(e) !== 'NoSuchUpload' || !(await isStored(api, upload, ordered, signal))) throw e
  }
  const patch = upload.state?.patch
  let object: ObjectResource | undefined
  if (patch) {
    const { acl, ...settings } = JSON.parse(patch) as ObjectSettings
    const send = (json: ObjectSettings) => api.json<ObjectResource>({ method: 'PATCH', url: objectUrl(target), query: { fields: OBJECT_FIELDS }, json, buckets: [target.bucket], ...withSignal(signal) })
    object = acl ? await api.withAcl(target.bucket, () => send({ ...settings, acl }), () => send(settings)) : await send(settings)
  }
  object ??= await getObject(api, target.bucket, target.key, undefined, signal)
  return { ref: { path: upload.file.path, type: 'file' }, attributes: objectItem(target.bucket, object).attributes }
}

/** True when an earlier request completed the upload, but its answer got lost. */
async function isStored(api: StorageApi, upload: MultipartUpload, parts: UploadedPart[], signal?: AbortSignal): Promise<boolean> {
  const { bucket, key } = locateObject(upload.file)
  const object = await getObject(api, bucket, key, undefined, signal).catch(() => undefined)
  return object !== undefined && !object.md5Hash && Number(object.size) === parts.reduce((sum, p) => sum + p.size, 0)
    && upload.createdAt !== undefined && Date.parse(object.timeCreated ?? '') > upload.createdAt - 60_000
}

async function abort(api: StorageApi, upload: MultipartUpload, { signal }: OpOptions = {}): Promise<void> {
  const target = locateObject(upload.file)
  await api.send({ method: 'DELETE', url: xmlUrl(target), query: { uploadId: upload.id }, buckets: [target.bucket], xml: true, allow: [404], ...withSignal(signal) })
}

export function multipartFeature(api: StorageApi): MultipartFeature {
  const { options } = api.context
  const preferred = Math.max(MIN_PART_SIZE, options.getNumber('googlestorage.upload.multipart.size', 10 * MIB))
  return {
    threshold: Math.max(MIN_PART_SIZE, options.getNumber('googlestorage.upload.multipart.threshold', 100 * MIB)),
    minPartSize: MIN_PART_SIZE, maxParts: MAX_PARTS, parallel: true,
    partSize: size => Math.max(preferred, Math.ceil(size / MAX_PARTS / MIB) * MIB),
    create: (file, o) => create(api, file, o),
    pending: (file, o) => pending(api, file, o),
    uploadPart: (upload, number, source, part) => uploadPart(api, upload, number, source, part),
    listParts: (upload, o) => listParts(api, upload, o),
    complete: (upload, parts, o) => complete(api, upload, parts, o),
    abort: (upload, o) => abort(api, upload, o),
  }
}
