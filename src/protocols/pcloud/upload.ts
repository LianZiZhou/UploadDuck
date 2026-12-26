import type { Readable } from 'node:stream'
import type { MultipartFeature, MultipartUpload, OpOptions, PathRef, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, dirname } from '../../core/util/paths.ts'
import { chunked, drain } from '../../core/util/streams.ts'
import type { CallOptions, Params, PCloudApi } from './api.ts'
import type { Answer } from './errors.ts'
import { dateParams, folderId } from './files.ts'
import type { Checksums, Id, Metadata, MetadataAnswer } from './model.ts'
import { attributesOf, bestChecksum } from './model.ts'

/*
 * `uploadfile` takes a whole file. Files that are large or of unknown size go into an upload session: `upload_create`,
 * `upload_write` at an offset, `upload_info`, `upload_save`. The sessions are missing from the method reference; their
 * parameters are those used by pCloud's own Swift and PHP SDKs.
 */

const MIB = 1024 * 1024
const CHUNK = 8 * MIB

interface UploadAnswer extends Answer { metadata: Metadata[]; checksums?: Checksums[] }
interface UploadInfo extends Answer, Checksums { size: number }
type Expected = Pick<WriteOptions, 'size' | 'checksum'>

function verify(path: string, size: number | undefined, sums: Checksums | undefined, expected: Expected): void {
  if (expected.size !== undefined && size !== undefined && size !== expected.size) {
    throw new BackendError('interoperability', `pCloud received ${size} of ${expected.size} bytes`, { path })
  }
  const { checksum } = expected
  const actual = checksum && sums?.[checksum.algorithm as keyof Checksums]
  if (actual && actual.toLowerCase() !== checksum.hash.toLowerCase()) throw new BackendError('checksum-mismatch', undefined, { path })
}

function resultOf(path: string, meta: Metadata, sums?: Checksums): WriteResult {
  const checksum = bestChecksum(sums)
  return { ref: { path, type: 'file', fileId: String(meta.fileid) }, attributes: { ...attributesOf(meta), ...(checksum && { checksum }) } }
}

/** Sends a file in one request. */
async function store(api: PCloudApi, path: string, options: WriteOptions, body: CallOptions): Promise<WriteResult> {
  const params: Params = { path: dirname(path), filename: basename(path), nopartial: 1, ...dateParams(options.modified, options.created) }
  const { metadata: [meta], checksums } = await api.call<UploadAnswer>('uploadfile', params, { ...body, signal: options.signal, path })
  if (!meta) throw new BackendError('interoperability', 'pCloud did not confirm the upload', { path })
  verify(path, meta.size, checksums?.[0], options)
  return resultOf(path, meta, checksums?.[0])
}

/** A PUT request without data is not taken for a file, a form with an empty file is. */
function emptyFile(path: string): CallOptions {
  const boundary = `uploadduck-${crypto.randomUUID()}`
  // Encoded as browsers do it (HTML standard, multipart/form-data).
  const name = basename(path).replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--${boundary}--\r\n`
  return { method: 'POST', body: Buffer.from(body), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }
}

async function begin(api: PCloudApi, path: string, options: WriteOptions): Promise<Id> {
  const params = options.size !== undefined ? { filesize: options.size } : {}
  return (await api.call<Answer & { uploadid: Id }>('upload_create', params, { signal: options.signal, path })).uploadid
}
async function send(api: PCloudApi, path: string, id: Id, offset: number, body: Readable | Uint8Array, size: number, signal?: AbortSignal): Promise<void> {
  await api.call('upload_write', { uploadid: id, uploadoffset: offset }, { body, size, signal, path })
}
/** Turns an upload session into a file after checking that everything has arrived. */
async function save(api: PCloudApi, path: string, id: Id, expected: Expected, dates: Params, options: OpOptions = {}): Promise<WriteResult> {
  const o = { signal: options.signal, path }
  const info = await api.call<UploadInfo>('upload_info', { uploadid: id }, o)
  verify(path, info.size, info, expected)
  const folder = await folderId(api, dirname(path), options)
  const { metadata } = await api.call<MetadataAnswer>('upload_save', { uploadid: id, folderid: folder, name: basename(path), ...dates }, o)
  return resultOf(path, metadata, info)
}
async function discard(api: PCloudApi, path: string, id: Id, options: OpOptions = {}): Promise<void> {
  await api.call('upload_delete', { uploadid: id }, { signal: options.signal, path }).catch(e => { if ((e as BackendError).code !== 'not-found') throw e })
}

/** Uploads a stream of unknown length in chunks; only one of them is in memory. */
async function writeUnknown(api: PCloudApi, path: string, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const { signal } = options
  let id: Id | undefined
  let size = 0
  try {
    for await (const chunk of chunked(source, CHUNK)) {
      id ??= await begin(api, path, options)
      await send(api, path, id, size, chunk, chunk.length, signal)
      size += chunk.length
    }
    if (id === undefined) return await store(api, path, options, emptyFile(path))
    return await save(api, path, id, { ...options, size }, dateParams(options.modified, options.created), options)
  } catch (e) {
    if (id !== undefined) await discard(api, path, id).catch(() => undefined) // the first error matters
    throw e
  } finally { source.destroy() }
}

export async function write(api: PCloudApi, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const { path } = file, { size } = options
  if (size === undefined) return writeUnknown(api, path, source, options)
  try {
    if (size > 0) return await store(api, path, options, { body: source, size })
    await drain(source)
    return await store(api, path, options, emptyFile(path))
  } finally { source.destroy() }
}

/** Parts can have any size, but the sessions are only known to be used from beginning to end. */
export function multipart(api: PCloudApi): MultipartFeature {
  const pathOf = (upload: MultipartUpload) => upload.file.path
  return {
    threshold: 64 * MIB, minPartSize: MIB, maxParts: 100_000, parallel: false,
    partSize: size => Math.max(16 * MIB, Math.ceil(size / 100_000)),
    async create(file, options) {
      const { modified, created, checksum } = options
      const state = Object.entries({ ...dateParams(modified, created), ...(checksum && { checksum: `${checksum.algorithm}:${checksum.hash}` }) })
      return { id: String(await begin(api, file.path, options)), file: { path: file.path, type: 'file' }, createdAt: Date.now(), state: Object.fromEntries(state.map(([k, v]) => [k, String(v)])) }
    },
    async uploadPart(upload, number, source, part) {
      try { await send(api, pathOf(upload), upload.id, part.offset, source, part.size, part.signal) } finally { source.destroy() }
      return { number, size: part.size }
    },
    complete(upload, parts, options) {
      const { checksum, ...dates } = upload.state ?? {}
      const [algorithm, hash] = checksum?.split(':') ?? []
      return save(api, pathOf(upload), upload.id, {
        size: parts.reduce((sum, p) => sum + p.size, 0), ...(hash && { checksum: { algorithm: algorithm as keyof Checksums, hash } }),
      }, dates, options)
    },
    abort: (upload, options) => discard(api, pathOf(upload), upload.id, options),
  }
}
