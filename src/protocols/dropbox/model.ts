import type { ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { dirname, isRoot, joinPath, makeItem } from '../../core/util/paths.ts'

/** Subset of the API data types (https://github.com/dropbox/dropbox-api-spec) that the client reads. */
export interface Tagged { '.tag': string }
/** A union as it appears in errors and results: the value of the selected member is stored under its name. */
export type Union = Tagged & Record<string, unknown>

export interface FileMetadata {
  '.tag'?: 'file'
  id: string
  name: string
  path_lower?: string
  path_display?: string
  client_modified: string
  server_modified: string
  rev: string
  size: number
  content_hash?: string
  is_downloadable?: boolean
  preview_url?: string
  symlink_info?: { target: string }
  sharing_info?: { read_only: boolean }
  file_lock_info?: { is_lockholder?: boolean; lockholder_name?: string; lockholder_account_id?: string }
}
export interface FolderMetadata {
  '.tag': 'folder'
  id: string
  name: string
  path_lower?: string
  path_display?: string
  preview_url?: string
  sharing_info?: { read_only: boolean; traverse_only?: boolean; no_access?: boolean }
}
export interface DeletedMetadata { '.tag': 'deleted'; name: string; path_lower?: string; path_display?: string }
export type Metadata = (FileMetadata & { '.tag': 'file' }) | FolderMetadata | DeletedMetadata

export interface RootInfo { root_namespace_id: string; home_namespace_id: string; home_path?: string }
export interface Account {
  account_id: string
  email: string
  account_type: { '.tag': 'basic' | 'pro' | 'business' }
  root_info: RootInfo
  team?: { id: string; name: string }
}

export interface SharedLink {
  url: string
  expires?: string
  link_permissions: { require_password?: boolean }
}

/** Dropbox timestamps have a resolution of one second and no fraction. */
export function formatTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')
}

/** Form in which Dropbox compares paths. */
export function comparable(path: string): string {
  return path.normalize('NFC').toLowerCase()
}

/** Path argument of an endpoint: a revision, an id, or the path, where the root folder is the empty string. */
export function pathArgument(ref: PathRef): string {
  if (ref.versionId !== undefined) return `rev:${ref.versionId}`
  return ref.fileId ?? (isRoot(ref) ? '' : ref.path)
}

/**
 * Path of an item found through `ref`: as requested, with the name in its real case. An id also finds files
 * that have been moved meanwhile; then the path reported by the server counts.
 */
export function locate(ref: PathRef, metadata: Metadata | FileMetadata): string {
  const { path_lower: lower, path_display: display, name } = metadata
  if (lower !== undefined && display !== undefined && comparable(lower) !== comparable(ref.path)) return display
  return joinPath(dirname(ref.path), name)
}

export function fileAttributes(m: FileMetadata): ItemAttributes {
  const lock = m.file_lock_info
  const locked = lock !== undefined && lock.is_lockholder !== true
  // Online documents (Paper, Google Docs) have no content that can be downloaded.
  const online = m.is_downloadable === false
  return {
    ...(!online && { size: m.size }),
    modified: Date.parse(m.client_modified),
    revision: m.rev,
    ...(m.content_hash !== undefined && { checksum: { algorithm: 'dropbox', hash: m.content_hash } }),
    ...(m.preview_url !== undefined && { link: m.preview_url }),
    ...(online && { readable: false }),
    ...((m.sharing_info?.read_only || locked) && { writable: false }),
    ...(lock?.is_lockholder && { lockToken: lock.lockholder_account_id ?? m.id }),
  }
}

export function toItem(m: Metadata, path: string): RemoteItem {
  switch (m['.tag']) {
    case 'folder': {
      const sharing = m.sharing_info
      return makeItem(path, 'directory', {
        ...(m.preview_url !== undefined && { link: m.preview_url }),
        ...((sharing?.no_access || sharing?.traverse_only) && { readable: false }),
        ...((sharing?.read_only || sharing?.no_access) && { writable: false }),
      }, { fileId: m.id })
    }
    // The server does not tell whether a deleted entry was a file or a folder.
    case 'deleted': return makeItem(path, 'file', { trashed: true, deleteMarker: true, previousVersion: true })
    default: return makeItem(path, m.symlink_info ? 'symlink' : 'file', fileAttributes(m), {
      fileId: m.id, ...(m.symlink_info && { linkTarget: m.symlink_info.target }),
    })
  }
}
