import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream'
import type { Checksum, MultipartFeature, MultipartUpload, OpOptions, PathRef } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { basename, dirname } from '../../core/util/paths.ts'
import { SliceStream } from '../../core/util/streams.ts'
import { MIN_CHUNK, partSizeFor } from './chunks.ts'
import { uploaded } from './dav.ts'
import type { DavFiles } from './dav.ts'
import { unixTime } from './properties.ts'

const VERSION = { 'tus-resumable': '1.0.0' }

export interface TusOptions {
  threshold: number
  chunkSize: number
  /** Limit announced by the server; 0 or undefined is unlimited. */
  maxChunkSize?: number | undefined
  /** Protocol extensions, e.g. `creation,checksum,expiration`. */
  extensions: string[]
  /** Method to use where PATCH is blocked, announced by the server. */
  methodOverride?: string | undefined
}

const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')

/**
 * Resumable uploads with the TUS protocol 1.0. Parts are consecutive PATCH requests; the server also keeps what arrived
 * of an interrupted one, so a repeated part continues in its middle.
 */
export function tusUpload(dav: DavFiles, o: TusOptions): MultipartFeature {
  /** Offsets confirmed by the server, as far as this session was involved. Transfers spread the parts over several sessions. */
  const offsets = new Map<string, number>()
  const limit = o.maxChunkSize || undefined
  const accepts = (c: Checksum | undefined): c is Checksum => c !== undefined && (dav.checksums ?? ['sha1']).some(a => a.toLowerCase() === c.algorithm)
  const stateOf = (upload: MultipartUpload) => {
    const { url, size, modified } = upload.state ?? {}
    if (!url || !size) throw new BackendError('invalid-argument', 'The upload cannot be resumed')
    return { url, size: Number(size), ...(modified !== undefined && { modified: Number(modified) }) }
  }
  const offsetOf = (response: HttpResponse): number => {
    const offset = Number(response.header('upload-offset') ?? NaN)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new BackendError('interoperability', 'The server did not report the upload offset')
    return offset
  }
  /** Sizes of the finished parts; encrypted files have uneven ones. */
  const recorded = (upload: MultipartUpload) => (upload.state?.parts ?? '').split(',').filter(Boolean).map(Number)
  const noteExpiry = (upload: MultipartUpload, response: HttpResponse) => {
    const expires = response.header('upload-expires')
    if (expires && upload.state) upload.state.expires = expires
  }
  const gone = (file: PathRef) => new BackendError('not-found', 'The upload has expired on the server', { path: file.path })
  const offsetFromServer = async (upload: MultipartUpload, signal?: AbortSignal): Promise<number> => {
    const { url } = stateOf(upload)
    const expires = Date.parse(upload.state?.expires ?? '')
    if (expires < Date.now()) throw gone(upload.file)
    const response = await dav.send({ method: 'HEAD', url, headers: VERSION, allow: [403, 404, 410], ...(signal && { signal }) }).catch(e => { throw partError(e, upload.file) })
    if (!response.ok) throw gone(upload.file)
    return offsetOf(response)
  }

  return {
    threshold: o.threshold,
    minPartSize: Math.min(MIN_CHUNK, limit ?? MIN_CHUNK),
    maxParts: 10_000,
    partSize: size => partSizeFor(size, o.chunkSize, limit),
    parallel: false,
    async create(file, options) {
      const { size, modified, checksum, signal } = options
      if (size === undefined) throw new BackendError('invalid-argument', 'Resumable uploads need the size of the file', { path: file.path })
      const metadata = {
        filename: basename(file.path),
        ...(modified !== undefined && { mtime: unixTime(modified) }),
        ...(accepts(checksum) && { checksum: `${checksum.algorithm} ${checksum.hash}` }),
      }
      const response = await dav.send({
        method: 'POST', url: dav.urlFor({ path: dirname(file.path), type: 'directory' }), retries: 0,
        headers: { ...VERSION, 'upload-length': size, 'upload-metadata': Object.entries(metadata).map(([k, v]) => `${k} ${base64(v)}`).join(',') }, ...(signal && { signal }),
      })
      const location = response.header('location')
      if (!location) throw new BackendError('interoperability', 'The server did not return the address of the upload', { path: file.path })
      const upload: MultipartUpload = {
        id: randomUUID(), file, createdAt: Date.now(),
        state: {
          url: new URL(location, response.url).href, size: String(size), parts: '',
          ...(modified !== undefined && { modified: String(modified) }),
        },
      }
      noteExpiry(upload, response)
      offsets.set(upload.id, 0)
      return upload
    },
    async uploadPart(upload, number, source, part) {
      const { url } = stateOf(upload)
      const { signal } = part
      const end = part.offset + part.size
      const offset = offsets.get(upload.id) === part.offset ? part.offset : await offsetFromServer(upload, signal)
      offsets.delete(upload.id)
      if (offset < part.offset) throw new BackendError('conflict', `The server only has ${offset} bytes of the file`, { path: upload.file.path })
      if (offset < end) {
        const skip = offset - part.offset
        const checksum = skip === 0 && o.extensions.includes('checksum') && accepts(part.checksum) ? part.checksum : undefined
        const response = await dav.upload({
          method: o.methodOverride ? 'POST' : 'PATCH', url: new URL(url), source: remaining(source, skip), size: end - offset, ...(signal && { signal }),
          headers: {
            ...VERSION, 'upload-offset': offset, 'content-type': 'application/offset+octet-stream', ...(o.methodOverride && { 'x-http-method-override': o.methodOverride }),
            ...(checksum && { 'upload-checksum': `${checksum.algorithm} ${Buffer.from(checksum.hash, 'hex').toString('base64')}` }),
          },
        }).catch(e => { throw partError(e, upload.file) })
        noteExpiry(upload, response)
        if (offsetOf(response) !== end) throw new BackendError('retriable', 'The server did not store the complete part', { path: upload.file.path })
      } else source.destroy()
      offsets.set(upload.id, Math.max(offset, end))
      const sizes = recorded(upload)
      if (number === sizes.length + 1) upload.state!.parts = [...sizes, part.size].join(',')
      return { number, size: part.size }
    },
    async listParts(upload, options = {}) {
      const offset = await offsetFromServer(upload, options.signal)
      offsets.set(upload.id, offset)
      // The server only counts bytes. Parts that are not recorded are skipped by `uploadPart` as far as they are stored.
      let end = 0
      return recorded(upload).flatMap((size, i) => (end += size) <= offset ? [{ number: i + 1, size }] : [])
    },
    async complete(upload, parts, options: OpOptions = {}) {
      const { size, modified } = stateOf(upload)
      const stored = parts.reduce((n, p) => n + p.size, 0)
      if (stored !== size) throw new BackendError('conflict', `The upload is incomplete: ${stored} of ${size} bytes`, { path: upload.file.path })
      offsets.delete(upload.id)
      return uploaded(dav, upload.file, { size, ...(modified !== undefined && { modified }) }, options)
    },
    async abort(upload, options = {}) {
      offsets.delete(upload.id)
      // Servers without this extension remove abandoned uploads when they expire.
      if (!o.extensions.includes('termination')) return
      await dav.send({ method: 'DELETE', url: stateOf(upload).url, headers: VERSION, allow: [403, 404, 410], ...(options.signal && { signal: options.signal }) })
    },
  }
}

function remaining(source: Readable, skip: number): Readable {
  if (!skip) return source
  const rest = new SliceStream(skip)
  // Errors reach the request through `rest`.
  pipeline(source, rest, () => {})
  return rest
}

function partError(e: unknown, file: PathRef): BackendError {
  const error = toBackendError(e)
  const options = { path: file.path, cause: error, ...(error.status !== undefined && { status: error.status }) }
  switch (error.status) {
    case 460: return new BackendError('checksum-mismatch', 'The server received different data than was sent', options)
    // Another offset than expected; the next attempt asks the server for it.
    case 409: return new BackendError('retriable', 'The upload continues at another position on the server', options)
    // The server still handles an interrupted request.
    case 423: return new BackendError('retriable', 'The server is still busy with the previous part', options)
    case 404: case 410: return new BackendError('not-found', 'The upload has expired on the server', options)
    default: return error
  }
}
