import type { EncryptionSetting, ItemAttributes, PathRef, RemoteItem, WriteAttributes } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { textOf } from '../../core/net/xml.ts'
import { basename, isFolder, keyOf, makeItem, volumeOf } from '../../core/util/paths.ts'
import mime from 'mime'
import { grantHeaders } from './grants.ts'
import { checksumFrom, checksumOf, hexToBase64, md5FromEtag, unquote } from './checksum.ts'
import type { S3Session } from './session.ts'
import type { S3Request } from './types.ts'

/**
 * Paths, headers and attributes of objects.
 *
 * A folder is a placeholder object with the key `<folder>/`, or just the common prefix of other keys. A pending multipart
 * upload is addressed by a ref whose `fileId` is the upload id; nothing else in S3 uses `fileId`.
 */

export const FOLDER_TYPE = 'application/x-directory'
/** S3 answers long copies and completions late. */
export const LONG_TIMEOUT = 600_000

export interface ObjectId { bucket: string; key: string }

/** Bucket of a ref; rejects the root. */
export function bucketOf(ref: PathRef): string {
  const bucket = volumeOf(ref.path)
  if (!bucket) throw new BackendError('unsupported', 'Select a bucket first', { path: ref.path })
  return bucket
}
/** True for the ref of a bucket, whatever its type says. */
export function isBucket(ref: PathRef): boolean { return ref.path !== '/' && keyOf(ref.path) === '' }

/** Object behind a ref; folders are represented by their placeholder. Rejects the root and buckets. */
export function objectOf(ref: PathRef): ObjectId {
  const bucket = bucketOf(ref)
  const key = keyOf(ref.path)
  if (!key) throw new BackendError('unsupported', 'Not possible for a bucket', { path: ref.path })
  return { bucket, key: isFolder(ref) ? key + '/' : key }
}
export function versionQuery(ref: PathRef): { versionId: string } | undefined { return ref.versionId === undefined ? undefined : { versionId: ref.versionId } }

// ---- metadata

/** Metadata that is stored in HTTP headers of its own; everything else gets the prefix `x-amz-meta-`. */
const STANDARD = ['Cache-Control', 'Content-Disposition', 'Content-Encoding', 'Content-Language', 'Content-Type', 'Expires', 'x-amz-website-redirect-location']
export const METADATA_SUGGESTIONS = STANDARD.slice(0, 6)
const PREFIX = 'x-amz-meta-'
/** Dates of the original file in seconds, the same convention as rclone, s3fs and others. */
const MTIME = 'mtime'
const BTIME = 'btime'

/** S3 stores other than ASCII characters in the encoding of RFC 2047. */
function encodeValue(value: string): string {
  const clean = value.trim().replace(/[\r\n\t]+/g, ' ')
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean).toString('base64')}?=`
}
/** Other programs and stores use plain UTF-8, whose bytes arrive as Latin-1 characters. */
function decodeBytes(value: string): string {
  if (!/[\x80-\xff]/.test(value)) return value
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'latin1')) } catch { return value }
}
function decodeValue(value: string): string {
  return decodeBytes(value).replace(/\?=\s+=\?/g, '?==?').replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_all, kind: string, text: string) => kind.toLowerCase() === 'b'
    ? Buffer.from(text, 'base64').toString('utf8')
    : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('utf8'))
}

export function metadataHeaders(metadata: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(metadata)) {
    const key = name.trim().toLowerCase()
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(key)) throw new BackendError('invalid-argument', `Invalid metadata name “${name}”`)
    const standard = STANDARD.find(s => s.toLowerCase() === key)
    headers[standard || key.startsWith(PREFIX) ? key : PREFIX + key] = encodeValue(value)
  }
  return headers
}

export function metadataFrom(response: HttpResponse): Record<string, string> {
  const metadata: Record<string, string> = {}
  for (const name of STANDARD) {
    // Some stores keep the transfer encoding of the upload.
    const value = name === 'Content-Encoding' ? response.header(name)?.split(',').map(v => v.trim()).filter(v => v !== 'aws-chunked').join(', ') : response.header(name)
    if (value) metadata[name] = decodeValue(value)
  }
  for (const [name, value] of Object.entries(response.headers)) {
    if (name.startsWith(PREFIX) && value !== undefined) metadata[name.slice(PREFIX.length)] = decodeValue(Array.isArray(value) ? value.join(', ') : value)
  }
  return metadata
}

function dateFrom(metadata: Record<string, string>, name: string): number | undefined {
  const seconds = Number(metadata[name] ?? NaN)
  return Number.isFinite(seconds) && seconds > 0 && seconds < 1e11 ? Math.round(seconds * 1000) : undefined
}

// ---- encryption

export function encryptionHeaders(e: EncryptionSetting | undefined): Record<string, string> {
  if (!e || !e.algorithm || e.algorithm === 'none') return {}
  return {
    'x-amz-server-side-encryption': e.algorithm,
    ...(e.key && e.algorithm !== 'AES256' && { 'x-amz-server-side-encryption-aws-kms-key-id': e.key }),
  }
}
export function encryptionFrom(response: HttpResponse): EncryptionSetting | undefined {
  const algorithm = response.header('x-amz-server-side-encryption')
  const key = response.header('x-amz-server-side-encryption-aws-kms-key-id')
  return algorithm ? { algorithm, ...(key && { key }) } : undefined
}
/** ETags of content encrypted with KMS or customer keys are not the MD5 of the content. */
export function etagIsMd5(response: HttpResponse): boolean {
  return !response.header('x-amz-server-side-encryption')?.startsWith('aws:') && !response.header('x-amz-server-side-encryption-customer-algorithm')
}

// ---- defaults of new objects

/** `aws:kms` or `aws:kms|<key arn>` */
function defaultEncryption(value: string): EncryptionSetting | undefined {
  const [algorithm, key] = value.split('|').map(s => s.trim())
  return algorithm && algorithm !== 'none' ? { algorithm, ...(key && { key }) } : undefined
}
/** `Name=value` pairs separated by spaces; a part without `=` belongs to the previous value. */
function defaultMetadata(value: string): Record<string, string> {
  const metadata: Record<string, string> = {}
  let last = ''
  for (const part of value.split(/\s+/).filter(Boolean)) {
    const m = /^([\w-]+)=(.*)$/.exec(part)
    if (m) metadata[last = m[1]!] = m[2]!
    else if (last) metadata[last] += ' ' + part
  }
  return metadata
}
export function defaultAcl(s: S3Session): string | undefined {
  const canned = s.options.getString('s3.default.acl', '') || s.options.getString('s3.acl.default', '')
  // `private` is what S3 does anyway, and naming it fails when the bucket has ACLs disabled.
  return canned && canned !== 'none' && canned !== 'private' ? canned : undefined
}

/** Headers that describe a new object, completed with the preferences of the user. */
export function uploadHeaders(s: S3Session, path: string, o: WriteAttributes): Record<string, string> {
  const metadata = { ...defaultMetadata(s.options.getString('s3.metadata.default', '')), ...o.metadata }
  const headers = metadataHeaders(metadata)
  const type = o.contentType ?? headers['content-type'] ?? mime.getType(basename(path)) ?? 'application/octet-stream'
  const dates = s.options.getBoolean('s3.timestamp.enable', true) ? {
    ...(o.modified !== undefined && { [PREFIX + MTIME]: String(o.modified / 1000) }), ...(o.created !== undefined && { [PREFIX + BTIME]: String(o.created / 1000) }),
  } : {}
  const storageClass = o.storageClass ?? s.options.getString('s3.default.storageclass', '')
  const acl = o.acl ?? (defaultAcl(s) ? { entries: [], canned: defaultAcl(s)! } : undefined)
  return {
    ...headers, 'content-type': type, ...dates, ...storageClassHeaders(storageClass),
    ...encryptionHeaders(o.encryption ?? defaultEncryption(s.options.getString('s3.default.encryption', ''))),
    ...(acl && acl.canned !== 'private' && grantHeaders(acl)),
  }
}
/** The default class is not named, because compatible stores may not know storage classes. */
export function storageClassHeaders(storageClass: string | undefined): Record<string, string> {
  return storageClass && storageClass !== 'STANDARD' ? { 'x-amz-storage-class': storageClass } : {}
}

// ---- small bodies

export function xmlBody(xml: string): Pick<S3Request, 'body' | 'headers'> {
  const body = Buffer.from(xml)
  return { body, headers: { 'content-type': 'application/xml', 'content-md5': hexToBase64(checksumOf('md5', body).hash) } }
}

// ---- items

/** Header of HEAD and GET requests that asks for stored checksums. */
export function checksumMode(s: S3Session): Record<string, string> { return s.aws && !s.legacySignature ? { 'x-amz-checksum-mode': 'ENABLED' } : {} }

/** Attributes from the answer to HEAD, GET or PUT. */
export function attributesFrom(s: S3Session, response: HttpResponse): ItemAttributes {
  const range = /\/(\d+)$/.exec(response.header('content-range') ?? '')
  const size = Number(range?.[1] ?? response.header('content-length') ?? NaN)
  const metadata = metadataFrom(response)
  const dates = s.options.getBoolean('s3.timestamp.enable', true)
  const modified = (dates ? dateFrom(metadata, MTIME) : undefined) ?? Date.parse(response.header('last-modified') ?? '')
  const created = dates ? dateFrom(metadata, BTIME) : undefined
  const etag = unquote(response.header('etag'))
  const checksum = (etagIsMd5(response) ? md5FromEtag(etag) : undefined) ?? checksumFrom(a => response.header('x-amz-checksum-' + a), response.header('x-amz-checksum-type'))
  const encryption = encryptionFrom(response)
  const custom: Record<string, string> = {}
  for (const [name, header] of [['s3.restore', 'x-amz-restore'], ['s3.archive', 'x-amz-archive-status'], ['s3.lock.mode', 'x-amz-object-lock-mode'], ['s3.lock.until', 'x-amz-object-lock-retain-until-date'], ['s3.lock.hold', 'x-amz-object-lock-legal-hold'], ['s3.replication', 'x-amz-replication-status']] as const) {
    const value = response.header(header)
    if (value) custom[name] = value
  }
  return {
    ...(Number.isFinite(size) && { size }), ...(Number.isFinite(modified) && { modified }), ...(created !== undefined && { created }), ...(etag && { etag }), ...(checksum && { checksum }),
    storageClass: response.header('x-amz-storage-class') ?? 'STANDARD', ...(encryption && { encryption }), metadata,
    ...(metadata['Content-Type'] && { contentType: metadata['Content-Type'] }), ...(Object.keys(custom).length > 0 && { custom }),
  }
}

/**
 * Item for a `Contents`, `Version` or `DeleteMarker` element. A key that ends with a slash is a folder. The ETag is not taken
 * for a checksum: it has the form of an MD5 also for files encrypted with KMS, and listings do not tell which these are.
 */
export function itemFrom(node: XmlNode, bucket: string, key: string): RemoteItem {
  const folder = key.endsWith('/')
  const text = (name: string) => textOf(node, name) || undefined
  const size = Number(text('Size') ?? NaN)
  const modified = Date.parse(text('LastModified') ?? '')
  const etag = unquote(text('ETag'))
  const owner = textOf(node, 'Owner', 'DisplayName') || textOf(node, 'Owner', 'ID')
  return makeItem(`/${bucket}/${folder ? key.slice(0, -1) : key}`, folder ? 'directory' : 'file', {
    ...(Number.isFinite(size) && !folder && { size }), ...(Number.isFinite(modified) && { modified }), ...(etag && !folder && { etag }),
    ...(text('StorageClass') && { storageClass: text('StorageClass')! }), ...(owner && { owner }),
  })
}
