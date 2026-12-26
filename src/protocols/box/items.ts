import type { ItemAttributes, ItemType, RemoteItem } from '../../core/contracts/item.ts'
import { BackendError } from '../../core/errors.ts'
import { joinPath, makeItem } from '../../core/util/paths.ts'
import { ITEM_FIELDS } from './types.ts'
import type { BoxItem, BoxType, BoxVersion } from './types.ts'

const TYPES: Record<BoxType, ItemType> = { file: 'file', folder: 'directory', web_link: 'symlink' }
/** API resource of each item type. */
export const RESOURCE: Record<BoxType, string> = { file: 'files', folder: 'folders', web_link: 'web_links' }

/** Bookmarks of web pages are the only links that Box knows. */
export function boxType(type: ItemType): BoxType { return type === 'file' ? 'file' : type === 'symlink' ? 'web_link' : 'folder' }

/** Query for the complete attributes. Web links always come complete and have no such parameter. */
export function fieldsOf(type: BoxType): { fields?: string } { return type === 'web_link' ? {} : { fields: ITEM_FIELDS } }

/** Undefined when the folders above are not visible, because only the item itself was shared with the user. */
export function pathOf({ name, path_collection: collection }: BoxItem): string | undefined {
  const folders = collection?.entries ?? []
  const root = folders.findIndex(f => f.id === '0')
  return root < 0 ? undefined : '/' + [...folders.slice(root + 1).map(f => f.name), name].join('/')
}

const time = (value?: string | null): number | undefined => value ? Date.parse(value) : undefined
/** RFC 3339 without the milliseconds, which Box does not store. */
export function formatTime(ms: number): string { return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z') }

export function toItem(directory: string, item: BoxItem): RemoteItem {
  const file = item.type === 'file'
  const modified = time(item.content_modified_at) ?? time(item.modified_at)
  const created = time(item.content_created_at) ?? time(item.created_at)
  const locked = item.lock && !((time(item.lock.expired_at) ?? Infinity) < Date.now())
  const attributes: ItemAttributes = {
    // The size of a folder counts previous versions too and would only mislead.
    ...(file && item.size !== undefined && { size: item.size }),
    ...(modified !== undefined && { modified }),
    ...(created !== undefined && { created }),
    ...(item.etag && { etag: item.etag }),
    ...(item.sha1 && { checksum: { algorithm: 'sha1', hash: item.sha1.toLowerCase() } }),
    ...(item.owned_by?.login && { owner: item.owned_by.login }),
    ...(item.permissions?.can_download !== undefined && { readable: item.permissions.can_download }),
    ...(item.permissions?.can_upload !== undefined && { writable: item.permissions.can_upload }),
    ...(item.version_number && { revision: item.version_number }),
    ...(locked && { lockToken: item.lock!.id }),
    ...(item.shared_link && { custom: { 'box.sharedLink': item.shared_link.url, ...(item.shared_link.download_url && { 'box.downloadLink': item.shared_link.download_url }) } }),
  }
  return makeItem(joinPath(directory, item.name), TYPES[item.type], attributes, { fileId: item.id, ...(item.url !== undefined && { linkTarget: item.url }) })
}

export function toVersion(path: string, fileId: string, version: BoxVersion): RemoteItem {
  const modified = time(version.modified_at)
  const created = time(version.created_at)
  return makeItem(path, 'file', {
    previousVersion: true,
    ...(version.size !== undefined && { size: version.size }),
    ...(modified !== undefined && { modified }),
    ...(created !== undefined && { created }),
    ...(version.sha1 && { checksum: { algorithm: 'sha1', hash: version.sha1.toLowerCase() } }),
  }, { fileId, versionId: version.id })
}

/** Copying replaces some of these characters silently, so the result would not be found under its name. */
export function checkName(name: string, path: string): void {
  if (name === '.' || name === '..' || name.length > 255 || name !== name.trim() || /[\\/\x00-\x1f\x7f]/.test(name)) {
    throw new BackendError('invalid-filename', 'Box does not support names with more than 255 characters, backslashes, control characters or leading and trailing spaces.', { path })
  }
}
