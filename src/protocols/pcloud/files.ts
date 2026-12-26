import type { Readable } from 'node:stream'
import { PassThrough } from 'node:stream'
import type {
  Checksum, ChecksumAlgorithm, DeleteFeature, ListOptions, OpOptions, PathRef, ReadOptions, RemoteItem, VersioningFeature,
} from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { runOnce } from '../../core/util/async.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { isDescendant, isFolder, isRoot, joinPath, makeItem, refOf } from '../../core/util/paths.ts'
import { emptyStream } from '../../core/util/streams.ts'
import type { PCloudApi } from './api.ts'
import type { Answer } from './errors.ts'
import type { Checksums, Id, Metadata, MetadataAnswer } from './model.ts'
import { addressOf, bestChecksum, revisionOf, toItem, TRASHED, trashedId } from './model.ts'

type RelocateOptions = OpOptions & { overwrite?: boolean }

export async function* list(api: PCloudApi, directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const trashed = directory.versionId === TRASHED
  const { metadata } = await api.call<MetadataAnswer>(trashed ? 'trash_list' : 'listfolder', {
    ...(trashed ? trashedId(directory) : addressOf(directory)), ...(options.versions && !trashed && { showdeleted: 1 }),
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

/** Current metadata of a file or folder that is neither deleted nor of the other kind. */
async function metadataFor(api: PCloudApi, ref: PathRef, options: OpOptions = {}): Promise<Metadata> {
  const metadata = isFolder(ref) ? await folderMetadata(api, ref, options)
    : (await api.call<MetadataAnswer>('stat', addressOf(ref), { signal: options.signal, path: ref.path })).metadata
  if (metadata.isdeleted || metadata.isfolder !== isFolder(ref)) throw new BackendError('not-found', undefined, { path: ref.path })
  return metadata
}

export async function stat(api: PCloudApi, ref: PathRef, options: OpOptions = {}): Promise<RemoteItem> {
  return toItem(ref.path, await metadataFor(api, ref, options))
}

async function find(api: PCloudApi, ref: PathRef, options: OpOptions): Promise<RemoteItem | undefined> {
  try { return await stat(api, ref, options) } catch (e) {
    if ((e as BackendError).code === 'not-found') return undefined
    throw e
  }
}
/** The ref with an id, which stays the same when the item is renamed, by us or by others. */
async function identified(api: PCloudApi, ref: PathRef, options: OpOptions): Promise<PathRef> {
  return ref.fileId === undefined ? stat(api, ref, options) : ref
}

/** For requests that would fail when they are repeated after the server has executed them. */
export function once<T>(api: PCloudApi, run: () => Promise<T>, check: () => Promise<T | undefined>, signal?: AbortSignal): Promise<T> {
  return runOnce(run, check, { retries: api.retries, ...(signal && { signal }) })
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

function assertApart(source: PathRef, target: PathRef): void {
  const folder = isFolder(source)
  if (target.path === source.path || (folder && isDescendant(target.path, source.path))) {
    throw new BackendError('invalid-argument', 'The target is the source itself or inside of it', { path: target.path })
  }
  if (folder && isDescendant(source.path, target.path)) throw new BackendError('invalid-argument', 'A folder cannot be replaced by something inside of it', { path: target.path })
}

async function rename(api: PCloudApi, item: PathRef, path: string, signal?: AbortSignal): Promise<RemoteItem> {
  const run = async () => {
    const { metadata } = await api.call<MetadataAnswer>(isFolder(item) ? 'renamefolder' : 'renamefile', { ...addressOf(item), topath: path }, { signal, path, retries: 0 })
    return toItem(path, metadata)
  }
  return once(api, run, async () => {
    const found = await find(api, { path, type: item.type }, signal ? { signal } : {})
    return found?.fileId === item.fileId ? found : undefined
  }, signal)
}

async function removeById(api: PCloudApi, item: PathRef, signal?: AbortSignal): Promise<void> {
  const run = async () => { await api.call(isFolder(item) ? 'deletefolderrecursive' : 'deletefile', addressOf(item), { signal, path: item.path, retries: 0 }); return true }
  await once(api, run, async () => await find(api, item, signal ? { signal } : {}) ? undefined : true, signal)
}

export async function move(api: PCloudApi, source: PathRef, target: PathRef, options: RelocateOptions = {}): Promise<RemoteItem> {
  const { signal, overwrite } = options, { path } = target
  assertApart(source, target)
  const item = await identified(api, source, options)
  const existing = await find(api, { path, type: isFolder(source) ? 'directory' : 'file' }, options)
  if (existing?.fileId === item.fileId) return existing! // somebody else was faster
  if (existing && !overwrite) throw new BackendError('conflict', 'A file with this name already exists', { path })
  if (!existing || !isFolder(source)) return rename(api, item, path, signal) // files replace each other in one step
  const aside = `${path.slice(0, path.lastIndexOf('/') + 100)}.${crypto.randomUUID()}`
  await rename(api, existing, aside, signal)
  let moved: RemoteItem
  try { moved = await rename(api, item, path, signal) } catch (e) { await rename(api, existing, path); throw e }
  await removeById(api, existing, signal)
  return moved
}

/** With `overwrite` files are replaced and folders are merged. */
export async function copy(api: PCloudApi, source: PathRef, target: PathRef, options: RelocateOptions = {}): Promise<RemoteItem> {
  const { signal, overwrite } = options, { path } = target
  assertApart(source, target)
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
  const clear = (ref: PathRef, signal?: AbortSignal) => api.call('trash_clear', trashedId(ref), { signal, path: ref.path })
  const remove = async (ref: PathRef, permanently: boolean, signal?: AbortSignal) => {
    const { path, versionId } = ref
    if (isRoot(ref)) throw new BackendError('unsupported', 'The root folder cannot be deleted', { path })
    if (versionId === TRASHED && clearable) { await clear(ref, signal); return }
    if (versionId !== undefined) throw new BackendError('unsupported', versionId === TRASHED ? 'pCloud does not allow applications to empty the trash' : 'pCloud cannot delete single revisions', { path })
    const item = await identified(api, ref, signal ? { signal } : {})
    await removeById(api, item, signal)
    if (permanently) await clear({ ...refOf(item), versionId: TRASHED }, signal).catch(e => { if ((e as BackendError).code !== 'not-found') throw e })
  }
  const each = (permanently: boolean): DeleteFeature['run'] => async (items, options = {}) => {
    for (const item of items) {
      await remove(item, permanently, options.signal)
      options.onDeleted?.(refOf(item))
    }
  }
  return { recursive: true, run: each(clearable), trash: each(false) }
}

/**
 * Dates are set by copying a file onto itself, which changes nothing else. The target is given as the server knows it,
 * because at the old path of a renamed file there may be another one now.
 */
export async function setTimes(api: PCloudApi, item: PathRef, times: { modified?: number; created?: number }, options: OpOptions = {}): Promise<void> {
  const { path } = item, { created } = times
  if (isFolder(item)) throw new BackendError('unsupported', 'pCloud cannot change the dates of folders', { path })
  if (times.modified === undefined && created === undefined) return
  const { fileid, parentfolderid, name, modified = 0 } = await metadataFor(api, item, options)
  // The creation date is only accepted together with the modification date.
  const dates = dateParams(times.modified ?? modified * 1000, created)
  await api.call('copyfile', { fileid, tofolderid: parentfolderid, toname: name, ...dates }, { signal: options.signal, path })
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
  const trashed = versionId === TRASHED
  await api.call(trashed ? 'trash_restore' : 'revertrevision', trashed ? trashedId(version) : { ...addressOf(version), ...revisionOf(version) }, { signal: options.signal, path })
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
