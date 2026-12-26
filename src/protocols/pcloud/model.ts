import type { Checksum, ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { isFolder, isRoot, makeItem } from '../../core/util/paths.ts'
import type { Params } from './api.ts'
import type { Answer } from './errors.ts'

/** Ids are numbers unless they need more than 53 bits. */
export type Id = number | string

/** https://docs.pcloud.com/structures/metadata.html, dates as Unix timestamps. */
export interface Metadata {
  name: string
  isfolder: boolean
  folderid?: Id
  fileid?: Id
  parentfolderid?: Id
  size?: number
  created?: number
  modified?: number
  hash?: Id
  contenttype?: string
  isdeleted?: boolean
  /** The permissions are only sent for shared files of others. */
  ismine?: boolean
  canread?: boolean
  canmodify?: boolean
  contents?: Metadata[]
}
export interface MetadataAnswer extends Answer { metadata: Metadata }
export interface Checksums { sha1?: string; sha256?: string; md5?: string }

/** `versionId` of deleted files and folders. Revisions have numbers. */
export const TRASHED = 'trash'

/** Identifies an existing file or folder; the id is safer than the path when others rename folders. */
export function addressOf(ref: PathRef): Params {
  if (ref.fileId !== undefined) return { [isFolder(ref) ? 'folderid' : 'fileid']: ref.fileId }
  return isRoot(ref) ? { folderid: 0 } : { path: ref.path }
}

/** Items in the trash are only found by id. Without one, or with that of the root, pCloud would clear or restore all of it. */
export function trashedId(ref: PathRef): Params {
  if (ref.versionId !== TRASHED || !ref.fileId || ref.fileId === '0') throw new BackendError('invalid-argument', 'This item cannot be identified in the trash', { path: ref.path })
  return addressOf(ref)
}

/** Selects a previous version of a file. */
export function revisionOf({ versionId }: PathRef): Params {
  return versionId === undefined || versionId === TRASHED ? {} : { revisionid: versionId }
}

export function attributesOf(meta: Metadata): ItemAttributes {
  return {
    ...(meta.size !== undefined && !meta.isfolder && { size: meta.size }),
    ...(meta.modified !== undefined && { modified: meta.modified * 1000 }),
    ...(meta.created !== undefined && { created: meta.created * 1000 }),
    ...(meta.hash !== undefined && { etag: String(meta.hash) }),
    ...(meta.contenttype !== undefined && { contentType: meta.contenttype }),
    ...(meta.isdeleted && { trashed: true }),
    ...(meta.ismine === false && { ...(meta.canread !== undefined && { readable: meta.canread }), ...(meta.canmodify !== undefined && { writable: meta.canmodify }) }),
  }
}

export function toItem(path: string, meta: Metadata): RemoteItem {
  const id = meta.isfolder ? meta.folderid : meta.fileid
  return makeItem(path, meta.isfolder ? 'directory' : 'file', attributesOf(meta), {
    ...(id !== undefined && { fileId: String(id) }), ...(meta.isdeleted && { versionId: TRASHED }),
  })
}

/** The strongest one: servers in Europe calculate SHA-256, those in the United States MD5, all of them SHA-1. */
export function bestChecksum(sums: Checksums = {}): Checksum | undefined {
  for (const algorithm of ['sha256', 'sha1', 'md5'] as const) if (sums[algorithm]) return { algorithm, hash: sums[algorithm].toLowerCase() }
  return undefined
}
