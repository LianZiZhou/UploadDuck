import mime from 'mime'
import type { WriteAttributes } from '../../core/contracts/index.ts'
import type { ItemAttributes } from '../../core/contracts/item.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { child, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { basename } from '../../core/util/paths.ts'

/** Editable standard headers; everything else in a metadata set is custom metadata. */
export const CONTENT_HEADERS = ['Cache-Control', 'Content-Disposition', 'Content-Encoding', 'Content-Language', 'Content-Type']
/** Marks the placeholder blobs of folders, the convention shared by Azure tools, Hadoop and rclone. */
export const FOLDER_MARKER = 'hdi_isfolder'
/** Modification date kept as metadata in RFC 3339 format, the convention of rclone. */
const MTIME = 'mtime'

/** Header and XML element of each property. */
const FIELDS = {
  size: ['content-length', 'Content-Length'], modified: ['last-modified', 'Last-Modified'], created: ['x-ms-creation-time', 'Creation-Time'],
  accessed: ['x-ms-last-access-time', 'LastAccessTime'], etag: ['etag', 'Etag'], md5: ['content-md5', 'Content-MD5'], type: ['content-type', 'Content-Type'],
  tier: ['x-ms-access-tier', 'AccessTier'], archive: ['x-ms-archive-status', 'ArchiveStatus'], blobType: ['x-ms-blob-type', 'BlobType'],
  encrypted: ['x-ms-server-encrypted', 'ServerEncrypted'], scope: ['x-ms-encryption-scope', 'EncryptionScope'],
  owner: ['x-ms-owner', 'Owner'], group: ['x-ms-group', 'Group'], permissions: ['x-ms-permissions', 'Permissions'],
  access: ['x-ms-blob-public-access', 'PublicAccess'],
} as const
type Field = keyof typeof FIELDS

export function md5Hex(base64: string): string { return Buffer.from(base64, 'base64').toString('hex') }
export function md5Base64(hex: string): string { return Buffer.from(hex, 'hex').toString('base64') }

/** `rwxr-x--t+` to mode bits; a trailing `+` announces further access control entries. */
export function parsePermissions(text: string): number | undefined {
  if (!/^([r-][w-][xsS-]){2}[r-][w-][xtT-]\+?$/.test(text)) return undefined
  const bits = [...text.slice(0, 9)].reduce((mode, c) => mode << 1 | (/[rwxst]/.test(c) ? 1 : 0), 0)
  return bits | (/[tT]/.test(text[8]!) ? 0o1000 : 0)
}

function parseTime(text: string | undefined): number | undefined {
  if (!text) return undefined
  const time = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text)
  return Number.isFinite(time) ? Math.trunc(time) : undefined
}

const metadataEntry = (metadata: Record<string, string>, name: string): string | undefined =>
  Object.entries(metadata).find(([k]) => k.toLowerCase() === name)?.[1]

export function isFolderMarker(metadata: Record<string, string>): boolean { return metadataEntry(metadata, FOLDER_MARKER)?.toLowerCase() === 'true' }

function attributesOf(read: (field: Field) => string | undefined, metadata: Record<string, string>): ItemAttributes {
  const text = (field: Field) => read(field) || undefined
  const size = text('size'), md5 = text('md5'), type = text('type'), tier = text('tier'), scope = text('scope'), owner = text('owner'), group = text('group')
  const etag = text('etag')?.replace(/^"|"$/g, '')
  const modified = parseTime(metadataEntry(metadata, MTIME)) ?? parseTime(text('modified'))
  const created = parseTime(text('created')), accessed = parseTime(text('accessed'))
  const mode = parsePermissions(text('permissions') ?? '')
  const custom = Object.fromEntries((['blobType', 'archive', 'access'] as const).flatMap(f => { const v = text(f); return v ? [[`azure.${f}`, v]] : [] }))
  return {
    ...(size !== undefined && { size: Number(size) }), ...(modified !== undefined && { modified }), ...(created !== undefined && { created }),
    ...(accessed !== undefined && { accessed }), ...(etag && { etag }), ...(md5 && { checksum: { algorithm: 'md5', hash: md5Hex(md5) } }),
    ...(type && { contentType: type }), ...(tier && { storageClass: tier }), ...(owner && { owner }), ...(group && { group }), ...(mode !== undefined && { mode }),
    ...(text('encrypted') === 'true' && { encryption: { algorithm: 'AES256', ...(scope && { key: scope }) } }),
    ...(Object.keys(metadata).length > 0 && { metadata }), ...(Object.keys(custom).length > 0 && { custom }),
  }
}

/** Custom metadata of a response, with the case in which the names were stored. */
export function responseMetadata(response: HttpResponse): Record<string, string> {
  const out: Record<string, string> = {}
  const raw = response.rawHeaders
  for (let i = 0; i < raw.length; i += 2) if (/^x-ms-meta-/i.test(raw[i]!)) out[raw[i]!.slice(10)] = raw[i + 1]!
  return out
}

export function responseAttributes(response: HttpResponse): ItemAttributes {
  return attributesOf(field => response.header(FIELDS[field][0]), responseMetadata(response))
}

/** Attributes of a `Blob`, `BlobPrefix` or `Container` element. */
export function elementAttributes(node: XmlNode): ItemAttributes {
  const properties = child(node, 'Properties')
  const metadata = Object.fromEntries(child(node, 'Metadata')?.children.map(c => [c.name, c.text]) ?? [])
  return attributesOf(field => textOf(properties, FIELDS[field][1]), metadata)
}

/** Folders have no size, type, checksum or tier of their own; the marker is an implementation detail. */
export function folderAttributes(a: ItemAttributes): ItemAttributes {
  const { size: _size, contentType: _type, checksum: _checksum, storageClass: _tier, custom: _custom, metadata = {}, ...rest } = a
  const visible = Object.fromEntries(Object.entries(metadata).filter(([k]) => k.toLowerCase() !== FOLDER_MARKER))
  return { ...rest, ...(Object.keys(visible).length > 0 && { metadata: visible }) }
}

/** Splits an edited set into standard headers and custom metadata, and rejects what the service cannot store. */
export function splitMetadata(metadata: Record<string, string>): { content: Record<string, string>; custom: Record<string, string> } {
  const content: Record<string, string> = {}, custom: Record<string, string> = {}
  for (const [name, value] of Object.entries(metadata)) {
    if (!/^[\x20-\x7e]*$/.test(value)) throw new BackendError('invalid-argument', `The value of ${name} may only contain ASCII characters`)
    const standard = CONTENT_HEADERS.find(h => h.toLowerCase() === name.toLowerCase())
    if (standard) content[standard] = value
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) custom[name] = value
    else throw new BackendError('invalid-argument', `The metadata name ${name} may only contain letters, digits and underscores and must not start with a digit`)
  }
  return { content, custom }
}

/** Metadata may come from a server with other rules. Names become valid ones, and characters outside of ASCII are percent-encoded. */
function adaptMetadata(metadata: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(metadata).filter(([name]) => name.toLowerCase() !== FOLDER_MARKER).map(([name, value]) => {
    const standard = CONTENT_HEADERS.some(h => h.toLowerCase() === name.toLowerCase())
    return [standard ? name : name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(?=\d|$)/, '_'), value.toWellFormed().replace(/[^\x20-\x7e]+/g, encodeURIComponent)]
  }))
}

export function metadataHeaders(custom: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(custom).map(([k, v]) => [`x-ms-meta-${k}`, v]))
}
export function contentHeaders(content: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(content).map(([k, v]) => [`x-ms-blob-${k.toLowerCase()}`, v]))
}

/** Copy of `metadata` with another modification date. */
export function withModified(metadata: Record<string, string>, modified: number): Record<string, string> {
  return { ...Object.fromEntries(Object.entries(metadata).filter(([k]) => k.toLowerCase() !== MTIME)), [MTIME]: new Date(modified).toISOString() }
}

/** `Cache-Control=public,max-age=86400 Creator=Me` */
export function parseDefaultMetadata(text: string): Record<string, string> {
  return Object.fromEntries(text.split(/\s+/).filter(pair => pair.indexOf('=') > 0).map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]))
}

/** Request headers that describe a new blob. `defaults` apply where `o` sets nothing. */
export function uploadHeaders(path: string, o: WriteAttributes, defaults: Record<string, string> = {}): Record<string, string> {
  const own = adaptMetadata(o.metadata ?? {}), names = new Set(Object.keys(own).map(k => k.toLowerCase()))
  const { content, custom } = splitMetadata({ ...Object.fromEntries(Object.entries(defaults).filter(([k]) => !names.has(k.toLowerCase()))), ...own })
  const type = o.contentType ?? content['Content-Type'] ?? mime.getType(basename(path)) ?? 'application/octet-stream'
  return {
    ...contentHeaders({ ...content, 'Content-Type': type }),
    ...metadataHeaders(o.modified === undefined ? custom : withModified(custom, o.modified)),
    ...(o.checksum?.algorithm === 'md5' && { 'x-ms-blob-content-md5': md5Base64(o.checksum.hash) }),
  }
}
