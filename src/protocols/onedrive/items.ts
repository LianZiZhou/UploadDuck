import type { ItemAttributes, RemoteItem } from '../../core/contracts/index.ts'
import { makeItem } from '../../core/util/paths.ts'
import type { Drive, DriveItem, DriveItemVersion } from './types.ts'

export interface DriveRef { drive: string; item: string }
/**
 * `target` holds the content. `own` is the entry in the listed folder: the same item, or a shortcut to an item in
 * another drive.
 */
export interface Resolved { own: DriveRef; target: DriveRef }

/** `publication` is not part of the default properties. */
export const SELECT = 'id,name,size,eTag,createdDateTime,lastModifiedDateTime,createdBy,fileSystemInfo,file,folder,package,bundle,root,remoteItem,parentReference,webUrl,publication'
/** Token of a file that is checked out. */
export const CHECKED_OUT = 'checkout'

/** Graph reports quickXorHash as base64, `Checksum` uses hex. */
export function quickXorToHex(base64: string): string { return Buffer.from(base64, 'base64').toString('hex') }

export function itemUrl({ drive, item }: DriveRef): string {
  return `/drives/${encodeURIComponent(drive)}/${item === 'root' ? 'root' : `items/${encodeURIComponent(item)}`}`
}

export function sameItem(a: DriveRef, b: DriveRef): boolean { return a.drive === b.drive && a.item === b.item }

const encodeRef = (ref: DriveRef) => `${ref.drive}/${ref.item}`
function decodeRef(text: string): DriveRef | undefined {
  const i = text.indexOf('/')
  return i > 0 ? { drive: text.slice(0, i), item: text.slice(i + 1) } : undefined
}

/** `<drive>/<item>`, or `<drive>/<shortcut>><drive>/<item>`, so that a file id is usable in any session. */
export function encodeId({ own, target }: Resolved): string {
  return sameItem(own, target) ? encodeRef(target) : `${encodeRef(own)}>${encodeRef(target)}`
}

export function decodeId(id: string): Resolved | undefined {
  const [first = '', second] = id.split('>')
  const own = decodeRef(first)
  const target = second === undefined ? own : decodeRef(second)
  return own && target && { own, target }
}

/** `drive` is the drive the item was requested from, for replies without a parent reference. */
export function resolvedOf(json: DriveItem, drive: string): Resolved {
  const own = { drive: json.parentReference?.driveId ?? drive, item: json.id }
  const remote = json.remoteItem
  return { own, target: remote ? { drive: remote.parentReference?.driveId ?? drive, item: remote.id } : own }
}

export function isFolderItem(json: DriveItem): boolean {
  const item = json.remoteItem ?? json
  // A OneNote notebook is a package: it has children, but neither a folder nor a file facet.
  return !item.file && !!(item.folder ?? item.package ?? item.bundle ?? item.root)
}

/** Undefined for missing dates and for the year 1 that Graph reports for unknown ones. */
export function parseDate(text: string | undefined): number | undefined {
  const ms = text ? Date.parse(text) : NaN
  return ms > 0 ? ms : undefined
}

export function toItem(json: DriveItem, path: string, resolved: Resolved): RemoteItem {
  const item = json.remoteItem ?? json
  const folder = isFolderItem(json)
  const modified = parseDate(item.fileSystemInfo?.lastModifiedDateTime ?? item.lastModifiedDateTime)
  const created = parseDate(item.fileSystemInfo?.createdDateTime ?? item.createdDateTime)
  const hashes = item.file?.hashes
  const etag = item.eTag ?? json.eTag
  const owner = (item.createdBy ?? json.createdBy)?.user?.displayName
  const link = item.webUrl ?? json.webUrl
  const fileId = encodeId(resolved)
  const custom = { ...(item.package && { 'onedrive.package': item.package.type ?? 'unknown' }), ...(fileId.includes('>') && { 'onedrive.remote': 'true' }) }
  const attributes: ItemAttributes = {
    ...(!folder && item.size !== undefined && { size: item.size }),
    ...(modified !== undefined && { modified }),
    ...(created !== undefined && { created }),
    ...(etag && { etag }),
    ...(hashes?.quickXorHash ? { checksum: { algorithm: 'quickxor' as const, hash: quickXorToHex(hashes.quickXorHash) } }
      : hashes?.sha1Hash ? { checksum: { algorithm: 'sha1' as const, hash: hashes.sha1Hash.toLowerCase() } } : {}),
    ...(owner && { owner }),
    ...(item.file?.mimeType && { contentType: item.file.mimeType }),
    ...(link && { link }),
    ...(item.publication?.level === 'checkout' && { lockToken: CHECKED_OUT }),
    ...(Object.keys(custom).length > 0 && { custom }),
  }
  return makeItem(path, folder ? 'directory' : 'file', attributes, { fileId })
}

export function toDriveItem(drive: Drive, path: string): RemoteItem {
  const root = { drive: drive.id, item: 'root' }
  return toVolume(path, drive, encodeId({ own: root, target: root }))
}

/** Drives, sites and groups. */
export function toVolume(path: string, info: { webUrl?: string; displayName?: string; createdDateTime?: string; lastModifiedDateTime?: string }, fileId?: string): RemoteItem {
  const modified = parseDate(info.lastModifiedDateTime)
  const created = parseDate(info.createdDateTime)
  const item = makeItem(path, 'volume', {
    ...(modified !== undefined && { modified }), ...(created !== undefined && { created }), ...(info.webUrl && { link: info.webUrl }),
  }, { ...(fileId && { fileId }) })
  if (info.displayName && info.displayName !== item.name) item.attributes.displayName = info.displayName
  return item
}

export function toVersion(version: DriveItemVersion, path: string, fileId: string): RemoteItem {
  const modified = parseDate(version.lastModifiedDateTime)
  const owner = version.lastModifiedBy?.user?.displayName
  return makeItem(path, 'file', {
    previousVersion: true, revision: version.id,
    ...(version.size !== undefined && { size: version.size }), ...(modified !== undefined && { modified }), ...(owner && { owner }),
  }, { fileId, versionId: version.id })
}
