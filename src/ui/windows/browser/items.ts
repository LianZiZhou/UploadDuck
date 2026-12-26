import type { PathRef, ProtocolDescriptor, RemoteItem } from '../../../core/contracts/index.ts'
import { dirname, isFolder, joinPath } from '../../../core/util/paths.ts'
import { visibleText } from '../../kit/text.ts'
import { itemIcon } from '../shared/format.ts'

/** Double-click opens it: a folder, a volume, or a link to a folder. */
export function isNavigable(item: PathRef & { linkTargetType?: 'file' | 'directory' }): boolean {
  return isFolder(item) || (item.type === 'symlink' && item.linkTargetType === 'directory')
}
export function displayName(item: RemoteItem): string { return visibleText(item.attributes.displayName ?? item.name) }

/** Reference for listing: a link to a folder is addressed as a folder. Its id stays: a provider that knows ids may have several items of this name. */
export function directoryRef(item: PathRef): PathRef {
  return {
    path: item.path, type: item.type === 'volume' ? 'volume' : 'directory',
    ...(item.fileId !== undefined && { fileId: item.fileId }), ...(item.parentId !== undefined && { parentId: item.parentId }), ...(item.region !== undefined && { region: item.region }),
    ...(item.vault !== undefined && { vault: item.vault }),
  }
}
/** Reference to a file that is going to be in `directory`. With the mark of its folder the engine refuses it when their vault was locked meanwhile. */
export function childRef(directory: PathRef, name: string, type: PathRef['type']): PathRef {
  return { path: joinPath(directory.path, name), type, ...(directory.fileId !== undefined && { parentId: directory.fileId }), ...(directory.vault !== undefined && { vault: directory.vault }) }
}
/** Folder known by its path only. */
export function folderAt(path: string, descriptor: Pick<ProtocolDescriptor, 'volumesAtRoot'> | undefined): PathRef {
  return { path, type: descriptor?.volumesAtRoot && path !== '/' && dirname(path) === '/' ? 'volume' : 'directory' }
}

/** What the user can do with a folder. The account's class is unknown, so mode bits only count when no class has the right. */
function access({ attributes: { readable, writable, mode } }: RemoteItem): { read: boolean; write: boolean } {
  const any = (bits: number) => mode === undefined || (mode & bits) !== 0
  return { read: readable ?? (any(0o444) && any(0o111)), write: writable ?? any(0o222) }
}

export function iconOf(item: RemoteItem, options: { expanded?: boolean; cut?: boolean } = {}): { name: string; badge?: string; ghosted?: boolean } {
  const icon = itemIcon(item)
  if (options.cut) icon.ghosted = true
  if (item.attributes.previousVersion) return { ...icon, badge: 'version' }
  if (!isFolder(item)) return icon
  if (item.type === 'directory' && options.expanded) icon.name = 'folder-open'
  if (item.attributes.custom?.vault) return { ...icon, badge: 'vault' }
  const { read, write } = access(item)
  const badge = !read && !write ? 'no-access' : !read ? 'dropbox' : !write ? 'readonly' : undefined
  return badge ? { ...icon, badge } : icon
}
