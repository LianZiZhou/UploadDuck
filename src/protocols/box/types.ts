/** Objects of the Box API 2.0, reduced to the fields in use. https://developer.box.com/reference */

export type BoxType = 'file' | 'folder' | 'web_link'

interface Reference { id: string; type?: string; name?: string }

interface SharedLink {
  url: string
  download_url?: string | null
  effective_access?: string
  unshared_at?: string | null
  is_password_enabled?: boolean
}

export interface BoxItem {
  id: string
  type: BoxType
  name: string
  etag?: string | null
  sha1?: string
  size?: number
  created_at?: string | null
  modified_at?: string | null
  content_created_at?: string | null
  content_modified_at?: string | null
  parent?: Reference | null
  path_collection?: { entries: Reference[] }
  owned_by?: { name?: string; login?: string } | null
  permissions?: { can_download?: boolean; can_upload?: boolean }
  shared_link?: SharedLink | null
  lock?: { id: string; expired_at?: string | null } | null
  version_number?: string
  /** Target of a web link. */
  url?: string
}

export interface BoxVersion {
  id: string
  name?: string
  sha1?: string
  size?: number
  modified_at?: string | null
  created_at?: string | null
  trashed_at?: string | null
  version_number?: string
}

export interface BoxPage<T> { entries: T[]; next_marker?: string | null; total_count?: number }

export interface BoxPart { part_id: string; offset: number; size: number; sha1?: string }

export interface BoxUploadSession { id: string; part_size: number; session_endpoints?: { upload_part?: string } }

export interface BoxErrorBody {
  code?: string
  message?: string
  context_info?: { conflicts?: BoxItem | BoxItem[] }
}

/** Attributes requested for every item; the default response lacks sizes and dates. */
export const ITEM_FIELDS = 'type,id,name,etag,sha1,size,created_at,modified_at,content_created_at,content_modified_at,parent,owned_by,permissions,shared_link,lock,version_number,url'
