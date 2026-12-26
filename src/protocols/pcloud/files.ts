import type { Readable } from 'node:stream'
import { PassThrough } from 'node:stream'
import type {
  Checksum, ChecksumAlgorithm, DeleteFeature, ListOptions, OpOptions, PathRef, ReadOptions, RemoteItem, VersioningFeature,
} from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { isDescendant, isFolder, isRoot, joinPath, makeItem, refOf } from '../../core/util/paths.ts'
import { emptyStream } from '../../core/util/streams.ts'
import type { PCloudApi } from './api.ts'
import type { Answer } from './errors.ts'
import type { Checksums, Id, Metadata, MetadataAnswer } from './model.ts'
import { addressOf, bestChecksum, revisionOf, toItem, TRASHED } from './model.ts'

type RelocateOptions = OpOptions & { overwrite?: boolean }

export async function* list(api: PCloudApi, directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const trashed = directory.versionId === TRASHED
  const { metadata } = await api.call<MetadataAnswer>(trashed ? 'trash_list' : 'listfolder', {
    ...addressOf(directory), ...(options.versions && !trashed && { showdeleted: 1 }),
  }, { signal: options.signal, path: directory.path })
  yield (metadata.contents ?? []).map(child => toItem(joinPath(directory.path, child.name), child))
}

/** Folders have no `stat`; without files their listing is small. */
async function folderMetadata(api: PCloudApi, directory: PathRef, options: OpOptions = {}): Promise<Metadata> {
  return (await api.call<MetadataAnswer>('listfolder', { ...addressOf(directory), nofiles: 1 }, { signal: options.signal, path: directory.path })).metadata
}
export async function folderId(api: PCloudApi, path: string, options: OpOptions = {}): Promise<Id> {
  return isRoot(path) ? 0 : (await folderMetadata(api, { path, type: 'directory' }, options)).folderid!
}

export async function stat(api: PCloudApi, ref: PathRef, options: OpOptions = {}): Promise<RemoteItem> {
  const { path } = ref
  const metadata = isFolder(ref) ? await folderMetadata(api, ref, options)
    : (await api.call<MetadataAnswer>('stat', addressOf(ref), { signal: options.signal, path })).metadata
  if (metadata.isdeleted || metadata.isfolder !== isFolder(ref)) throw new BackendError('not-found', undefined, { path })
  return toItem(path, metadata)
}

/** Failures of the connection reach the reader as BackendErrors, and a reader that stops closes the connection. */
function contentOf(body: Readable, path: string, signal?: AbortSignal): Readable {
  const content = new PassThrough()
  body.once('error', e => content.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost', path })))
  content.once('close', () => body.destroy())
  return body.pipe(content)
}

/** Downloads come from other servers, which take part in an address that is valid for a few hours. */
export async function read(api: PCloudApi, file: PathRef, options: ReadOptions = {}): Promise<Readable> {
  const { offset = 0, length, signal } = options
  const { path } = file
  const link = await api.call<Answer & { path: string; hosts: string[] }>('getfilelink', {
    ...addressOf(file), ...revisionOf(file), skipfilename: 1,
  }, { signal, path })
  if (length === 0) return emptyStream()
  const range = rangeHeader(offset, length)
  let failure = new BackendError('interoperability', 'pCloud named no server for this download', { path })
  for (const host of link.hosts) {
    try {
      const response = await api.http.request({ url: `https://${host}${link.path}`, noAuth: true, allow: [416], ...(range && { headers: { range } }), ...(signal && { signal }) })
      if (response.status === 416) { await response.discard(); return emptyStream() } // starts at the end of the file
      if (!range || response.status === 206) return contentOf(response.body, path, signal)
      response.body.destroy()
      throw new BackendError('interoperability', 'The server ignored the requested range', { path })
    } catch (e) {
      if (isCanceled(e)) throw e
      failure = toBackendError(e, { path })
    }
  }
  throw failure
}

export async function mkdir(api: PCloudApi, directory: PathRef, options: OpOptions = {}): Promise<RemoteItem> {
  const { path } = directory
  return toItem(path, (await api.call<MetadataAnswer>('createfolder', { path }, { signal: options.signal, path })).metadata)
}

function assertNotInside(target: PathRef, source: PathRef): void {
  if (target.path === source.path || isDescendant(target.path, source.path)) {
    throw new BackendError('invalid-argument', 'The target is the source itself or inside of it', { path: target.path })
  }
}

export async function move(api: PCloudApi, source: PathRef, target: PathRef, options: RelocateOptions = {}): Promise<RemoteItem> {
  const { signal, overwrite } = options, { path } = target
  assertNotInside(target, source)
  const folder = isFolder(source)
  // Files replace each other without asking.
  if (!folder && !overwrite && await exists(api, { path, type: 'file' }, options)) throw new BackendError('conflict', 'A file with this name already exists', { path })
  const rename = () => api.call<MetadataAnswer>(folder ? 'renamefolder' : 'renamefile', { ...addressOf(source), topath: path }, { signal, path })
  try { return toItem(path, (await rename()).metadata) } catch (e) {
    if (!folder || !overwrite || (e as BackendError).code !== 'conflict') throw e
    await api.call('deletefolderrecursive', { path }, { signal, path })
    return toItem(path, (await rename()).metadata)
  }
}

async function exists(api: PCloudApi, ref: PathRef, options: OpOptions): Promise<boolean> {
  try { await stat(api, ref, options); return true } catch (e) {
    if ((e as BackendError).code === 'not-found') return false
    throw e
  }
}

/** With `overwrite` files are replaced and folders are merged. */
export async function copy(api: PCloudApi, source: PathRef, target: PathRef, options: RelocateOptions = {}): Promise<RemoteItem> {
  const { signal, overwrite } = options, { path } = target
  assertNotInside(target, source)
  const o = { signal, path }
  const keep = overwrite ? {} : { noover: 1 }
  if (!isFolder(source)) {
    return toItem(path, (await api.call<MetadataAnswer>('copyfile', { ...addressOf(source), ...revisionOf(source), topath: path, ...keep }, o)).metadata)
  }
  // A folder is copied into another one under its own name, so the target is created first and gets the contents.
  const { metadata } = await api.call<MetadataAnswer>(overwrite ? 'createfolderifnotexists' : 'createfolder', { path }, o)
  await api.call('copyfolder', { ...addressOf(source), tofolderid: metadata.folderid!, copycontentonly: 1, ...keep }, o)
  return toItem(path, metadata)
}

/** The server moves deleted files to the trash. `clearable` tells whether this login may also remove them from there. */
export function deletion(api: PCloudApi, clearable: boolean): DeleteFeature {
  const clear = (ref: PathRef, id: Id, signal?: AbortSignal) => api.call('trash_clear', { [isFolder(ref) ? 'folderid' : 'fileid']: id }, { signal, path: ref.path })
  const remove = async (ref: PathRef, permanently: boolean, signal?: AbortSignal) => {
    const { path } = ref
    if (isRoot(ref)) throw new BackendError('unsupported', 'The root folder cannot be deleted', { path })
    if (ref.versionId === TRASHED && clearable) { await clear(ref, ref.fileId!, signal); return }
    if (ref.versionId !== undefined) throw new BackendError('unsupported', ref.versionId === TRASHED ? 'pCloud does not allow applications to empty the trash' : 'pCloud cannot delete single revisions', { path })
    // Only the id finds the item in the trash; the answer for folders does not include it.
    let id: Id
    if (isFolder(ref)) {
      id = ref.fileId ?? await folderId(api, path, signal && { signal })
      await api.call('deletefolderrecursive', { folderid: id }, { signal, path })
    } else id = (await api.call<MetadataAnswer>('deletefile', addressOf(ref), { signal, path })).metadata.fileid!
    if (permanently) await clear(ref, id, signal).catch(e => { if ((e as BackendError).code !== 'not-found') throw e })
  }
  const each = (permanently: boolean): DeleteFeature['run'] => async (items, options = {}) => {
    for (const item of items) {
      await remove(item, permanently, options.signal)
      options.onDeleted?.(refOf(item))
    }
  }
  return { recursive: true, run: each(clearable), trash: each(false) }
}

/** Dates are set by copying a file onto itself, which changes nothing else. */
export async function setTimes(api: PCloudApi, item: PathRef, times: { modified?: number; created?: number }, options: OpOptions = {}): Promise<void> {
  const { path } = item
  if (isFolder(item)) throw new BackendError('unsupported', 'pCloud cannot change the dates of folders', { path })
  const { created } = times
  // The creation date is only accepted together with the modification date.
  const modified = times.modified ?? (created !== undefined ? (await stat(api, item, options)).attributes.modified : undefined)
  if (modified === undefined) return
  await api.call('copyfile', { ...addressOf(item), topath: path, ...dateParams(modified, created) }, { signal: options.signal, path })
}

export function dateParams(modified?: number, created?: number): { mtime?: number; ctime?: number } {
  if (modified === undefined) return {}
  return { mtime: Math.floor(modified / 1000), ...(created !== undefined && { ctime: Math.floor(created / 1000) }) }
}

/** Which algorithms are available depends on the region of the account. */
export async function checksum(api: PCloudApi, file: PathRef, algorithm?: ChecksumAlgorithm, options: OpOptions = {}): Promise<Checksum | undefined> {
  const sums = await api.call<Checksums>('checksumfile', { ...addressOf(file), ...revisionOf(file) }, { signal: options.signal, path: file.path })
  if (algorithm === undefined) return bestChecksum(sums)
  return algorithm === 'sha1' || algorithm === 'sha256' || algorithm === 'md5' ? bestChecksum({ [algorithm]: sums[algorithm] }) : undefined
}

interface Revision { revisionid: Id; size: number; hash: Id; created: number }

export function versioning(api: PCloudApi, readOnly = false): VersioningFeature {
  return {
    deletable: false,
    async versions(file, options = {}) {
      const { path } = file
      const { revisions, metadata } = await api.call<MetadataAnswer & { revisions?: Revision[] }>('listrevisions', addressOf(file), { signal: options.signal, path })
      return (revisions ?? []).filter(r => String(r.hash) !== String(metadata.hash)) // that is the current content
        .sort((a, b) => b.created - a.created)
        .map(r => makeItem(path, 'file', { size: r.size, modified: r.created * 1000, etag: String(r.hash), previousVersion: true }, { fileId: String(metadata.fileid), versionId: String(r.revisionid) }))
    },
    ...(!readOnly && { revert: (version, options) => revert(api, version, options) }),
  }
}

/** Restores a revision, or a file or folder from the trash. */
async function revert(api: PCloudApi, version: PathRef, options: OpOptions = {}): Promise<void> {
  const { path, versionId } = version
  if (versionId === undefined) throw new BackendError('invalid-argument', 'This is the current version', { path })
  await api.call(versionId === TRASHED ? 'trash_restore' : 'revertrevision', { ...addressOf(version), ...revisionOf(version) }, { signal: options.signal, path })
}

/** A recursive listing is a single request and cheap for the server, according to the documentation. */
export async function* search(api: PCloudApi, directory: PathRef, query: string, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const { metadata } = await api.call<MetadataAnswer>('listfolder', { ...addressOf(directory), recursive: 1 }, { signal: options.signal, path: directory.path })
  const pattern = globToRegExp(query)
  const folders = [{ path: directory.path, contents: metadata.contents ?? [] }]
  for (let folder; (folder = folders.pop());) {
    const found: RemoteItem[] = []
    for (const child of folder.contents) {
      const path = joinPath(folder.path, child.name)
      if (pattern.test(child.name)) found.push(toItem(path, child))
      if (child.contents) folders.push({ path, contents: child.contents })
    }
    if (found.length) yield found
  }
}
