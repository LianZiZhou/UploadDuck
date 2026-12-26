/** Objects of the Storegate API, reduced to the fields in use. */

export const FLAG = { folder: 1, shared: 2, locked: 4, hidden: 512 } as const
/** What to do when the target of an upload, move or copy exists. */
export const CONFLICT = { fail: 0, overwrite: 1 } as const
/** Rights of the user on a file; -1 stands for unknown. */
export const PERMISSION = { noAccess: 0, readOnly: 1, readWrite: 2 } as const
export const ROOT_TYPE = { files: 0, common: 1 } as const
export const SHARE_AUTH = { none: 0, password: 1 } as const

export interface StoregateFile {
  id: string
  name: string
  /** Path on the server, starting with the path of a root folder. */
  path?: string
  size?: number
  created?: string
  modified?: string
  flags?: number
  permission?: number
}
export interface FilePage { files: StoregateFile[]; totalRowCount: number; parent?: StoregateFile | null }
export interface RootFolder { name: string; path: string; rootFolderType: number }
/** Version 0 is the current content. */
export interface FileVersion { version: number; size?: number; modified?: string; uploaded?: string }
export interface Configuration { hasRecycleBin?: boolean; hasVersioning?: boolean; allowShare?: boolean; isShareProtectionRequired?: boolean }
export interface AccountStorage { available: number; usedMyFiles?: number; usedVersions?: number; usedBackup?: number; usedRecyclebin?: number }
export interface FileLock { lockId?: string }
/** Lock token of files whose lock id is only known to the server. */
export const LOCKED = 'locked'
export interface ShareSettings {
  password: string
  /** -1 is unlimited. */
  accessLimit: number
  accessUntil: string | null
  allowDownload: boolean
  allowUpload: boolean
  /** Uploaded files are only visible to the owner of the folder. */
  uploadHideContents: boolean
  authMethod: number
  allowOfficeOnline: boolean
  allowOfficeOnlineEdit: boolean
  bankIDContacts: unknown[]
  hideSharerName: boolean
  uploadNotificationEmails: string[]
  allowComments: boolean
}
export interface FileShare extends ShareSettings { id: string; url: string }
/** User information of the identity server: where the API and the web site of this account are. */
export interface UserInfo { web_url_api?: string; web_url_web?: string }
