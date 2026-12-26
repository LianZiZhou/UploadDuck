import type { Checksum, ItemAttributes, WriteAttributes } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { B2File } from './types.ts'

/** Response headers of downloads, stored as `b2-cache-control` and so on. */
export const HEADERS = ['Cache-Control', 'Content-Disposition', 'Content-Encoding', 'Content-Language', 'Expires']
const HEADER_OF = new Map(HEADERS.map(h => ['b2-' + h.toLowerCase(), h]))
const MODIFIED = 'src_last_modified_millis'
const LARGE_SHA1 = 'large_file_sha1'
/** Lets B2 choose the type by file extension. */
export const AUTO_CONTENT_TYPE = 'b2/x-auto'

/** User metadata of a file. Modification date and checksum are attributes of their own. */
export function metadataOf(fileInfo: Record<string, string> | null | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(fileInfo ?? {}).filter(([k]) => k !== MODIFIED && k !== LARGE_SHA1).map(([k, v]) => [HEADER_OF.get(k) ?? k, v]))
}

/** Splits generic metadata into what B2 calls content type and file info. */
function fromMetadata(metadata: Record<string, string>): { contentType?: string; fileInfo: Record<string, string> } {
  let contentType: string | undefined
  const fileInfo: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata)) {
    const name = key.toLowerCase()
    if (name === 'content-type') { contentType = value; continue }
    if (!/^[a-z0-9\-_.`~!#$%^&*'|+]+$/.test(name)) throw new BackendError('invalid-argument', `Invalid metadata name "${key}"`)
    fileInfo[HEADER_OF.has('b2-' + name) ? 'b2-' + name : name] = value
  }
  return { ...(contentType && { contentType }), fileInfo }
}

export function uploadInfo(options: WriteAttributes, large: boolean): { contentType: string; fileInfo: Record<string, string> } {
  const { contentType, fileInfo } = fromMetadata(options.metadata ?? {})
  if (options.modified !== undefined) fileInfo[MODIFIED] = String(Math.round(options.modified))
  // B2 only knows the checksums of the parts.
  if (large && options.checksum?.algorithm === 'sha1') fileInfo[LARGE_SHA1] = options.checksum.hash
  return { contentType: options.contentType ?? contentType ?? AUTO_CONTENT_TYPE, fileInfo }
}

/** File info for new metadata of an existing file; keeps date and checksum unless they are given. */
export function replaceInfo(file: B2File, metadata: Record<string, string>): { contentType: string; fileInfo: Record<string, string> } {
  const { contentType, fileInfo } = fromMetadata(metadata)
  for (const key of [MODIFIED, LARGE_SHA1]) { const value = file.fileInfo?.[key]; if (value !== undefined) fileInfo[key] ??= value }
  return { contentType: contentType ?? file.contentType ?? AUTO_CONTENT_TYPE, fileInfo }
}

/** File info for a copy made of parts, which would lose the checksum of a file uploaded in one piece. */
export function largeCopyInfo(file: B2File, fileInfo: Record<string, string>): Record<string, string> {
  const sha1 = checksumOf(file)?.hash
  return sha1 ? { ...fileInfo, [LARGE_SHA1]: sha1 } : fileInfo
}

function checksumOf(file: B2File): Checksum | undefined {
  // `none` for large files, `unverified:<sha1>` when the uploader did not send a checksum.
  const hash = [file.contentSha1?.replace(/^unverified:/, ''), file.fileInfo?.[LARGE_SHA1]].find(v => v && /^[0-9a-f]{40}$/i.test(v))
  return hash ? { algorithm: 'sha1', hash: hash.toLowerCase() } : undefined
}

export function attributesOf(file: B2File): ItemAttributes {
  const uploaded = Number(file.uploadTimestamp)
  const source = file.fileInfo?.[MODIFIED] ?? ''
  const checksum = checksumOf(file)
  const { mode, algorithm } = file.serverSideEncryption ?? {}
  return {
    // Every version has an id of its own.
    etag: file.fileId, size: Number(file.contentLength), modified: /^\d+$/.test(source) ? Number(source) : uploaded, created: uploaded,
    ...(checksum && { checksum }), ...(file.contentType && { contentType: file.contentType }), metadata: metadataOf(file.fileInfo),
    ...(algorithm && { encryption: { algorithm: mode === 'SSE-C' ? 'SSE-C' : algorithm } }),
  }
}
