import type { ItemAttributes } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HeaderMap, HttpResponse } from '../../core/net/http.ts'

export type MetadataOwner = 'Object' | 'Container' | 'Account'

/** Object headers that are stored under their own name; everything else gets the `X-Object-Meta-` prefix. */
const SYSTEM = new Map(['Content-Type', 'Content-Disposition', 'Content-Encoding', 'Content-Language', 'Cache-Control', 'Expires', 'X-Robots-Tag', 'X-Delete-At', 'X-Delete-After'].map(n => [n.toLowerCase(), n]))
export const EMPTY_MD5 = 'd41d8cd98f00b204e9800998ecf8427e'
const MD5 = /^[0-9a-f]{32}$/

/** Header values are bytes: UTF-8 for user names and secrets. */
export function encodeHeader(value: string): string { return Buffer.from(value, 'utf8').toString('latin1') }

/** Metadata values are percent-encoded UTF-8. Plain ASCII stays readable for other clients. */
export function encodeValue(value: string): string {
  return value.replace(/%(?=[0-9a-f]{2})|^\s+|\s+$|[^\x20-\x7e]+/gi, part => encodeURIComponent(part.toWellFormed()))
}

export function decodeValue(value: string): string {
  return Buffer.from(value, 'latin1').toString('utf8').replace(/(?:%[0-9a-f]{2})+/gi, part => { try { return decodeURIComponent(part) } catch { return part } })
}

export function unquote(etag: string | undefined): string | undefined { return etag?.replace(/^(?:W\/)?"(.*)"$/, '$1') }

/** Unix seconds from a timestamp or any date notation. */
function expiryDate(value: string): string {
  const seconds = /^\d+$/.test(value.trim()) ? Number(value) : Math.floor(Date.parse(value) / 1000)
  if (!Number.isFinite(seconds)) throw new BackendError('invalid-argument', `X-Delete-At must be a date or a Unix timestamp, not ${value}`)
  return String(seconds)
}

/** `Cache-Control=public,max-age=86400 Creator=me`, the notation of `openstack.metadata.default`. */
export function parseDefaults(value: string): Record<string, string> {
  return Object.fromEntries(value.split(/\s+/).map(pair => /^([^=]+)=(.*)$/.exec(pair)).filter(m => m !== null).map(([, name, content]) => [name!, content!]))
}

/** Request headers that store `metadata`. */
export function metadataHeaders(owner: MetadataOwner, metadata: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata ?? {})) {
    const system = owner === 'Object' ? SYSTEM.get(key.toLowerCase()) : undefined
    if (system) { out[system] = system === 'X-Delete-At' ? expiryDate(value) : encodeHeader(value); continue }
    const name = metadataName(owner, key)
    if (name) out[`X-${owner}-Meta-${name}`] = encodeValue(value)
  }
  return out
}

/** Name without the prefix, reduced to what HTTP allows. The server turns underscores into hyphens itself. */
export function metadataName(owner: MetadataOwner, key: string): string {
  const prefix = `x-${owner}-meta-`.toLowerCase()
  return (key.toLowerCase().startsWith(prefix) ? key.slice(prefix.length) : key).replace(/[^\w!#$%&'*+.^`|~-]/g, '-').replaceAll('_', '-')
}

export function readMetadata(owner: MetadataOwner, response: HttpResponse): Record<string, string> {
  const prefix = `x-${owner}-meta-`.toLowerCase()
  const out: Record<string, string> = {}
  for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
    const name = response.rawHeaders[i]!, value = response.rawHeaders[i + 1]!
    const system = owner === 'Object' ? SYSTEM.get(name.toLowerCase()) : undefined
    if (system) { if (value) out[system] = decodeValue(value) }
    else if (name.toLowerCase().startsWith(prefix)) out[name.slice(prefix.length)] = decodeValue(value)
  }
  return out
}

/** `X-Timestamp`: seconds with a fraction. */
function timestamp(value: string | undefined): number | undefined {
  const seconds = Number(value)
  return seconds > 0 ? Math.floor(Number((seconds * 1000).toFixed(2))) : undefined
}

/** Listings report UTC without a zone. */
export function listingDate(value: string | undefined): number | undefined {
  const time = value ? Date.parse(/(z|[+-]\d\d:?\d\d)$/i.test(value) ? value : value + 'Z') : NaN
  return Number.isFinite(time) ? time : undefined
}

function httpDate(value: string | undefined): number | undefined {
  const time = value ? Date.parse(value) : NaN
  return Number.isFinite(time) ? time : undefined
}

export function largeObjectKind(response: HttpResponse): 'static' | 'dynamic' | undefined {
  if (/^true$/i.test(response.header('x-static-large-object') ?? '')) return 'static'
  return response.header('x-object-manifest') ? 'dynamic' : undefined
}

/** MD5 of the content; the ETag of large objects is a hash over the segments instead. */
export function contentMd5(response: HttpResponse): string | undefined {
  const etag = unquote(response.header('etag'))?.toLowerCase()
  return etag && MD5.test(etag) && !largeObjectKind(response) ? etag : undefined
}

export function objectAttributes(response: HttpResponse, region: string | undefined): ItemAttributes {
  const size = response.header('content-length')
  const etag = unquote(response.header('etag'))
  const md5 = contentMd5(response)
  const modified = timestamp(response.header('x-timestamp')) ?? httpDate(response.header('last-modified'))
  const contentType = response.header('content-type')
  const large = largeObjectKind(response)
  const version = response.header('x-object-version-id')
  return {
    ...(size !== undefined && { size: Number(size) }), ...(modified !== undefined && { modified }),
    ...(etag && { etag }), ...(md5 && { checksum: { algorithm: 'md5', hash: md5 } }),
    ...(contentType && { contentType }), ...(region !== undefined && { region }), metadata: readMetadata('Object', response),
    ...((large || version) && { custom: { ...(large && { 'swift.largeObject': large }), ...(version && { 'swift.versionId': version }) } }),
  }
}

export function containerAttributes(response: HttpResponse, region: string | undefined): ItemAttributes {
  const number = (name: string) => { const v = response.header(name); return v === undefined ? undefined : Number(v) }
  const size = number('x-container-bytes-used'), count = number('x-container-object-count')
  const created = timestamp(response.header('x-timestamp')), modified = httpDate(response.header('last-modified'))
  const storageClass = response.header('x-storage-policy')
  return {
    ...(size !== undefined && { size }), ...(created !== undefined && { created }), ...(modified !== undefined && { modified }),
    ...(storageClass && { storageClass }), ...(region !== undefined && { region }), metadata: readMetadata('Container', response),
    ...(count !== undefined && { custom: { 'swift.objects': String(count) } }),
  }
}

/** Zero-byte objects with these types stand for folders. */
export function isDirectoryType(contentType: string | undefined): boolean {
  return /^(application\/(x-)?directory|text\/directory|httpd\/unix-directory)\s*(;|$)/i.test(contentType ?? '')
}

/** Headers of `response` that have to be repeated so that a rewritten object keeps its metadata. */
export function carriedHeaders(response: HttpResponse): HeaderMap { return metadataHeaders('Object', readMetadata('Object', response)) }
