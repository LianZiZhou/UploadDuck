import { PassThrough } from 'node:stream'
import type { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import type { DeleteFeature, ListOptions, MkdirOptions, OpOptions, PathRef, ReadOptions, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { runOnce, throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, isDescendant, isFolder, isRoot, joinPath, makeItem } from '../../core/util/paths.ts'
import { SliceStream, emptyStream } from '../../core/util/streams.ts'
import { THROTTLE_RETRIES, backoff } from './api.ts'
import type { CallOptions, DropboxApi } from './api.ts'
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
 * Moves or copies `source` to `target`, which must not exist. `isResult` recognises the result of a request whose reply
 * was lost. Without it that failure is reported: a repetition would find the source gone, or its own copy at the target,
 * and callers that made room for the result must not mistake that for a refusal.
 */
async function relocateOnce(api: DropboxApi, kind: Relocation, source: PathRef, target: string, isResult: ((found: RemoteItem) => boolean) | undefined, { signal, pauseSignal = signal }: Pick<CallOptions, 'signal' | 'pauseSignal'>): Promise<Metadata> {
  const paths = { from_path: pathArgument(source), to_path: target }
  const flags = { autorename: false, ...(kind === 'move' && { allow_ownership_transfer: true }) }
  const call = { signal, pauseSignal, path: source.path, once: true }
  const request = async (): Promise<Metadata> => {
    if (!isFolder(source)) return (await api.rpc<{ metadata: Metadata }>(`files/${kind}_v2`, { ...paths, ...flags }, call)).metadata
    // Large folders take longer than a request may last; the batch endpoints run in the background.
    for (let attempt = 0; ; attempt++) {
      const { entries: [entry] } = await api.job<{ entries: Union[] }>(`files/${kind}_batch_v2`, { entries: [paths], ...flags }, call)
      if (entry?.['.tag'] === 'success') return entry['success'] as Metadata
      if (!entry?.['failure']) throw new BackendError('interoperability', 'Dropbox returned no result', { path: source.path })
      const error = unionError(entry['failure'] as Union, { path: source.path })
      if (!error.tags.includes('too_many_write_operations') || attempt >= THROTTLE_RETRIES) throw error
      await api.pause(backoff(attempt), pauseSignal)
    }
  }
  if (!isResult) return request()
  return runOnce(request, async () => {
    const found = await lookUp(api, target, signal)
    return isResult(toItem(found, target)) ? found : undefined
  }, { retries: api.retries, ...(signal && { signal }) })
}

function lookUp(api: DropboxApi, path: string, signal?: AbortSignal): Promise<Metadata> { return api.rpc<Metadata>('files/get_metadata', { path }, { signal, path }) }

/** Items keep their id when they are moved. */
const withId = (id: string | undefined) => id === undefined ? undefined : (found: RemoteItem) => found.fileId === id

/** Type of the item that occupies the target path; undefined for other failures, e.g. a file in place of a parent folder. */
function occupant(e: unknown): 'file' | 'directory' | undefined {
  if (!(e instanceof DropboxError) || !e.tags.includes('to') || e.tags.at(-2) !== 'conflict') return undefined
  return e.tags.at(-1) === 'folder' ? 'directory' : e.tags.at(-1) === 'file' ? 'file' : undefined
}

function sameItem(path: string): BackendError { return new BackendError('conflict', 'The source and target of the copy are the same', { path }) }

function notFoundAsUndefined(e: unknown): undefined {
  if (!(e instanceof BackendError) || e.code !== 'not-found') throw e
}

/** An item under a temporary name. Its id is not used to address it, because that also leads to it when it was not moved. */
interface Aside { ref: PathRef; id: string | undefined }

/** Gives `aside` the name `path` back and rejects with `reason`. */
async function putBack(api: DropboxApi, { ref, id }: Aside, path: string, reason: unknown): Promise<never> {
  try {
    await relocateOnce(api, 'move', ref, path, withId(id), {})
  } catch (e) {
    // Nothing there: the item is still in its place, or it has reached the target.
    if (!(e instanceof BackendError) || e.code !== 'not-found') {
      throw new BackendError('conflict', `The operation failed, and ${path} could not be put back. Its previous contents are in “${ref.path}”`, { path, cause: reason })
    }
  }
  throw reason
}

/**
 * Gives an item a temporary name based on `path`. The request cannot be cancelled: the server would finish the move
 * nevertheless, and nobody would give the item its name back.
 */
async function stepAside(api: DropboxApi, item: PathRef, path: string, signal?: AbortSignal): Promise<Aside> {
  // Names have at most 255 characters.
  const name = `${basename(path).slice(0, 240).toWellFormed()}.${randomBytes(4).toString('hex')}`
  const ref: PathRef = { path: joinPath(dirname(path), name), type: item.type }
  try {
    // Nobody else uses this name.
    const moved = await relocateOnce(api, 'move', item, ref.path, () => true, { pauseSignal: signal })
    return { ref, id: toItem(moved, ref.path).fileId }
  } catch (e) {
    // The server has refused, so that nothing was moved.
    if (isCanceled(e) || (e instanceof DropboxError && !e.retriable)) throw e
    return putBack(api, { ref, id: item.fileId }, item.path, e)
  }
}

/** Dropbox does not rename when only the case changes, so this takes a detour over a temporary name. */
async function changeCase(api: DropboxApi, source: PathRef, target: string, signal?: AbortSignal): Promise<Metadata> {
  const aside = await stepAside(api, source, target, signal)
  try {
    return await relocateOnce(api, 'move', aside.ref, target, withId(aside.id), { signal })
  } catch (e) {
    return putBack(api, aside, source.path, e)
  }
}

/** Dropbox never replaces. The existing item steps aside and is deleted only after the new one is in place. */
async function replace(api: DropboxApi, existing: PathRef, attempt: () => Promise<Metadata>, signal?: AbortSignal): Promise<Metadata> {
  const { path } = existing
  const aside = await stepAside(api, existing, path, signal)
  let result: Metadata
  try {
    result = await attempt()
  } catch (e) {
    return putBack(api, aside, path, e)
  }
  await remove(api, [aside.ref]).catch((e: unknown) => {
    // Not the original error, which may ask for a repetition of the complete operation.
    throw new BackendError('conflict', `${path} was replaced, but its previous contents could not be deleted. They are in “${aside.ref.path}”`, { path, cause: e })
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
  const attempt = () => relocateOnce(api, kind, source, path, kind === 'move' ? withId(source.fileId) : undefined, { signal })
  try {
    return toItem(await attempt(), path)
  } catch (e) {
    const type = occupant(e)
    if (!type && !(e instanceof DropboxError && e.tags.includes('duplicated_or_nested_paths'))) throw e
    // The id of the source leads to the target when the caller repeats a move that has succeeded.
    if (source.fileId !== undefined) {
      const existing = await stat(api, { path, type: source.type }, options).catch(notFoundAsUndefined)
      if (existing?.fileId === source.fileId) {
        if (kind === 'copy') throw sameItem(path)
        return existing
      }
    }
    // Replacing a parent folder of the source would delete the source as well.
    if (!type || !options.overwrite || isDescendant(from, to)) throw e
    return toItem(await replace(api, { path, type }, attempt, signal), path)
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
  // Whatever cannot be found any more after a lost reply was deleted by that request.
  let lost = false
  for (let attempt = 0; pending.length; attempt++) {
    if (attempt > 0) await api.pause(backoff(attempt), signal)
    let entries: Union[]
    try {
      ({ entries } = await api.job<{ entries: Union[] }>('files/delete_batch', { entries: pending.map(i => ({ path: pathArgument(i) })) }, { signal, once: true }))
    } catch (e) {
      if (!(e instanceof BackendError) || !e.retriable || attempt >= api.retries) throw e
      lost = true
      continue
    }
    const busy: PathRef[] = []
    let failure: BackendError | undefined
    for (const [i, item] of pending.entries()) {
      const entry = entries[i]
      if (entry?.['.tag'] === 'success') { done(item); continue }
      const error = entry?.['failure'] ? unionError(entry['failure'] as Union, { path: item.path }) : new BackendError('interoperability', 'Dropbox returned no result', { path: item.path })
      if (lost && error.code === 'not-found') done(item)
      else if (error.retriable && attempt < THROTTLE_RETRIES) busy.push(item)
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
    const path = pathArgument(first)
    await runOnce(() => api.rpc<unknown>('files/delete_v2', { path }, { signal, path: first.path, once: true }),
      () => lookUp(api, path, signal).then(() => undefined, (e: unknown) => e instanceof BackendError && e.code === 'not-found' ? true : undefined),
      { retries: api.retries, ...(signal && { signal }) })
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
