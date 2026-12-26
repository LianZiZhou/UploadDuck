import type { RemoteItem } from '../../../core/contracts/index.ts'
import { extname, isFolder } from '../../../core/util/paths.ts'
import { formatLocale } from '../../../shared/i18n.ts'
import { formatDate, formatKind, formatSize, UNKNOWN } from '../shared/format.ts'
import { formatPermissions } from '../shared/permissions.ts'
import { displayName } from './items.ts'

export interface ColumnSpec {
  id: string
  /** Source text for `t()`. */
  label: string
  width: number
  align?: 'right'
  text: (item: RemoteItem) => string
  /** Sort key; undefined sorts first. Strings compare in natural order (file2 before file10). */
  value: (item: RemoteItem) => string | number | undefined
}
const attr = (id: string, label: string, width: number, get: (item: RemoteItem) => string | undefined): ColumnSpec => ({ id, label, width, text: i => get(i) ?? UNKNOWN, value: get })

export const COLUMNS: ColumnSpec[] = [
  { id: 'name', label: 'Filename', width: 280, text: displayName, value: displayName },
  { id: 'size', label: 'Size', width: 80, align: 'right', text: i => formatSize(isFolder(i) ? undefined : i.attributes.size), value: i => isFolder(i) ? -1 : i.attributes.size },
  { id: 'modified', label: 'Modified', width: 150, text: i => formatDate(i.attributes.modified), value: i => i.attributes.modified },
  attr('owner', 'Owner', 90, i => i.attributes.owner),
  attr('group', 'Group', 90, i => i.attributes.group),
  { id: 'permissions', label: 'Permissions', width: 120, text: i => formatPermissions(i.attributes.mode), value: i => i.attributes.mode },
  // Folders first, see the help topic on sorting.
  { id: 'kind', label: 'Kind', width: 110, text: formatKind, value: i => (isFolder(i) ? '0' : i.type === 'symlink' ? '1' : '2') + formatKind(i) },
  { id: 'extension', label: 'Extension', width: 70, text: i => isFolder(i) ? UNKNOWN : extname(i.name) || UNKNOWN, value: i => isFolder(i) ? '' : extname(i.name).toLowerCase() },
  attr('region', 'Region', 100, i => i.attributes.region ?? i.region),
  attr('storageClass', 'Storage Class', 110, i => i.attributes.storageClass),
  attr('version', 'Version', 120, i => i.versionId),
  attr('checksum', 'Checksum', 230, i => i.attributes.checksum?.hash),
]
export const columnById = (id: string): ColumnSpec | undefined => COLUMNS.find(c => c.id === id)

export interface ColumnLayout { id: string; width: number }

/** Visible columns from `browser.columns` and `browser.columns.widths` (`name:280,size:80`). The name is always present. */
export function parseColumns(columns: string, widths = ''): ColumnLayout[] {
  const size = new Map(widths.split(',').map(x => { const [id = '', w] = x.split(':'); return [id.trim(), Number(w)] as const }))
  const ids = [...new Set(columns.split(/[\s,]+/).filter(id => columnById(id)))]
  if (!ids.includes('name')) ids.unshift('name')
  return ids.map(id => { const w = size.get(id); return { id, width: w && w >= 20 && w <= 2000 ? Math.round(w) : columnById(id)!.width } })
}

/** Keeps the widths of hidden columns, so that showing one again restores it. */
export function serializeWidths(layout: ColumnLayout[], previous = ''): string {
  const all = new Map(previous.split(',').filter(Boolean).map(x => x.split(':') as [string, string]))
  for (const c of layout) all.set(c.id, String(Math.round(c.width)))
  return [...all].map(([id, w]) => `${id}:${w}`).join(',')
}

/** Adds a column at its canonical place, or removes it. */
export function toggleColumn(ids: string[], id: string): string[] {
  if (ids.includes(id)) return id === 'name' ? ids : ids.filter(x => x !== id)
  const order = COLUMNS.map(c => c.id)
  const at = ids.findIndex(x => order.indexOf(x) > order.indexOf(id))
  return at < 0 ? [...ids, id] : [...ids.slice(0, at), id, ...ids.slice(at)]
}

export interface Sort { column: string; ascending: boolean }

let collator: { language: string; compare: (a: string, b: string) => number } | undefined
export function compareText(a: string, b: string): number {
  if (collator?.language !== formatLocale()) collator = { language: formatLocale(), compare: new Intl.Collator(formatLocale(), { numeric: true, sensitivity: 'base' }).compare }
  return collator.compare(a, b)
}

/** Sorted copy. Equal items are ordered by name; versions of one file from new to old. */
export function sortItems(items: readonly RemoteItem[], sort: Sort): RemoteItem[] {
  const { value } = columnById(sort.column) ?? COLUMNS[0]!
  const sign = sort.ascending ? 1 : -1
  return items.map(item => ({ item, key: value(item) })).sort((a, b) => sign * compareKeys(a.key, b.key) || compareText(a.item.name, b.item.name)
    || Number(!!a.item.attributes.previousVersion) - Number(!!b.item.attributes.previousVersion) || (b.item.attributes.modified ?? 0) - (a.item.attributes.modified ?? 0)).map(x => x.item)
}
function compareKeys(a: string | number | undefined, b: string | number | undefined): number {
  if (a === undefined || b === undefined) return Number(a !== undefined) - Number(b !== undefined)
  return typeof a === 'number' && typeof b === 'number' ? a - b : compareText(String(a), String(b))
}
