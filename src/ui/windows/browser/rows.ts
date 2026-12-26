import type { RemoteItem } from '../../../core/contracts/index.ts'
import { globToRegExp } from '../../../core/util/glob.ts'
import { dirname, isDescendant, makeItem } from '../../../core/util/paths.ts'
import { sortItems } from './columns.ts'
import type { Sort } from './columns.ts'
import { displayName, isNavigable } from './items.ts'

/** One line of the file list. `key` is the path, extended for old versions and for equal names in one folder (Google Drive). */
export interface Row { key: string; item: RemoteItem; level: number; expandable: boolean; expanded: boolean; loading: boolean; /** Relative path in flat search results. */ label?: string }
export interface Listing { items: RemoteItem[]; loading: boolean }
export type Listings = ReadonlyMap<string, Listing>

export interface RowOptions {
  directory: string
  listings: Listings
  sort: Sort
  outline: boolean
  expanded: ReadonlySet<string>
  showHidden: boolean
  /** Case-insensitive, with `*` and `?`. */
  filter?: string
  /** The column with versions is shown, so the filter also looks for parts of them. Otherwise only a whole id is found. */
  versions?: boolean
}

export function isHidden(item: RemoteItem): boolean {
  const a = item.attributes
  return item.name.startsWith('.') || !!a.hidden || !!a.previousVersion || !!a.deleteMarker || !!a.trashed
}

/** Sorting a large folder is expensive, and every selection change asks for the rows again. */
const sorted = new WeakMap<RemoteItem[], { sort: Sort; entries: { key: string; item: RemoteItem }[] }>()
function entriesOf(items: RemoteItem[], sort: Sort): { key: string; item: RemoteItem }[] {
  const cached = sorted.get(items)
  if (cached && cached.sort.column === sort.column && cached.sort.ascending === sort.ascending) return cached.entries
  const seen = new Set<string>()
  const once = new Set<string>(), twins = new Set<string>()
  for (const { path, attributes } of items) if (!attributes.previousVersion) { if (once.has(path)) twins.add(path); else once.add(path) }
  const entries = sortItems(items, sort).map((item, i) => {
    let key = item.attributes.previousVersion ? `${item.path}\0${item.versionId ?? item.attributes.modified ?? i}` : item.path
    // Must not depend on the order: the selection would move to the other file when the list is sorted again.
    if (twins.has(key)) key = `${key}\0${item.fileId ?? item.versionId ?? i}`
    if (seen.has(key)) key = `${key}\0${i}`
    seen.add(key)
    return { key, item }
  })
  sorted.set(items, { sort, entries })
  return entries
}

/** Flattens the visible part of the folder tree in display order. */
export function buildRows(options: RowOptions): Row[] {
  const { listings, sort, outline, expanded, showHidden } = options
  const pattern = options.filter ? globToRegExp(options.filter) : undefined
  const id = options.filter?.trim().toLowerCase()
  const matches = (item: RemoteItem, { versionId } = item) => pattern!.test(displayName(item)) || (versionId !== undefined && (options.versions ? pattern!.test(versionId) : versionId.toLowerCase() === id))
  const rows: Row[] = []
  const visit = (directory: string, level: number): boolean => {
    const listing = listings.get(directory)
    if (!listing) return false
    let any = false
    for (const { key, item } of entriesOf(listing.items, sort)) {
      if (!showHidden && isHidden(item)) continue
      // A faulty server may list a folder inside itself; opened there, the tree would never end.
      const expandable = outline && isNavigable(item) && isDescendant(item.path, directory)
      const open = expandable && expanded.has(item.path)
      const row: Row = { key, item, level, expandable, expanded: open, loading: open && (listings.get(item.path)?.loading ?? false) }
      const at = rows.push(row) - 1
      const below = open && visit(item.path, level + 1)
      if (pattern && !below && !matches(item)) { rows.length = at; continue }
      any = true
    }
    return any
  }
  visit(options.directory, 0)
  return rows
}

export interface SearchOptions extends Pick<RowOptions, 'directory' | 'sort' | 'outline' | 'showHidden'> { results: RemoteItem[]; collapsed: ReadonlySet<string>; known: (path: string) => RemoteItem | undefined }

/** Results of a recursive search: a tree with the folders that contain matches, or a flat list with relative paths. */
export function buildSearchRows({ directory, sort, outline, showHidden, results, collapsed, known }: SearchOptions): Row[] {
  const matches = results.filter(i => isDescendant(i.path, directory) && (showHidden || !isHidden(i)))
  if (!outline) {
    const start = directory === '/' ? 1 : directory.length + 1
    return entriesOf(matches, sort).map(({ key, item }) => ({ key, item, level: 0, expandable: false, expanded: false, loading: false, label: item.path.slice(start) }))
  }
  const listings = new Map<string, Listing>()
  const present = new Set(matches.map(i => i.path))
  const add = (item: RemoteItem) => {
    const parent = dirname(item.path)
    const listing = listings.get(parent)
    if (listing) { listing.items.push(item); return }
    listings.set(parent, { items: [item], loading: false })
    if (parent === directory || present.has(parent) || !isDescendant(parent, directory)) return
    present.add(parent)
    add(known(parent) ?? makeItem(parent, 'directory'))
  }
  for (const item of matches) add(item)
  const expanded = new Set([...listings.keys()].filter(p => !collapsed.has(p)))
  return buildRows({ directory, listings, sort, outline, expanded, showHidden: true })
}

/** Selected items without those that are inside another selected folder. */
export function topmost(items: RemoteItem[]): RemoteItem[] {
  const folders = new Set(items.filter(isNavigable).map(i => i.path))
  if (!folders.size) return items
  return items.filter(i => { for (let p = i.path; p !== '/';) { p = dirname(p); if (folders.has(p)) return false } return true })
}
