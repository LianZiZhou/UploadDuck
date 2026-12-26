import type { ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { child, childrenOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { keyOf, makeItem, volumeOf } from '../../core/util/paths.ts'
import type { S3Access } from '../s3/types.ts'
import { isTrue, trimmed } from './messages.ts'
import type { Placement } from './messages.ts'

/** Key prefix of the contents of a folder; empty for a bucket. */
export const prefixOf = (directory: PathRef): string => { const key = keyOf(directory.path); return key && key + '/' }

export function dateOf(text: string | undefined): number | undefined {
  const time = Date.parse(text ?? '')
  return Number.isFinite(time) ? time : undefined
}
export const etagOf = (text: string | undefined): string | undefined => text?.trim().replace(/^"|"$/g, '') || undefined

export interface Entry { key: string; attributes: ItemAttributes; versionId?: string; latest: boolean }
export interface Page { entries: Entry[]; prefixes: string[] }

/** `Contents`, or `Version` when versions were asked for. The date is empty until all data has been received. */
function entryOf(node: XmlNode): Entry {
  const modified = dateOf(trimmed(node, 'LastModified'))
  const etag = etagOf(trimmed(node, 'ETag'))
  const owner = trimmed(node, 'Owner', 'DisplayName')
  const versionId = trimmed(node, 'VersionId')
  return {
    key: child(node, 'Key')?.text ?? '', latest: !child(node, 'IsLatest') || isTrue(trimmed(node, 'IsLatest')), ...(versionId && { versionId }),
    attributes: { size: Number(trimmed(node, 'Size') ?? 0), ...(modified !== undefined && { modified }), ...(etag && { etag }), ...(owner && { owner }) },
  }
}

/** Lists objects with the first version of the S3 API, the only one that DS3 has. */
export async function* listPages(s3: S3Access, bucket: string, options: { prefix: string; delimiter?: boolean; versions?: boolean; max?: number; signal?: AbortSignal }): AsyncGenerator<Page> {
  const { prefix, signal } = options
  for (let marker: string | undefined; ;) {
    const root = await s3.xml({
      bucket, ...(signal && { signal }),
      query: { ...(options.delimiter && { delimiter: '/' }), marker, 'max-keys': options.max ?? 1000, prefix: prefix || undefined, ...(options.versions && { versions: '' }) },
    })
    const entries = [...childrenOf(root, 'Contents'), ...childrenOf(root, 'Version')].map(entryOf)
    const prefixes = childrenOf(root, 'CommonPrefixes').flatMap(p => childrenOf(p, 'Prefix').map(n => n.text))
    yield { entries, prefixes }
    if (!isTrue(trimmed(root, 'IsTruncated'))) return
    // `NextMarker` is only returned together with a delimiter.
    const next = child(root, 'NextMarker')?.text || [...entries.map(e => e.key), ...prefixes].reduce((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) < 0 ? b : a, '')
    if (!next || next === marker) throw new BackendError('interoperability', 'The server returned a listing without end')
    marker = next
  }
}

/** Items of one folder level. Folders exist as prefix of other keys, as empty object `name/`, or both. */
export async function* listDirectory(s3: S3Access, directory: PathRef, options: { versions?: boolean; signal?: AbortSignal }): AsyncGenerator<RemoteItem[]> {
  const bucket = volumeOf(directory.path)!
  const prefix = prefixOf(directory)
  let found = !prefix
  for await (const page of listPages(s3, bucket, { ...options, prefix, delimiter: true })) {
    if (page.entries.length || page.prefixes.length) found = true
    const items: RemoteItem[] = []
    for (const p of page.prefixes) if (p.length > prefix.length + 1) items.push(makeItem(`/${bucket}/${p.slice(0, -1)}`, 'directory'))
    for (const entry of page.entries) if (entry.key.length > prefix.length) items.push(itemOf(bucket, entry))
    if (items.length) yield items
  }
  if (!found) throw new BackendError('not-found', undefined, { path: directory.path })
}

export function itemOf(bucket: string, { key, attributes, versionId, latest }: Entry): RemoteItem {
  return makeItem(`/${bucket}/${key}`, 'file', latest ? attributes : { ...attributes, previousVersion: true }, versionId === undefined ? {} : { versionId })
}

/** Shows where the data is: reading from tape takes minutes, from an ejected tape it is impossible. */
export function placementAttributes(placement: Placement): ItemAttributes {
  const { cached, tapes, pools, targets } = placement
  return {
    storageClass: cached ? 'Cache' : pools.length ? 'Disk' : tapes.length ? 'Tape' : targets.length ? 'Remote' : 'Unknown',
    custom: {
      'spectra.cached': String(cached),
      ...(tapes.length && { 'spectra.tapes': tapes.map(t => `${t.barcode} (${t.state})`).join(', ') }),
      ...(pools.length && { 'spectra.pools': pools.join(', ') }), ...(targets.length && { 'spectra.targets': targets.join(', ') }),
    },
  }
}
