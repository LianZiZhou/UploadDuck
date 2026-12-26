import type { OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { runOnce } from '../../core/util/async.ts'
import { basename, dirname, encodeRfc3986, joinPath, makeItem, normalizePath } from '../../core/util/paths.ts'
import { dav as davName, isCollection, propertyDate, propertyNumber, propertyText } from '../webdav/multistatus.ts'
import type { DavResource } from '../webdav/multistatus.ts'
import { streamPropfind } from './dav.ts'
import type { DavFiles } from './dav.ts'
import { NC, OC } from './properties.ts'

const PREFIX = 'trash:'

/** Trash that holds the deleted items of one folder. */
export interface TrashOf {
  /** Encoded URL path of the trash collection. */
  root: string
  /** Encoded URL path of the collection that restores what is moved into it (Nextcloud). */
  restore?: string
  /** Path of the folder as the server records it. */
  folder: string
}

/** Refs of deleted items carry the name of the trash entry as version. */
export function isTrashed(ref: PathRef): boolean { return ref.versionId?.startsWith(PREFIX) ?? false }

/** Encoded URL path of a deleted item. */
export function trashHref(ref: PathRef, trash: TrashOf): string { return `${trash.root}/${encodeRfc3986(ref.versionId!.slice(PREFIX.length))}` }

/** Items deleted from `directory`, under their original names. The trash holds those of all folders and can be huge. */
export async function* listTrash(dav: DavFiles, directory: PathRef, trash: TrashOf, { signal }: OpOptions = {}): AsyncGenerator<RemoteItem[]> {
  const ns = dav.flavor === 'nextcloud' ? NC : OC
  const location = { ns, name: 'trashbin-original-location' }
  const size = { ns: OC, name: 'size' }
  const fileid = { ns: OC, name: 'fileid' }
  const names = [davName('resourcetype'), davName('getcontentlength'), davName('getlastmodified'), size, fileid, location]
  const toItem = (r: DavResource): RemoteItem[] => {
    const original = propertyText(r, location)
    if (!original || dirname(normalizePath(original)) !== trash.folder) return []
    const bytes = propertyNumber(r, davName('getcontentlength')) ?? propertyNumber(r, size)
    const modified = propertyDate(r, davName('getlastmodified'))
    const id = propertyText(r, fileid)
    return [makeItem(
      joinPath(directory.path, basename(normalizePath(original))), isCollection(r) ? 'directory' : 'file',
      { trashed: true, ...(bytes !== undefined && { size: bytes }), ...(modified !== undefined && { modified }) },
      { versionId: PREFIX + basename(r.path), ...(id && { fileId: id }) },
    )]
  }
  for await (const resources of streamPropfind(dav, `${trash.root}/`, 1, names, signal)) {
    const items = resources.flatMap(toItem)
    if (items.length) yield items
  }
}

/**
 * Puts a deleted item back in its original place. Existing files are kept: Nextcloud then restores under another name, the
 * others refuse.
 */
export async function restoreTrashed(dav: DavFiles, item: PathRef, trash: TrashOf, options: OpOptions = {}): Promise<void> {
  const destination = trash.restore ? `${dav.origin}${trash.restore}/${encodeRfc3986(basename(item.path))}` : dav.urlFor({ path: item.path, type: item.type }).href
  const url = trashHref(item, trash), signal = options.signal && { signal: options.signal }
  const isGone = async () => (await dav.send({ method: 'PROPFIND', url, headers: { depth: '0' }, allow: [404], ...signal })).status === 404
  const status = await runOnce(async () => (await dav.send({ method: 'MOVE', url, headers: { destination, overwrite: 'F' }, allow: [412], retries: 0, ...signal })).status, async () => await isGone() ? 201 : undefined, { retries: 1, ...signal })
  if (status === 412) throw new BackendError('conflict', 'A file with the same name exists in the original folder', { path: item.path, status: 412 })
}
