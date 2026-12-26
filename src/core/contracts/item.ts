/** Remote file model. Everything in this file is plain data and survives structured clone (IPC). */

/** `volume` is a bucket, container, share, drive or other top-level root that is not an ordinary folder. */
export type ItemType = 'file' | 'directory' | 'volume' | 'symlink'

/**
 * Addresses one remote file or folder.
 * `path` is always absolute, `/`-separated, normalised, without a trailing slash (root is `/`).
 * Object stores use `/<bucket>/<key>`.
 */
export interface PathRef {
  path: string
  type: ItemType
  /** Provider file id (Google Drive, Box, DRACOON, OneDrive, pCloud ...). Prefer it over `path` when present. */
  fileId?: string
  /**
   * Provider file id of the folder that contains the item or is going to. Decides between folders of the same name, which
   * Google Drive allows. Set it on refs for new files and folders when the folder has a `fileId`.
   */
  parentId?: string
  /** Version id, set when this ref addresses one specific version. */
  versionId?: string
  /** Bucket/container region when known. */
  region?: string
  /**
   * Vault around the item, and whether it was open when the item was listed. The same path means another file when that has
   * changed. Set by the engine; keep it on refs that are passed on.
   */
  vault?: { path: string; unlocked: boolean }
}

export type ChecksumAlgorithm =
  | 'md5' | 'sha1' | 'sha256' | 'sha384' | 'sha512' | 'crc32' | 'crc32c' | 'crc64nvme'
  | 'dropbox' | 'quickxor' | 'adler32'

export interface Checksum {
  algorithm: ChecksumAlgorithm
  /** Lower-case hex. */
  hash: string
}

export interface AclEntry {
  /** `canonicalUser` id, `email`, `group` uri, `domain`, `owner`, or a provider specific kind. */
  kind: 'canonicalUser' | 'email' | 'group' | 'domain' | 'owner' | 'user' | 'other'
  /** Identifier of the grantee: id, e-mail address, group URI, ... */
  identifier: string
  displayName?: string
  /** Provider role/permission, e.g. `READ`, `FULL_CONTROL`, `OWNER`. */
  role: string
  /** False when the entry cannot be edited or removed. */
  editable?: boolean
}

export interface Acl {
  entries: AclEntry[]
  /** Canned ACL name (e.g. `public-read`) when the ACL is expressed that way. */
  canned?: string
}

export interface EncryptionSetting {
  /** `none`, `AES256`, `aws:kms`, `aws:kms:dsse`, ... */
  algorithm: string
  /** KMS key id or ARN. */
  key?: string
}

export interface ItemAttributes {
  /** Bytes. Undefined when the server does not report it. */
  size?: number
  /** Epoch milliseconds (UTC). */
  modified?: number
  created?: number
  accessed?: number
  etag?: string
  checksum?: Checksum
  /** UNIX mode bits 0..07777 (no file type bits). */
  mode?: number
  owner?: string
  group?: string
  acl?: Acl
  storageClass?: string
  region?: string
  encryption?: EncryptionSetting
  metadata?: Record<string, string>
  contentType?: string
  /** True when this is a previous version (or delete marker) and not the current file. */
  previousVersion?: boolean
  /** True when this version is a delete marker. */
  deleteMarker?: boolean
  trashed?: boolean
  /** True when the provider itself flags the file as hidden (dot files are detected by name). */
  hidden?: boolean
  /** Name shown to the user when it differs from the last path segment. */
  displayName?: string
  lockToken?: string
  /** Web link reported by the provider. */
  link?: string
  /** Provider revision counter or changelog value. */
  revision?: string
  /** Incomplete multipart upload placeholder. */
  incompleteUpload?: boolean
  /** False when known not to be readable / writable; undefined when unknown. */
  readable?: boolean
  writable?: boolean
  /** Provider specific plain-data extras, keyed by protocol id prefix, e.g. `dracoon.encrypted`. */
  custom?: Record<string, string>
}

export interface RemoteItem extends PathRef {
  /** Last path segment. For the root this is `/`. */
  name: string
  /** For symlinks: raw target and, when resolvable, the type of the target. */
  linkTarget?: string
  linkTargetType?: 'file' | 'directory'
  attributes: ItemAttributes
}
