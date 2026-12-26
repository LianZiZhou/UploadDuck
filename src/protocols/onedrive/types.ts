/** The parts of Microsoft Graph v1.0 resources that are used here. */
export interface Identity { id?: string; displayName?: string; email?: string }
export interface IdentitySet { user?: Identity; group?: Identity; application?: Identity }
export interface ItemReference { driveId?: string; driveType?: string; id?: string; name?: string; path?: string; siteId?: string }
export interface FileSystemInfo { createdDateTime?: string; lastModifiedDateTime?: string }

export interface DriveItem {
  id: string
  name?: string
  size?: number
  eTag?: string
  cTag?: string
  createdDateTime?: string
  lastModifiedDateTime?: string
  createdBy?: IdentitySet
  webUrl?: string
  fileSystemInfo?: FileSystemInfo
  parentReference?: ItemReference
  file?: { mimeType?: string; hashes?: { quickXorHash?: string; sha1Hash?: string } }
  folder?: { childCount?: number }
  package?: { type?: string }
  bundle?: object
  root?: object
  shared?: { scope?: string }
  publication?: { level?: string; checkedOutBy?: IdentitySet }
  /** Set on entries that point to an item in another drive. */
  remoteItem?: DriveItem
}

export interface Drive {
  id: string
  name?: string
  driveType?: string
  webUrl?: string
  createdDateTime?: string
  lastModifiedDateTime?: string
  owner?: IdentitySet
  quota?: { used?: number; remaining?: number; total?: number }
}

export interface Site {
  id: string
  name?: string
  displayName?: string
  webUrl?: string
  isPersonalSite?: boolean
  createdDateTime?: string
  lastModifiedDateTime?: string
}

export interface Group { id: string; displayName?: string | null; groupTypes?: string[] | null }

export interface DriveItemVersion { id: string; size?: number; lastModifiedDateTime?: string; lastModifiedBy?: IdentitySet }

export interface Permission { id: string; hasPassword?: boolean; expirationDateTime?: string; link?: { type?: string; scope?: string; webUrl?: string } }

export interface UploadSession { uploadUrl?: string; expirationDateTime?: string; nextExpectedRanges?: string[] }

export interface GraphError { code?: string; message?: string; innerError?: GraphError; innererror?: GraphError; details?: GraphError[] }

export interface CopyStatus { status?: string; resourceId?: string; percentageComplete?: number; error?: GraphError }

export interface Collection<T> { value: T[]; '@odata.nextLink'?: string }
