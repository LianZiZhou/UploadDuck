import type { Checksum, ItemAttributes, RemoteItem } from '../../core/contracts/index.ts'
import { makeItem } from '../../core/util/paths.ts'
import { pathOfKey } from './names.ts'
import type { BucketResource, ObjectResource, ObjectSettings } from './types.ts'

/** Content type of the empty objects that stand for folders. */
export const FOLDER_TYPE = 'application/x-directory'
/** `gsutil` and `gcloud storage` keep the modification date of a file here, in seconds. */
const MTIME = 'goog-reserved-file-mtime'

/** Standard headers that are properties of an object and no custom metadata. */
const HEADERS = {
  'Cache-Control': 'cacheControl', 'Content-Disposition': 'contentDisposition', 'Content-Encoding': 'contentEncoding',
  'Content-Language': 'contentLanguage', 'Content-Type': 'contentType',
} as const
type HeaderName = keyof typeof HEADERS
export const HEADER_NAMES = Object.keys(HEADERS) as HeaderName[]
export const propertyOf = (name: HeaderName): typeof HEADERS[HeaderName] => HEADERS[name]

/** Headers and custom metadata in one list, as they are shown and edited. */
export function metadataOf(o: ObjectSettings): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of HEADER_NAMES) { const value = o[HEADERS[name]]; if (value) out[name] = value }
  return { ...out, ...o.metadata }
}

/** Reverse of `metadataOf`. */
export function settingsOf(metadata: Record<string, string>): ObjectSettings {
  const out: ObjectSettings = {}
  const custom: Record<string, string> = {}
  for (const [name, value] of Object.entries(metadata)) {
    const header = HEADER_NAMES.find(h => h.toLowerCase() === name.toLowerCase())
    if (header) out[HEADERS[header]] = value
    else custom[name.replace(/^x-goog-meta-/i, '')] = value
  }
  if (Object.keys(custom).length) out.metadata = custom
  return out
}

export const toHex = (base64: string): string => Buffer.from(base64, 'base64').toString('hex')
export const toBase64 = (hex: string): string => Buffer.from(hex, 'hex').toString('base64')

function checksumOf(o: ObjectResource): Checksum | undefined {
  if (o.md5Hash) return { algorithm: 'md5', hash: toHex(o.md5Hash) }
  return o.crc32c ? { algorithm: 'crc32c', hash: toHex(o.crc32c) } : undefined
}

const time = (value: string | undefined): number | undefined => value ? Date.parse(value) || undefined : undefined

function attributesOf(o: ObjectResource): ItemAttributes {
  const seconds = Number(o.metadata?.[MTIME] || NaN)
  const created = time(o.timeCreated)
  // `updated` changes with the metadata, the content only when a new generation is created.
  const modified = time(o.customTime) ?? (Number.isFinite(seconds) ? seconds * 1000 : created)
  const checksum = checksumOf(o)
  const metadata = metadataOf(o)
  return {
    ...(o.size !== undefined && { size: Number(o.size) }),
    ...(modified !== undefined && { modified }), ...(created !== undefined && { created }),
    ...(o.etag && { etag: o.etag }), ...(checksum && { checksum }),
    ...(o.storageClass && { storageClass: o.storageClass }), ...(o.contentType && { contentType: o.contentType }),
    ...(Object.keys(metadata).length && { metadata }), ...(o.generation && { revision: o.generation }),
    ...(o.timeDeleted && { previousVersion: true }),
  }
}

/**
 * `versionId` is set for noncurrent versions only: deleting an item with a version is permanent. A trailing slash marks the
 * placeholder of a folder, unless the content of that object is wanted.
 */
export function objectItem(bucket: string, o: ObjectResource, folder = o.name.endsWith('/')): RemoteItem {
  const attributes = attributesOf(o)
  if (folder) {
    const { size: _, checksum: _c, ...rest } = attributes
    return makeItem(`/${bucket}/${pathOfKey(o.name.slice(0, -1))}`, 'directory', rest)
  }
  return makeItem(`/${bucket}/${pathOfKey(o.name)}`, 'file', attributes, o.timeDeleted && o.generation ? { versionId: o.generation } : {})
}

export function bucketItem(b: BucketResource): RemoteItem {
  const created = time(b.timeCreated), modified = time(b.updated)
  return makeItem(`/${b.name}`, 'volume', {
    ...(created !== undefined && { created }), ...(modified !== undefined && { modified }),
    ...(b.location && { region: b.location }), ...(b.storageClass && { storageClass: b.storageClass }),
  }, b.location ? { region: b.location } : {})
}
