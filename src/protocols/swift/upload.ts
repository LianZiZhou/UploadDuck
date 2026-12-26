import { createHash } from 'node:crypto'
import type { Readable } from 'node:stream'
import type { ItemAttributes, MultipartFeature, MultipartUpload, PathRef, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HeaderMap, HttpResponse } from '../../core/net/http.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { metadataHeaders, parseDefaults, unquote } from './headers.ts'
import { createSegmentsContainer, discardSegments, existingRows, inspectObject, PARALLEL, putManifest, readManifest, removeObjects, segmentName, segmentPrefix, segmentsContainer, staleSegments, uncertain } from './segments.ts'
import type { ObjectPlace, SwiftStore } from './store.ts'
import { connect, Splitter, unreadBody, VerifyingStream } from './streams.ts'

const MIB = 1024 ** 2
/** Streams of unknown length up to this size are sent as ordinary object. */
const PEEK = 4 * MIB
/** Object next to the segments that marks an unfinished upload and keeps what is needed to complete it. */
const MARKER = 'upload.json'

function uploadHeaders(store: SwiftStore, options: WriteOptions): Record<string, string> {
  const defaults = metadataHeaders('Object', parseDefaults(store.options.getString('openstack.metadata.default', ''))), own = metadataHeaders('Object', options.metadata)
  const replaced = new Set(Object.keys(own).map(k => k.toLowerCase()))
  return { ...Object.fromEntries(Object.entries(defaults).filter(([k]) => !replaced.has(k.toLowerCase()))), ...own, ...(options.contentType && { 'Content-Type': options.contentType }) }
}

async function target(store: SwiftStore, file: PathRef, signal?: AbortSignal): Promise<ObjectPlace> {
  if (file.versionId !== undefined) throw new BackendError('unsupported', 'Previous versions cannot be changed', { path: file.path })
  const place = await store.locate(file, signal, true)
  if (!place.key) throw new BackendError('invalid-argument', 'Files can only be stored in a container', { path: file.path })
  return place
}

function result(place: ObjectPlace, file: PathRef, attributes: ItemAttributes): WriteResult {
  const region = place.region.region === undefined ? {} : { region: place.region.region }
  return { ref: { path: file.path, type: 'file', ...region }, attributes: { ...attributes, ...region } }
}

/** Sends one object and compares the MD5 checksum computed on the way with the one of the server. */
async function put(store: SwiftStore, place: ObjectPlace, source: Readable, size: number | undefined, md5: string | undefined, headers: HeaderMap, signal?: AbortSignal): Promise<{ response: HttpResponse; content: VerifyingStream; etag: string | undefined }> {
  const content = connect(source, new VerifyingStream({ ...(size !== undefined && { size }), ...(md5 && { md5 }) }), signal)
  try {
    const response = await store.send(place, {
      method: 'PUT', body: unreadBody(content), retries: 0, headers: { ...headers, etag: md5 }, expectContinue: size === undefined || size >= MIB, ...(size !== undefined && { contentLength: size }), ...(signal && { signal }),
    })
    const etag = unquote(response.header('etag'))?.toLowerCase()
    if (etag && content.md5 && etag !== content.md5) throw new BackendError('checksum-mismatch', `The server stored content with the checksum ${etag} instead of ${content.md5}`, { path: `/${place.container}/${place.key}` })
    return { response, content, etag }
  } finally { content.destroy() }
}

const md5Of = (options: { checksum?: WriteOptions['checksum'] }) => options.checksum?.algorithm === 'md5' ? options.checksum.hash.toLowerCase() : undefined

export async function write(store: SwiftStore, multipart: MultipartFeature | undefined, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  try {
    if (options.append) throw new BackendError('unsupported', 'Files in object storage cannot be appended to', { path: file.path })
    const { signal, size } = options
    const place = await target(store, file, signal)
    const { maxFileSize, slo } = place.region.capabilities
    if (!multipart || !slo || size !== undefined && size <= maxFileSize) return await writeObject(store, place, file, source, options, size)
    const md5 = md5Of(options)
    const content = connect(source, new VerifyingStream({ ...(size !== undefined && { size }), ...(md5 && { md5 }) }), signal)
    const splitter = new Splitter(content)
    if (size === undefined) {
      const { length } = await splitter.peek(PEEK)
      if (length < PEEK) return await writeObject(store, place, file, splitter.take(length), options, length)
    }
    return await writeSegments(store, multipart, place, file, splitter, options)
  } catch (e) { throw options.signal?.aborted ? new BackendError('canceled') : toBackendError(e) } finally { source.destroy() }
}

async function writeObject(store: SwiftStore, place: ObjectPlace, file: PathRef, source: Readable, options: WriteOptions, size: number | undefined): Promise<WriteResult> {
  const { signal } = options
  const stale = options.exists === false ? [] : await staleSegments(store, place, signal)
  const { response, content, etag } = await put(store, place, source, size, md5Of(options), uploadHeaders(store, options), signal)
  await discardSegments(store, stale, signal)
  const modified = Date.parse(response.header('last-modified') ?? ''), version = response.header('x-object-version-id')
  return result(place, file, {
    size: content.bytes, ...(Number.isFinite(modified) && { modified }), ...(etag && { etag, checksum: { algorithm: 'md5', hash: etag } }),
    ...(options.contentType && { contentType: options.contentType }), ...(version && { custom: { 'swift.versionId': version } }),
  })
}

/** Content that is too large for one object, or whose size only shows at the end. */
async function writeSegments(store: SwiftStore, multipart: MultipartFeature, place: ObjectPlace, file: PathRef, splitter: Splitter, options: WriteOptions): Promise<WriteResult> {
  const { signal, size } = options
  const { maxFileSize } = place.region.capabilities
  const upload = await multipart.create(file, options)
  const parts: UploadedPart[] = []
  let offset = 0, joining = false
  try {
    while (await splitter.more()) {
      // Segments that double after every tenth of the maximum number leave room for streams of unknown length.
      const growth = Math.floor(parts.length * 10 / multipart.maxParts)
      const partSize = size === undefined ? Math.min(maxFileSize, multipart.partSize(0) * 2 ** growth) : multipart.partSize(size)
      const length = size === undefined ? undefined : Math.min(partSize, size - offset)
      const number = parts.length + 1
      const segment = { region: place.region, container: upload.state!.container!, key: segmentName(upload.id, number) }
      const { content, etag } = await put(store, segment, splitter.take(partSize), length, undefined, {}, signal)
      parts.push({ number, size: content.bytes, ...(etag && { etag }) })
      offset += content.bytes
    }
    joining = true
    return await multipart.complete(upload, parts, signal && { signal })
  } catch (e) {
    // After a timeout the server may still be joining the segments. They stay as an upload that can be continued or aborted.
    if (!joining || !uncertain(e)) await multipart.abort(upload, { signal: AbortSignal.timeout(10_000) }).catch(reason => store.log.warn('Segments could not be deleted', { reason: String(reason) }))
    throw e
  }
}

/** A gap would silently shorten the file. The size is part of the id, 0 when it was unknown. */
function requireAllParts(id: string, parts: UploadedPart[]): number {
  const size = parts.reduce((sum, p) => sum + p.size, 0), expected = Number(/\/(\d+)\/$/.exec(id)?.[1])
  if (!parts.length || parts.some((p, i) => p.number !== i + 1) || expected && expected !== size) throw new BackendError('interoperability', `Parts of the upload are missing: ${size} bytes in ${parts.length} parts${expected ? ` instead of ${expected} bytes` : ''}`)
  return size
}

/** Whether a file is made of the segments of this upload, i.e. the upload has been completed. */
async function consistsOf(store: SwiftStore, place: ObjectPlace, upload: MultipartUpload, signal?: AbortSignal): Promise<boolean> {
  const info = await inspectObject(store, place, signal)
  return info?.large === 'static' && (await readManifest(store, place, info, signal)).segments.some(s => s.container === upload.state!.container && s.key.startsWith(upload.id))
}

/** Static large objects: segments in `.<container>-segments`, joined by a manifest under the name of the file. */
export function createMultipart(store: SwiftStore): MultipartFeature | undefined {
  const supported = store.regions.filter(r => r.capabilities.slo)
  if (!supported.length || !store.options.getBoolean('openstack.upload.largeobject', true)) return undefined
  const minPartSize = Math.max(MIB, ...supported.map(r => r.capabilities.slo!.minSize))
  const maxParts = Math.min(...supported.map(r => r.capabilities.slo!.maxSegments))
  const maxPartSize = Math.min(...supported.map(r => r.capabilities.maxFileSize))
  const segment = async (upload: MultipartUpload, key: string, signal?: AbortSignal) => ({ region: (await target(store, upload.file, signal)).region, container: upload.state!.container!, key })
  const mark = (region: ObjectPlace['region'], { id, state }: Pick<MultipartUpload, 'id' | 'state'>, signal?: AbortSignal) =>
    store.send({ region, container: state!.container!, key: id + MARKER }, { method: 'PUT', body: state!.headers!, headers: { 'content-type': 'application/json' }, ...(signal && { signal }) })

  return {
    threshold: store.options.getNumber('openstack.upload.largeobject.threshold', 2 * 1024 ** 3),
    minPartSize, maxParts, parallel: true,
    partSize(size) {
      const wanted = Math.max(minPartSize, store.options.getNumber('openstack.upload.largeobject.size', 100_000_000), Math.ceil(size / maxParts / MIB) * MIB)
      return Math.min(maxPartSize, wanted)
    },
    supported: file => !!(store.peek(file) ?? supported[0]!).capabilities.slo,
    async create(file, options) {
      const place = await target(store, file, options.signal)
      const container = await createSegmentsContainer(store, place, options.signal)
      const createdAt = Date.now()
      const id = segmentPrefix(place.key, options.size, createdAt)
      const state = { container, headers: JSON.stringify(uploadHeaders(store, options)) }
      throwIfAborted(options.signal)
      const marking = mark(place.region, { id, state })
      await untilAborted(marking, options.signal).catch(e => {
        // Canceled in this moment, the marker may be stored all the same and would stay for ever.
        if (options.signal?.aborted) marking.then(() => removeObjects(store, [{ region: place.region, container, key: id + MARKER }])).catch(() => undefined)
        throw e
      })
      return { id, file: result(place, file, {}).ref, createdAt, state }
    },
    async pending(file, { signal } = {}) {
      const place = await target(store, file, signal)
      const container = segmentsContainer(place.container)
      const prefix = place.key + '/slo/'
      const markers: { id: string; createdAt: number }[] = []
      for await (const row of existingRows(store, { region: place.region, container }, prefix, signal)) {
        const time = /^([\d.]+)\/\d+\/upload\.json$/.exec(row.name?.slice(prefix.length) ?? '')?.[1]
        if (time) markers.push({ id: row.name!.slice(0, -MARKER.length), createdAt: Math.round(Number(time) * 1000) })
      }
      return mapLimit(markers.sort((a, b) => b.createdAt - a.createdAt), PARALLEL, async ({ id, createdAt }) => {
        const response = await store.request({ region: place.region, container, key: id + MARKER }, signal ? { signal } : {})
        return { id, file: result(place, file, {}).ref, createdAt, state: { container, headers: await response.text() } }
      })
    },
    async uploadPart(upload, number, source, part) {
      try {
        const { etag, content } = await put(store, await segment(upload, segmentName(upload.id, number), part.signal), source, part.size, md5Of(part), {}, part.signal)
        return { number, size: part.size, ...(etag && { etag }), checksum: { algorithm: 'md5', hash: content.md5 } }
      } finally { source.destroy() }
    },
    async listParts(upload, { signal } = {}) {
      const parts: UploadedPart[] = []
      for await (const row of existingRows(store, await segment(upload, '', signal), upload.id, signal)) {
        const number = Number(/^\d{8}$/.exec(row.name?.slice(upload.id.length) ?? '')?.[0])
        if (number) parts.push({ number, size: row.bytes ?? 0, ...(row.hash && { etag: row.hash, checksum: { algorithm: 'md5', hash: row.hash } }) })
      }
      return parts
    },
    async complete(upload, parts, { signal } = {}) {
      const place = await target(store, upload.file, signal)
      const container = upload.state!.container!
      const headers = JSON.parse(upload.state!.headers ?? '{}') as Record<string, string>
      const sorted = [...parts].sort((a, b) => a.number - b.number)
      const size = requireAllParts(upload.id, sorted)
      const stale = await staleSegments(store, place, signal)
      const etags = sorted.map(p => p.etag)
      const joined = etags.every(e => e !== undefined) ? createHash('md5').update(etags.join('')).digest('hex') : undefined
      // The marker goes first: whatever still has one may be aborted, which deletes the segments.
      const [failure] = await removeObjects(store, [{ region: place.region, container, key: upload.id + MARKER }], signal)
      if (failure) throw failure.error
      let etag: string | undefined
      try {
        etag = await putManifest(store, place, sorted.map(p => ({ path: `/${container}/${segmentName(upload.id, p.number)}`, size_bytes: p.size, ...(p.etag && { etag: p.etag }) })), { ...headers, etag: joined }, signal)
      } catch (e) {
        // The answer may have been lost after the server had done its work.
        const done = uncertain(e) && await consistsOf(store, place, upload, AbortSignal.timeout(10_000)).catch(() => false)
        if (!done) await mark(place.region, upload, AbortSignal.timeout(10_000)).catch(reason => store.log.warn('An unfinished upload could not be marked', { reason: String(reason) }))
        if (!done || signal?.aborted) throw e
      }
      await discardSegments(store, stale, signal)
      return result(place, upload.file, {
        size, modified: Date.now(), ...((etag ?? joined) && { etag: etag ?? joined! }),
        ...(headers['Content-Type'] && { contentType: headers['Content-Type'] }), custom: { 'swift.largeObject': 'static' },
      })
    },
    async abort(upload, { signal } = {}) {
      const place = await segment(upload, '', signal)
      const objects: ObjectPlace[] = [], marker = { ...place, key: upload.id + MARKER }
      let marked = false
      for await (const { name } of existingRows(store, place, upload.id, signal)) if (name === marker.key) marked = true; else if (name) objects.push({ ...place, key: name })
      // Without its marker the upload has been completed, and the file may have another name by now.
      if (!marked) return
      const completed = await consistsOf(store, await target(store, upload.file, signal), upload, signal)
      // The marker goes last, so that an interrupted deletion can be repeated.
      for (const batch of [completed ? [] : objects, [marker]]) {
        const [failure] = await removeObjects(store, batch, signal)
        if (failure) throw failure.error
      }
    },
  }
}
