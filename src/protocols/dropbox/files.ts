import { PassThrough } from 'node:stream'
import type { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import type { DeleteFeature, ListOptions, MkdirOptions, OpOptions, PathRef, ReadOptions, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, isDescendant, isFolder, isRoot, joinPath, makeItem } from '../../core/util/paths.ts'
import { SliceStream, emptyStream } from '../../core/util/streams.ts'
import { THROTTLE_RETRIES, backoff } from './api.ts'
import type { DropboxApi } from './api.ts'
import { DropboxError, unionError } from './errors.ts'
import { comparable, locate, pathArgument, toItem } from './model.ts'
import type { FolderMetadata, Metadata, Union } from './model.ts'

const LIST_LIMIT = 1000
const SEARCH_LIMIT = 1000
const DELETE_LIMIT = 1000

interface Page { entries: Metadata[]; cursor: string; has_more: boolean }

export async function* list(api: DropboxApi, directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const call = { signal: options.signal, path: directory.path }
  const versions = options.versions === true
  // An entry that changes while the folder is being listed is reported again by a later page.
  const seen = new Set<string>()
  let page = await api.rpc<Page>('files/list_folder', { path: pathArgument(directory), include_deleted: versions, limit: LIST_LIMIT }, call)
  for (;;) {
    const items: RemoteItem[] = []
    for (const entry of page.entries) {
      const key = comparable(entry.name)
      if (seen.has(key) || (entry['.tag'] === 'deleted' && !versions)) continue
      seen.add(key)
      items.push(toItem(entry, joinPath(directory.path, entry.name)))
    }
    if (items.length) yield items
    if (!page.has_more) return
    page = await api.rpc<Page>('files/list_folder/continue', { cursor: page.cursor }, call)
  }
}

export async function stat(api: DropboxApi, ref: PathRef, options: OpOptions = {}): Promise<RemoteItem> {
  if (isRoot(ref)) {
    // The server has no metadata for the root folder.
    throwIfAborted(options.signal)
    return makeItem('/', 'directory')
  }
  const metadata = await api.rpc<Metadata>('files/get_metadata', { path: pathArgument(ref) }, { signal: options.signal, path: ref.path })
  const item = toItem(metadata, locate(ref, metadata))
  if (ref.versionId === undefined) return item
  return { ...item, versionId: ref.versionId, attributes: { ...item.attributes, previousVersion: true } }
}

export async function read(api: DropboxApi, file: PathRef, options: ReadOptions = {}): Promise<Readable> {
  const { offset = 0, length, signal } = options
  if (length === 0) return emptyStream()
  let response
  try {
    response = await api.download('files/download', { path: pathArgument(file) }, { signal, path: file.path, offset, length })
  } catch (e) {
    // There is nothing left to read at the end of the file.
    if (e instanceof BackendError && e.status === 416) return emptyStream()
    throw e
  }
  // The server may ignore the range and send the complete file.
  const slice = response.status !== 206 && (offset > 0 || length !== undefined)
  const out = slice ? new SliceStream(offset, length) : new PassThrough()
  const { body } = response
  body.once('error', e => out.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost', path: file.path })))
  out.once('close', () => body.destroy())
  return body.pipe(out)
}

export async function mkdir(api: DropboxApi, directory: PathRef, options: MkdirOptions = {}): Promise<RemoteItem> {
  const { metadata } = await api.rpc<{ metadata: FolderMetadata }>('files/create_folder_v2', { path: directory.path, autorename: false },
    { signal: options.signal, path: directory.path })
  return toItem({ ...metadata, '.tag': 'folder' }, directory.path)
}

// ---- move and copy

type Relocation = 'move' | 'copy'

/**
 * A lost reply is reported and not followed by a repetition, which would find the source gone, or its own result at the
 * target. Callers that made room for the result must not mistake that for a refusal.
 */
async function relocateOnce(api: DropboxApi, kind: Relocation, source: PathRef, target: string, signal?: AbortSignal): Promise<Metadata> {
  const paths = { from_path: pathArgument(source), to_path: target }
  const flags = { autorename: false, ...(kind === 'move' && { allow_ownership_transfer: true }) }
  const call = { signal, path: source.path, once: true }
  if (!isFolder(source)) return (await api.rpc<{ metadata: Metadata }>(`files/${kind}_v2`, { ...paths, ...flags }, call)).metadata
  // Large folders take longer than a request may last; the batch endpoints run in the background.
  for (let attempt = 0; ; attempt++) {
    const { entries: [entry] } = await api.job<{ entries: Union[] }>(`files/${kind}_batch_v2`, { entries: [paths], ...flags }, call)
    if (entry?.['.tag'] === 'success') return entry['success'] as Metadata
    if (!entry?.['failure']) throw new BackendError('interoperability', 'Dropbox returned no result', { path: source.path })
    const error = unionError(entry['failure'] as Union, { path: source.path })
    if (!error.tags.includes('too_many_write_operations') || attempt >= THROTTLE_RETRIES) throw error
    await api.pause(backoff(attempt), signal)
  }
}

/** Type of the item that occupies the target path; undefined for other failures, e.g. a file in place of a parent folder. */
function occupant(e: unknown): 'file' | 'directory' | undefined {
  if (!(e instanceof DropboxError) || !e.tags.includes('to') || e.tags.at(-2) !== 'conflict') return undefined
  return e.tags.at(-1) === 'folder' ? 'directory' : e.tags.at(-1) === 'file' ? 'file' : undefined
}

function sameItem(path: string): BackendError { return new BackendError('conflict', 'The source and target of the copy are the same', { path }) }

function notFoundAsUndefined(e: unknown): undefined {
  if (!(e instanceof BackendError) || e.code !== 'not-found') throw e
}

/** Moves the contents of `aside` back to `path` and reports why they had to be moved away. */
async function putBack(api: DropboxApi, aside: PathRef, path: string, reason: unknown): Promise<never> {
  try {
    await relocateOnce(api, 'move', aside, path)
  } catch (e) {
    // Nothing there: the item is still in its place, or it has reached the target.
    if (!(e instanceof BackendError) || e.code !== 'not-found') {
      throw new BackendError('conflict', `The operation failed, and ${path} could not be put back. Its previous contents are in “${aside.path}”`, { path, cause: reason })
    }
  }
  throw reason
}

/**
 * Moves an item out of the way. This cannot be cancelled: the server would finish the move nevertheless, and nobody
 * would give the item its name back.
 */
async function stepAside(api: DropboxApi, item: PathRef, path: string): Promise<PathRef> {
  // Names have at most 255 characters.
  const name = `${basename(path).slice(0, 240).toWellFormed()}.${randomBytes(4).toString('hex')}`
  const aside: PathRef = { path: joinPath(dirname(path), name), type: item.type }
  try {
    await relocateOnce(api, 'move', item, aside.path)
    return aside
  } catch (e) {
    // The server has refused, so that nothing was moved.
    if (e instanceof DropboxError && !e.retriable) throw e
    return putBack(api, aside, item.path, e)
  }
}

/** Dropbox does not rename when only the case changes, so this takes a detour over a temporary name. */
async function changeCase(api: DropboxApi, source: PathRef, target: string, signal?: AbortSignal): Promise<Metadata> {
  const aside = await stepAside(api, source, target)
  try {
    return await relocateOnce(api, 'move', aside, target, signal)
  } catch (e) {
    return putBack(api, aside, source.path, e)
  }
}

/** Dropbox never replaces. The existing item steps aside and is deleted only after the new one is in place. */
async function replace(api: DropboxApi, kind: Relocation, source: PathRef, existing: PathRef, signal?: AbortSignal): Promise<Metadata> {
  const aside = await stepAside(api, existing, existing.path)
  let result: Metadata
  try {
    result = await relocateOnce(api, kind, source, existing.path, signal)
  } catch (e) {
    return putBack(api, aside, existing.path, e)
  }
  await remove(api, [aside]).catch((e: unknown) => {
    if (e instanceof BackendError && e.code === 'not-found') return
    // Not the original error, which may ask for a repetition of the complete operation.
    throw new BackendError('conflict', `${existing.path} was replaced, but its previous contents could not be deleted. They are in “${aside.path}”`, { path: existing.path, cause: e })
  })
  return result
}

export async function relocate(api: DropboxApi, kind: Relocation, source: PathRef, target: PathRef, options: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
  const { signal } = options
  const { path } = target
  const from = comparable(source.path), to = comparable(path)
  if (from === to) {
    if (kind === 'copy') throw sameItem(path)
    if (source.path === path) return stat(api, source, options)
    return toItem(await changeCase(api, source, path, signal), path)
  }
  try {
    return toItem(await relocateOnce(api, kind, source, path, signal), path)
  } catch (e) {
    const type = occupant(e)
    if (!type && !(e instanceof DropboxError && e.tags.includes('duplicated_or_nested_paths'))) throw e
    // The id of the source leads to the target when an earlier attempt succeeded and its reply was lost.
    if (source.fileId !== undefined) {
      const existing = await stat(api, { path, type: source.type }, options).catch(notFoundAsUndefined)
      if (existing?.fileId === source.fileId) {
        if (kind === 'copy') throw sameItem(path)
        return existing
      }
    }
    // Replacing a parent folder of the source would delete the source as well.
    if (!type || !options.overwrite || isDescendant(from, to)) throw e
    return toItem(await replace(api, kind, source, { path, type }, signal), path)
  }
}

// ---- delete

/** Drops everything that disappears together with one of its parent folders. */
function topLevel(items: PathRef[]): PathRef[] {
  const paths = new Set(items.map(i => i.path))
  return items.filter(item => {
    for (let p = item.path; p !== '/';) {
      p = dirname(p)
      if (paths.has(p)) return false
    }
    return true
  })
}

async function removeBatch(api: DropboxApi, items: PathRef[], done: (item: PathRef) => void, signal?: AbortSignal): Promise<void> {
  let pending = items
  for (let attempt = 0; pending.length; attempt++) {
    if (attempt > 0) await api.pause(backoff(attempt), signal)
    const { entries } = await api.job<{ entries: Union[] }>('files/delete_batch', { entries: pending.map(i => ({ path: pathArgument(i) })) }, { signal })
    const busy: PathRef[] = []
    let failure: BackendError | undefined
    for (const [i, item] of pending.entries()) {
      const entry = entries[i]
      if (entry?.['.tag'] === 'success') { done(item); continue }
      const error = entry?.['failure'] ? unionError(entry['failure'] as Union, { path: item.path }) : new BackendError('interoperability', 'Dropbox returned no result', { path: item.path })
      if (error.retriable && attempt < THROTTLE_RETRIES) busy.push(item)
      else failure ??= error
    }
    if (failure) throw failure
    pending = busy
  }
}

export async function remove(api: DropboxApi, items: PathRef[], options: Parameters<DeleteFeature['run']>[1] = {}): Promise<void> {
  const { signal, onDeleted } = options
  if (items.some(i => i.versionId !== undefined)) throw new BackendError('unsupported', 'Dropbox cannot delete single versions of a file')
  const roots = topLevel(items)
  const done = (root: PathRef) => {
    onDeleted?.(root)
    if (roots.length < items.length) for (const item of items) if (isDescendant(item.path, root.path)) onDeleted?.(item)
  }
  const [first] = roots
  // Deleting a folder may take longer than a request; the batch runs in the background.
  if (first && roots.length === 1 && !isFolder(first)) {
    await api.rpc('files/delete_v2', { path: pathArgument(first) }, { signal, path: first.path })
    return done(first)
  }
  for (let i = 0; i < roots.length; i += DELETE_LIMIT) await removeBatch(api, roots.slice(i, i + DELETE_LIMIT), done, signal)
}

// ---- search

interface Matches { matches: { metadata: Union }[]; has_more: boolean; cursor?: string | null }

export async function* search(api: DropboxApi, directory: PathRef, query: string, options: OpOptions = {}): AsyncGenerator<RemoteItem[]> {
  const call = { signal: options.signal, path: directory.path }
  const seen = new Set<string>()
  let page = await api.rpc<Matches>('files/search_v2', {
    query, options: { path: pathArgument(directory), max_results: SEARCH_LIMIT, file_status: 'active', filename_only: true },
  }, call)
  for (;;) {
    const items: RemoteItem[] = []
    for (const match of page.matches) {
      const metadata = match.metadata['metadata'] as Metadata | undefined
      // Pages may repeat matches. Items without a path belong to shared folders that are not mounted.
      if (metadata?.path_display === undefined || metadata['.tag'] === 'deleted') continue
      const key = comparable(metadata.path_display)
      if (seen.has(key) || key === comparable(directory.path)) continue
      seen.add(key)
      // The case of parent folders is not reliable in `path_display`.
      const inside = isDescendant(key, comparable(directory.path)) && !isRoot(directory)
      items.push(toItem(metadata, inside ? directory.path + metadata.path_display.slice(directory.path.length) : metadata.path_display))
    }
    if (items.length) yield items
    if (!page.has_more || !page.cursor) return
    page = await api.rpc<Matches>('files/search/continue_v2', { cursor: page.cursor }, call)
  }
}
