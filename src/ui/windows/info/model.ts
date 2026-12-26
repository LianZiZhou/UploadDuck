import type { AclEntry, CdnMethod, PathRef, RemoteItem } from '../../../core/contracts/index.ts'
import { isFolder, isRoot, volumeOf } from '../../../core/util/paths.ts'
import type { BrowserState, InfoTab } from '../../../shared/api.ts'

/** Tabs that make sense for the connection and the selection. */
export function supportedTabs({ capabilities: c, descriptor }: Pick<BrowserState, 'capabilities' | 'descriptor'>, items: PathRef[]): InfoTab[] {
  if (!items.length) return []
  // The root of an object store is only the list of its buckets.
  if (descriptor.volumesAtRoot && items.every(isRoot)) return ['general']
  const single = items.length === 1 ? items[0] : undefined
  const storage = c.storageClass || c.encryption || c.location || c.versioningConfig || c.lifecycle || c.logging || c.transferAcceleration
  return [
    'general',
    ...(c.permissions ? ['permissions'] as const : []),
    ...(c.acl ? ['acl'] as const : []),
    ...(c.metadata ? ['metadata'] as const : []),
    ...(c.versions && single?.type === 'file' ? ['versions'] as const : []),
    ...(storage ? ['s3'] as const : []),
    ...(c.cdn ? ['cdn'] as const : []),
  ]
}

/** The value all items share, or undefined when they differ. */
export function common<T>(items: RemoteItem[], value: (item: RemoteItem) => T | undefined): T | undefined {
  const first = items[0] && value(items[0])
  return items.every(i => value(i) === first) ? first : undefined
}

export function countItems(items: PathRef[]): { files: number; folders: number } {
  const folders = items.filter(isFolder).length
  return { files: items.length - folders, folders }
}

/** Total size, or undefined when it is not known for every item (folders). */
export function knownSize(items: RemoteItem[]): number | undefined {
  let sum = 0
  for (const item of items) {
    if (isFolder(item) || item.attributes.size === undefined) return undefined
    sum += item.attributes.size
  }
  return items.length ? sum : undefined
}

/** Bucket that the settings of the storage tab belong to. Servers without volumes at the root are one volume themselves. */
export function volumeRef(item: PathRef, volumesAtRoot: boolean): PathRef {
  if (item.type === 'volume') return item
  const name = volumesAtRoot ? volumeOf(item.path) : undefined
  return { path: name ? '/' + name : '/', type: 'volume', ...(item.region !== undefined && { region: item.region }) }
}

const two = (n: number) => String(n).padStart(2, '0')

/** `2026-06-01 09:30:00` in local time. */
export function editableDate(ms: number | undefined): string {
  if (ms === undefined) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

export function parseDate(text: string): number | undefined {
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*$/.exec(text)
  if (!m) return undefined
  const [year, month, day, hour, minute, second] = m.slice(1).map(p => Number(p ?? 0)) as [number, number, number, number, number, number]
  const d = new Date(year, month - 1, day, hour, minute, second)
  // Rejects overflow such as February 30.
  return d.getMonth() === month - 1 && d.getDate() === day && hour < 24 && minute < 60 && second < 60 ? d.getTime() : undefined
}

/** Sensible first value for a header chosen from the suggestions. */
export function defaultHeaderValue(name: string, cacheSeconds: number, now = Date.now()): string {
  switch (name.toLowerCase()) {
    case 'cache-control': return `public,max-age=${cacheSeconds}`
    case 'expires': return new Date(now + 365 * 86_400_000).toUTCString()
    case 'content-type': return 'application/octet-stream'
    case 'content-encoding': return 'gzip'
    case 'content-disposition': return 'attachment'
    case 'content-language': return 'en'
    case 'pragma': return ''
    default: return ''
  }
}

export interface MetadataRow { name: string; value: string }
export const toRows = (metadata: Record<string, string>): MetadataRow[] => Object.entries(metadata).map(([name, value]) => ({ name, value }))
/** Rows without a name are still being edited. Header names are case-insensitive; the last duplicate wins. */
export function toMetadata(rows: MetadataRow[]): Record<string, string> {
  const unique = new Map<string, MetadataRow>()
  for (const row of rows) if (row.name.trim()) unique.set(row.name.trim().toLowerCase(), { name: row.name.trim(), value: row.value })
  return Object.fromEntries([...unique.values()].map(r => [r.name, r.value]))
}

/** Entries that can be sent; new ones without a grantee are still being edited. */
export function completeEntries(entries: AclEntry[]): AclEntry[] { return entries.filter(e => e.identifier.trim() && e.role) }

export const CDN_METHODS: Record<CdnMethod, string> = {
  download: 'Download (HTTP) CDN',
  streaming: 'Streaming (RTMP) CDN',
  custom: 'Custom Origin (HTTP/HTTPS) CDN',
  website: 'Website Configuration (HTTP)',
  'website-cdn': 'Website Configuration (HTTP) CDN',
}
