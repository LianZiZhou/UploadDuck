import { createHash, randomUUID } from 'node:crypto'
import type { MultipartFeature, MultipartUpload, OpOptions, PathRef, UploadedPart, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { sleep } from '../../core/util/async.ts'
import { basename } from '../../core/util/paths.ts'
import { dav as davName, propertyDate, propertyNumber } from '../webdav/multistatus.ts'
import { attributeHeaders, hashRequest, propfind, uploaded, verifyHash } from './dav.ts'
import type { DavFiles } from './dav.ts'

const MIB = 1024 * 1024
export const MIN_CHUNK = 5 * MIB
const MAX_CHUNK = 5 * 1024 * MIB
const MAX_CHUNKS = 10_000
/** Assembling copies the whole file before the server answers. */
const ASSEMBLE_MS_PER_GIB = 180_000
const MAX_ASSEMBLE_MS = 30 * 60_000

export interface ChunkOptions {
  /** Encoded URL path of the user's upload collection. */
  uploads: string
  threshold: number
  /** Preferred part size. */
  chunkSize: number
  /** Limit announced by the server. */
  maxChunkSize?: number | undefined
  parallel: boolean
  timeout: number
}

/** Size of the parts: the preferred one, enlarged when the file would need too many and limited by the server. */
export function partSizeFor(size: number, preferred: number, limit = MAX_CHUNK): number {
  return Math.min(Math.max(MIN_CHUNK, preferred, Math.ceil(size / MAX_CHUNKS)), Math.max(1, limit))
}

/** Chunked upload of Nextcloud (version 2) and ownCloud Server: a temporary collection that is moved onto the target. */
export function chunkedUpload(dav: DavFiles, o: ChunkOptions): MultipartFeature {
  const limit = Math.min(o.maxChunkSize || MAX_CHUNK, MAX_CHUNK)
  const folder = (upload: MultipartUpload) => `${o.uploads}/${encodeURIComponent(upload.id)}`
  const destination = (file: PathRef) => dav.urlFor({ path: file.path, type: 'file' }).href
  // The name of the collection is all the server keeps, so it identifies the target file and its attributes.
  const prefix = (file: PathRef) => `uploadduck-${createHash('sha256').update(destination(file)).digest('hex').slice(0, 24)}-`
  const headers = (upload: MultipartUpload) => ({ destination: destination(upload.file), 'oc-total-length': upload.state?.size })

  /** After a timeout the server may still finish; the file then shows up with the size and date of the upload. */
  const appeared = async (upload: MultipartUpload, known: { size: number; modified?: number }, attempts: number, options: OpOptions): Promise<WriteResult | undefined> => {
    if (known.modified === undefined) return undefined
    for (let i = 0; i < attempts; i++) {
      if (i) await sleep(5000, options.signal)
      try {
        const result = await uploaded(dav, upload.file, known, options)
        const { size, modified } = result.attributes
        if (size === known.size && Math.floor((modified ?? 0) / 1000) === Math.floor(known.modified / 1000)) return result
      } catch (e) {
        if (toBackendError(e).code !== 'not-found') throw e
      }
    }
    return undefined
  }

  return {
    threshold: o.threshold,
    minPartSize: Math.min(MIN_CHUNK, limit),
    maxParts: MAX_CHUNKS,
    partSize: size => partSizeFor(size, o.chunkSize, limit),
    parallel: o.parallel,
    async create(file, options) {
      const { size, modified, signal } = options
      const upload: MultipartUpload = {
        id: `${prefix(file)}${size ?? ''}-${modified === undefined ? '' : Math.floor(modified / 1000)}-${randomUUID()}`, file, createdAt: Date.now(),
        state: { ...(size !== undefined && { size: String(size) }), ...attributeHeaders(options, dav), ...(options.lockToken && { lockToken: options.lockToken }) },
      }
      await dav.send({ method: 'MKCOL', url: folder(upload), headers: headers(upload), ...(signal && { signal }) })
      return upload
    },
    async pending(file, options = {}) {
      const start = prefix(file)
      const resources = await propfind(dav, `${o.uploads}/`, 1, [davName('getlastmodified')], options.signal).catch(e => {
        if (toBackendError(e).code === 'not-found') return []
        throw e
      })
      return resources.flatMap((r): MultipartUpload[] => {
        const id = basename(r.path)
        if (!id.startsWith(start)) return []
        const [size, modified] = id.slice(start.length).split('-')
        const createdAt = propertyDate(r, davName('getlastmodified'))
        return [{ id, file, ...(createdAt !== undefined && { createdAt }), state: { ...(size && { size }), ...(modified && { 'x-oc-mtime': modified }) } }]
      }).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    },
    async uploadPart(upload, number, source, part) {
      const response = await dav.upload({
        url: new URL(`${folder(upload)}/${String(number).padStart(5, '0')}`, dav.origin), headers: { ...headers(upload), ...hashRequest(part.checksum, dav.flavor), 'content-type': 'application/octet-stream' },
        source, size: part.size, ...(part.signal && { signal: part.signal }),
      })
      verifyHash(response, part.checksum, upload.file)
      const etag = response.header('oc-etag') ?? response.header('etag')
      return { number, size: part.size, ...(etag && { etag }) }
    },
    async listParts(upload, options = {}) {
      const resources = await propfind(dav, `${folder(upload)}/`, 1, [davName('getcontentlength'), davName('resourcetype')], options.signal)
      return resources.flatMap((r): UploadedPart[] => {
        const name = basename(r.path)
        const size = propertyNumber(r, davName('getcontentlength'))
        return /^\d{1,5}$/.test(name) && size !== undefined ? [{ number: Number(name), size }] : []
      }).sort((a, b) => a.number - b.number)
    },
    async complete(upload, parts, options = {}) {
      const { size: declared, lockToken, ...attributes } = upload.state ?? {}
      const size = parts.reduce((n, p) => n + p.size, 0)
      if (declared !== undefined && Number(declared) !== size) throw new BackendError('conflict', `The upload is incomplete: ${size} of ${declared} bytes`, { path: upload.file.path })
      const modified = attributes['x-oc-mtime']
      const known = { size, ...(modified !== undefined && { modified: Number(modified) * 1000 }) }
      try {
        await dav.send({
          method: 'MOVE', url: `${folder(upload)}/.file`, retries: 0,
          headers: { ...headers(upload), ...attributes, overwrite: 'T', ...(lockToken && { if: `<${destination(upload.file)}> (<${lockToken}>)` }) },
          timeout: Math.min(MAX_ASSEMBLE_MS, Math.max(o.timeout, size / (1024 * MIB) * ASSEMBLE_MS_PER_GIB)), ...(options.signal && { signal: options.signal }),
        })
      } catch (e) {
        const error = toBackendError(e)
        const unanswered = error.status === 504 || error.code === 'connection-timeout' || error.code === 'connection-lost'
        const result = unanswered || error.code === 'not-found' ? await appeared(upload, known, unanswered ? 24 : 1, options) : undefined
        if (!result) throw error
        return result
      }
      return uploaded(dav, upload.file, known, options)
    },
    async abort(upload, options = {}) {
      await dav.send({ method: 'DELETE', url: folder(upload), headers: headers(upload), allow: [404], ...(options.signal && { signal: options.signal }) })
    },
  }
}
