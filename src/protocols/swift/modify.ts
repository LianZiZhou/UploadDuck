import type { DeleteFeature, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { mapLimit, sleep, throwIfAborted } from '../../core/util/async.ts'
import { isDescendant, isRoot, keyOf, makeItem, volumeOf } from '../../core/util/paths.ts'
import { hasChildren } from './browse.ts'
import { archiveContainer, cleansSegments, createSegmentsContainer, discardSegments, existingRows, hasSegments, inspectObject, ownSegments, PARALLEL, putManifest, readManifest, removeObjects, segmentName, segmentPrefix, segmentsContainer, serverCopy, staleSegments, uncertain, versioningOf } from './segments.ts'
import type { Leftovers, ObjectInfo } from './segments.ts'
import type { ObjectPlace, Place, SwiftStore } from './store.ts'
import { deleteVersion } from './versions.ts'

// ---- delete

export async function remove(store: SwiftStore, items: PathRef[], options: Parameters<DeleteFeature['run']>[1] = {}): Promise<void> {
  const { signal, onDeleted } = options
  throwIfAborted(signal)
  const files = items.filter(i => i.versionId === undefined && i.type !== 'directory' && keyOf(i.path))
  if (files.length) {
    const places = await mapLimit(files, PARALLEL, f => store.locate(f, signal, true))
    const failures = await removeFiles(store, places, signal)
    const failed = new Set(failures.map(f => f.place))
    files.forEach((file, i) => { if (!failed.has(places[i]!)) onDeleted?.(file) })
    if (failures.length) throw failures[0]!.error
  }
  for (const item of items.filter(i => !files.includes(i))) {
    if (isRoot(item)) throw new BackendError('invalid-argument', 'The account cannot be deleted', { path: '/' })
    if (item.versionId !== undefined) await deleteVersion(store, item, signal)
    else if (keyOf(item.path)) await removeFolder(store, await store.locate(item, signal, true), signal)
    else await removeContainer(store, await store.locate(item, signal, true), signal)
    onDeleted?.(item)
  }
}

/** Deletes files, and the segments of those that are large objects unless `keepSegments`. */
async function removeFiles(store: SwiftStore, places: ObjectPlace[], signal?: AbortSignal, keepSegments = false) {
  const leftovers = keepSegments ? [] : await mapLimit(places, PARALLEL, p => staleSegments(store, p, signal))
  const failures = await removeObjects(store, places, signal)
  const failed = new Set(failures.map(f => f.place))
  await discardSegments(store, leftovers.filter((_, i) => !failed.has(places[i]!)).flat(), signal)
  return failures
}

/** Deletes everything whose name starts with `prefix`. */
async function removePrefix(store: SwiftStore, { region, container }: ObjectPlace, prefix: string, signal?: AbortSignal, keepSegments = false): Promise<void> {
  for await (const rows of store.rows({ region, container }, prefix ? { prefix } : {}, signal)) {
    const [failure] = await removeFiles(store, rows.filter(r => r.name).map(r => ({ region, container, key: r.name! })), signal, keepSegments)
    if (failure) throw failure.error
  }
}

async function removeFolder(store: SwiftStore, place: ObjectPlace, signal?: AbortSignal): Promise<void> {
  await removePrefix(store, place, place.key + '/', signal)
  // A file may have the same name as the folder.
  if (!(await inspectObject(store, place, signal))?.directory) return
  const [failure] = await removeObjects(store, [place], signal)
  if (failure) throw failure.error
}

async function removeContainer(store: SwiftStore, place: ObjectPlace, signal?: AbortSignal): Promise<void> {
  const container = { region: place.region, container: place.container }
  const signals = signal && { signal }
  store.touch(place)
  const versioning = await versioningOf(store, place, signal)
  // Versions in an archive outlive their container, and those of large files need the segments.
  const archived = await hasRows(store, { ...container, container: archiveContainer(place.container) }, signal) || versioning?.kind === 'archive' && await hasRows(store, { ...container, container: versioning.container }, signal)
  // An archive would bring back the previous version of every deleted file.
  if (versioning?.kind === 'archive') await store.send(container, { method: 'POST', headers: { 'x-remove-versions-location': 'x' }, ...signals })
  if (versioning?.kind === 'objects') {
    if (versioning.enabled) await store.send(container, { method: 'POST', headers: { 'x-versions-enabled': 'false' }, ...signals })
    for await (const rows of store.rows(container, { versions: '' }, signal)) {
      const [failure] = await removeObjects(store, rows.filter(r => r.name).map(r => ({ ...container, key: r.name!, version: r.version_id ?? 'null' })), signal)
      if (failure) throw failure.error
    }
  }
  store.touch(place)
  for (let attempt = 0; ; attempt++) {
    await removePrefix(store, place, '', signal, archived)
    try { await store.send(container, { method: 'DELETE', allow: [404], ...signals }); break } catch (e) {
      // Listings lag behind on busy clusters.
      if (toBackendError(e).code !== 'conflict' || attempt >= 2) throw e
      await sleep(1000, signal)
    }
  }
  store.forget(place)
  if (archived || !cleansSegments(store)) return
  // Unfinished uploads and versions may have left segments, which nothing refers to any more.
  const segments = { region: place.region, container: segmentsContainer(place.container), key: '' }
  try {
    await removePrefix(store, segments, '', signal)
    await store.send(segments, { method: 'DELETE', allow: [404], ...signals })
  } catch (e) {
    const error = toBackendError(e)
    if (isCanceled(error)) throw error
    if (error.code !== 'not-found') store.log.warn('Segments of a deleted container could not be removed', { reason: error.message })
  }
}

/** Also true when the user must not look. */
async function hasRows(store: SwiftStore, place: Place, signal?: AbortSignal): Promise<boolean> {
  try { for await (const _ of existingRows(store, place, undefined, signal)) return true } catch (e) { if (toBackendError(e).code !== 'access-denied') throw e; return true }
  return false
}

// ---- copy and move

type TransferOptions = OpOptions & { overwrite?: boolean }

/** A new name in the same container is in the same region. */
function targetOf(source: PathRef, target: PathRef): PathRef {
  const region = target.region ?? (volumeOf(source.path) === volumeOf(target.path) ? source.region : undefined)
  return { path: target.path, type: target.type, ...(region !== undefined && { region }) }
}

export function transferSupported(store: SwiftStore, source: PathRef, target: PathRef): boolean {
  const region = store.peek(source)
  return region !== undefined && region === store.peek(targetOf(source, target)) && !!keyOf(source.path) && !!keyOf(target.path)
}

export async function transfer(store: SwiftStore, source: PathRef, target: PathRef, move: boolean, { overwrite = false, signal }: TransferOptions = {}): Promise<RemoteItem> {
  throwIfAborted(signal)
  const from = await store.locate(source, signal, move), to = await store.locate(targetOf(source, target), signal, true)
  if (!from.key || !to.key) throw new BackendError('unsupported', 'Containers cannot be copied or renamed', { path: source.path })
  if (from.region !== to.region) throw new BackendError('unsupported', 'The server cannot copy files between regions', { path: source.path })
  if (move && source.versionId !== undefined) throw new BackendError('unsupported', 'Previous versions cannot be moved', { path: source.path })
  if (source.path === target.path && source.versionId === undefined || source.type === 'directory' && isDescendant(target.path, source.path)) throw new BackendError('invalid-argument', 'Source and target are the same or contain each other', { path: target.path })
  const info = await inspectObject(store, from, signal)
  const folder = source.type === 'directory' || info?.directory
  const existing = await inspectObject(store, to, signal)
  if (!overwrite && (existing || folder && await hasChildren(store, to, signal))) throw new BackendError('conflict', undefined, { path: target.path })
  const region = to.region.region === undefined ? {} : { region: to.region.region }
  if (folder) {
    await transferFolder(store, from, to, info?.directory === true, move, signal)
    return makeItem(target.path, 'directory', { ...region }, region)
  }
  if (!info) throw new BackendError('not-found', undefined, { path: source.path, status: 404 })
  const stale = await ownSegments(store, to, existing, signal)
  const obsolete = await transferObject(store, from, to, info, move, signal)
  if (move) {
    const [failure] = await removeObjects(store, [from], signal)
    if (failure) throw failure.error
  }
  await discardSegments(store, [...stale, ...obsolete], signal)
  return makeItem(target.path, 'file', { size: info.size, ...region }, region)
}

/** Copies one object. Returns the segments that become obsolete once the source of a move is deleted. */
async function transferObject(store: SwiftStore, from: ObjectPlace, to: ObjectPlace, info: ObjectInfo, move: boolean, signal?: AbortSignal): Promise<Leftovers[]> {
  const options = signal ? { signal } : {}
  if (move && info.link) { await serverCopy(store, { ...from, ...(info.version !== undefined && { version: info.version }) }, to, { link: true, ...options }); return [] }
  // Renaming keeps the segments. Not so in another container with its own readers, nor with versioning, where the old
  // manifest stays and would lose its segments together with the new one.
  if (move && info.large && from.container === to.container && !await versioningOf(store, from, signal)) { await serverCopy(store, from, to, { manifest: true, ...options }); return [] }
  if (info.large && info.size > from.region.capabilities.maxFileSize) await copySegments(store, from, to, info, signal)
  else await serverCopy(store, from, to, options)
  return move ? ownSegments(store, from, info, signal) : []
}

/** Objects above the limit for a single copy get segments of their own. */
async function copySegments(store: SwiftStore, from: ObjectPlace, to: ObjectPlace, info: ObjectInfo, signal?: AbortSignal): Promise<void> {
  const { segments } = await readManifest(store, from, info, signal)
  if (!to.region.capabilities.slo || segments.some(s => !s.plain)) throw new BackendError('unsupported', 'The server cannot copy this large file. Download and upload it again instead.', { path: `/${from.container}/${from.key}` })
  const container = await createSegmentsContainer(store, to, signal)
  const prefix = segmentPrefix(to.key, info.size)
  const copies = segments.map((_, i) => ({ region: to.region, container, key: segmentName(prefix, i + 1) }))
  const running: Promise<unknown>[] = []
  let joining = false
  try {
    const entries = await mapLimit(segments, 4, async (segment, i) => {
      throwIfAborted(signal)
      const copy = serverCopy(store, segment, copies[i]!)
      running.push(copy)
      const etag = await untilAborted(copy, signal)
      return { path: `/${container}/${copies[i]!.key}`, size_bytes: segment.size, ...(etag && { etag }) }
    })
    joining = true
    await putManifest(store, to, entries, info.headers, signal)
  } catch (e) {
    // After a timeout the server may still be joining the copies.
    if (!joining || !uncertain(e)) {
      // The server finishes what it has begun. Copies that appear after the deletion would stay for ever.
      const discarded = Promise.allSettled(running).then(() => discardSegments(store, [{ owner: to, segments: copies, signatures: [] }], AbortSignal.timeout(10_000)))
      if (!signal?.aborted) await discarded
    }
    throw e
  }
}

async function transferFolder(store: SwiftStore, from: ObjectPlace, to: ObjectPlace, placeholder: boolean, move: boolean, signal?: AbortSignal): Promise<void> {
  const { region } = from
  let found = placeholder
  if (placeholder) await serverCopy(store, from, to, signal && { signal })
  const segmented = await hasSegments(store, region, signal)
  for await (const rows of store.rows({ region, container: from.container }, { prefix: from.key + '/' }, signal)) {
    found = true
    const places: ObjectPlace[] = []
    const obsolete = await mapLimit(rows, PARALLEL, async ({ name = '', bytes: size = 0, symlink_path, version_symlink }, i) => {
      const place = places[i] = { region, container: from.container, key: name }
      const target = { region, container: to.container, key: to.key + name.slice(from.key.length) }
      const info = segmented || size > region.capabilities.maxFileSize || version_symlink && !size ? await inspectObject(store, place, signal) : undefined
      const stale = await staleSegments(store, target, signal)
      return [...stale, ...await transferObject(store, place, target, info ?? { large: undefined, size, directory: false, link: symlink_path !== undefined && !version_symlink, headers: {} }, move, signal)]
    })
    if (move) {
      const [failure] = await removeObjects(store, places, signal)
      if (failure) throw failure.error
    }
    await discardSegments(store, obsolete.flat(), signal)
  }
  if (!found) throw new BackendError('not-found', undefined, { path: `/${from.container}/${from.key}`, status: 404 })
  if (move && placeholder) await removeObjects(store, [from], signal)
}
