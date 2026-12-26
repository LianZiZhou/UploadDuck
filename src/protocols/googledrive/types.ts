/** The parts of the Drive API v3 resources that are used here. 64-bit integers arrive as strings. */
export interface DriveFile {
  id: string
  name: string
  mimeType: string
  size?: string
  modifiedTime?: string
  createdTime?: string
  viewedByMeTime?: string
  md5Checksum?: string
  sha1Checksum?: string
  sha256Checksum?: string
  parents?: string[]
  trashed?: boolean
  explicitlyTrashed?: boolean
  /** Only set for items in shared drives. */
  driveId?: string
  version?: string
  headRevisionId?: string
  webViewLink?: string
  resourceKey?: string
  shortcutDetails?: { targetId?: string; targetMimeType?: string; targetResourceKey?: string }
  capabilities?: { canEdit?: boolean; canDownload?: boolean; canAddChildren?: boolean; canListChildren?: boolean; canReadRevisions?: boolean }
  /** Neither of them is set for items in shared drives. */
  owners?: DriveUser[]
  ownedByMe?: boolean
  properties?: Record<string, string>
  appProperties?: Record<string, string>
}
export interface DriveUser { displayName?: string; emailAddress?: string }
export interface SharedDrive { id: string; name: string; createdTime?: string; hidden?: boolean; capabilities?: { canAddChildren?: boolean; canListChildren?: boolean } }
export interface Revision { id: string; modifiedTime?: string; size?: string; md5Checksum?: string; lastModifyingUser?: DriveUser }
export interface About { user?: DriveUser; storageQuota?: { limit?: string; usage?: string } }

export const GOOGLE_TYPE = 'application/vnd.google-apps.'
export const FOLDER = GOOGLE_TYPE + 'folder'
export const SHORTCUT = GOOGLE_TYPE + 'shortcut'

export const FILE_FIELDS = [
  'id', 'name', 'mimeType', 'size', 'modifiedTime', 'createdTime', 'viewedByMeTime', 'md5Checksum', 'parents', 'trashed', 'explicitlyTrashed',
  'driveId', 'version', 'headRevisionId', 'webViewLink', 'resourceKey', 'shortcutDetails(targetId,targetMimeType,targetResourceKey)',
  'capabilities(canEdit,canDownload,canAddChildren,canListChildren,canReadRevisions)', 'owners(displayName,emailAddress)', 'ownedByMe',
].join(',')
