import type { ItemAttributes, ItemType, PathRef, RemoteItem } from '../contracts/item.ts'

export const ROOT: PathRef = { path: '/', type: 'directory' }

/** Absolute, single slashes, `.`/`..` resolved, no trailing slash except for the root. */
export function normalizePath(path: string): string {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return '/' + out.join('/')
}

export function basename(path: string): string {
  if (path === '/') return '/'
  return path.slice(path.lastIndexOf('/') + 1)
}

export function dirname(path: string): string {
  const i = path.lastIndexOf('/')
  return i <= 0 ? '/' : path.slice(0, i)
}

/** Extension without the dot, or an empty string. Dot files have no extension. */
export function extname(path: string): string {
  const name = basename(path)
  const i = name.lastIndexOf('.')
  return i <= 0 ? '' : name.slice(i + 1)
}

/** Appends one child name verbatim (names may contain `..` or spaces, but no slash). */
export function joinPath(parent: string, name: string): string {
  return parent === '/' ? '/' + name : parent + '/' + name
}

/** Address of a child, which exists or is about to be created. Says which of several folders with the same path is meant. */
export function childRef(parent: PathRef, name: string, type: ItemType): PathRef {
  return {
    path: joinPath(parent.path, name), type,
    ...(parent.fileId !== undefined && { parentId: parent.fileId }),
    ...(parent.region !== undefined && { region: parent.region }),
  }
}

export function isRoot(ref: PathRef | string): boolean {
  return (typeof ref === 'string' ? ref : ref.path) === '/'
}

/** True when `child` is strictly below `parent`. */
export function isDescendant(child: string, parent: string): boolean {
  return child !== parent && child.startsWith(parent === '/' ? '/' : parent + '/')
}

export function isFolder(ref: PathRef): boolean {
  return ref.type === 'directory' || ref.type === 'volume'
}

/** `/bucket/a/b` -> `bucket`; the root has none. */
export function volumeOf(path: string): string | undefined {
  return path.split('/')[1] || undefined
}

/** `/bucket/a/b` -> `a/b`; empty for the root and for volumes. */
export function keyOf(path: string): string {
  return path.split('/').slice(2).join('/')
}

export function refOf(item: PathRef): PathRef {
  return {
    path: item.path, type: item.type,
    ...(item.fileId !== undefined && { fileId: item.fileId }),
    ...(item.parentId !== undefined && { parentId: item.parentId }),
    ...(item.versionId !== undefined && { versionId: item.versionId }),
    ...(item.region !== undefined && { region: item.region }),
    ...(item.vault !== undefined && { vault: item.vault }),
  }
}

export function makeItem(path: string, type: ItemType, attributes: ItemAttributes = {}, extra: Partial<Omit<RemoteItem, 'path' | 'type' | 'attributes'>> = {}): RemoteItem {
  return { path, type, name: basename(path), attributes, ...extra }
}

/** Percent-encodes every segment, keeping the slashes. */
export function encodePath(path: string): string {
  return path.split('/').map(encodeRfc3986).join('/')
}

export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
