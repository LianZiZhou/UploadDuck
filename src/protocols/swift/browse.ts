import { PassThrough } from 'node:stream'
import type { Readable } from 'node:stream'
import type { ListOptions, OpOptions, PathRef, ReadOptions, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { isRoot, joinPath, keyOf, makeItem } from '../../core/util/paths.ts'
import { emptyStream, SliceStream } from '../../core/util/streams.ts'
import { containerAcl } from './acl.ts'
import { containerAttributes, contentMd5, EMPTY_MD5, isDirectoryType, listingDate, objectAttributes } from './headers.ts'
import { PARALLEL, versioningOf } from './segments.ts'
import type { ObjectPlace, Region, Row, SwiftStore } from './store.ts'
import { connect, VerifyingStream } from './streams.ts'

export async function* list(store: SwiftStore, directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  throwIfAborted(options.signal)
  if (isRoot(directory)) yield* containers(store, options.signal)
  else yield* objects(store, directory, options)
}

async function* containers(store: SwiftStore, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
  const regions = await Promise.all(store.regions.map(async region => {
    const items: RemoteItem[] = []
    try {
      for await (const rows of store.rows({ region }, {}, signal)) for (const row of rows) if (row.name) items.push(containerItem(row, region))
    } catch (e) {
      // The catalog may list regions in which the account does not exist or is not enabled.
      if (store.regions.length === 1 || !(e instanceof BackendError) || e.code !== 'access-denied' && e.code !== 'not-found') throw e
      store.log.warn('Region is not available', { region: region.region, reason: e.message })
    }
    return items
  }))
  const places = new Map<string, Region[]>()
  for (const [i, items] of regions.entries()) for (const { name } of items) places.set(name, [...places.get(name) ?? [], store.regions[i]!])
  for (const [name, found] of places) store.remember(name, found)
  for (const items of regions) if (items.length) yield items
}

function containerItem(row: Row, { region }: Region): RemoteItem {
  const modified = listingDate(row.last_modified)
  return makeItem('/' + row.name, 'volume', {
    ...(row.bytes !== undefined && { size: row.bytes }), ...(modified !== undefined && { modified }),
    ...(row.storage_policy && { storageClass: row.storage_policy }), ...(region !== undefined && { region }),
    ...(row.count !== undefined && { custom: { 'swift.objects': String(row.count) } }),
  }, region === undefined ? {} : { region })
}

async function* objects(store: SwiftStore, directory: PathRef, { signal, versions }: ListOptions): AsyncGenerator<RemoteItem[]> {
  const place = await store.locate(directory, signal)
  const prefix = place.key ? place.key + '/' : ''
  const history = versions === true && (await versioningOf(store, place, signal))?.kind === 'objects'
  // A folder can show up as placeholder object and as common prefix, even on different pages.
  const folders = new Set<string>()
  let found = !prefix
  for await (const rows of store.rows(place, { delimiter: '/', ...(prefix && { prefix }), ...(history && { versions: '' }) }, signal)) {
    found = true
    const items = await mapLimit(rows, PARALLEL, async row => {
      const name = (row.subdir ?? row.name ?? '').slice(prefix.length).replace(/\/$/, '')
      // The placeholder of the listed folder itself, or a key with an empty segment that has no path.
      if (!name) return undefined
      const path = joinPath(directory.path, name)
      if (row.is_latest === false && isDirectoryType(row.content_type)) return undefined
      if (row.subdir !== undefined || isFolderRow(row)) {
        if (folders.has(name)) return undefined
        folders.add(name)
        const modified = listingDate(row.last_modified)
        return makeItem(path, 'directory', { ...(modified !== undefined && { modified }), ...regionOf(place.region) }, regionOf(place.region))
      }
      return objectItem(store, place, path, row, signal)
    })
    const chunk = items.filter(i => i !== undefined)
    if (chunk.length) yield chunk
  }
  if (!found) await requireFolder(store, place, directory, signal)
}

const regionOf = ({ region }: Region) => region === undefined ? {} : { region }
const isFolderRow = (row: Row) => !row.bytes && isDirectoryType(row.content_type)

/** Item for a row of an object listing. */
export async function objectItem(store: SwiftStore, place: ObjectPlace, path: string, row: Row, signal?: AbortSignal): Promise<RemoteItem> {
  const { region } = place
  const deleteMarker = /^application\/x-deleted\s*;/.test(row.content_type ?? '')
  const previousVersion = row.is_latest === false || deleteMarker
  // Dynamic large objects and symbolic links appear as empty files; the size takes a look at the object.
  if (!row.bytes && row.hash === EMPTY_MD5 && !previousVersion) {
    const response = await store.head({ region, container: place.container, key: row.name! }, signal).catch((e: unknown) => {
      // A loop of links, or segments that this user must not read. It is no reason to hide the other files.
      const error = toBackendError(e)
      if (error.retriable || isCanceled(error)) throw error
      return undefined
    })
    if (response?.header('x-object-manifest') || Number(response?.header('content-length')) > 0) return makeItem(path, 'file', objectAttributes(response!, region.region), regionOf(region))
  }
  const modified = listingDate(row.last_modified)
  const plain = region.capabilities.sloEtag && row.slo_etag === undefined
  const etag = (row.slo_etag ?? (region.capabilities.sloEtag ? row.hash : undefined))?.replaceAll('"', '')
  const attributes = {
    ...(!deleteMarker && { size: row.bytes ?? 0 }), ...(modified !== undefined && { modified }), ...regionOf(region),
    ...(etag && { etag }), ...(plain && row.hash && !deleteMarker && { checksum: { algorithm: 'md5' as const, hash: row.hash } }),
    ...(row.content_type && !deleteMarker && { contentType: row.content_type }),
    ...(previousVersion && { previousVersion }), ...(deleteMarker && { deleteMarker }),
  }
  return makeItem(path, 'file', attributes, { ...regionOf(region), ...(previousVersion && row.version_id !== undefined && { versionId: row.version_id }) })
}

async function requireFolder(store: SwiftStore, place: ObjectPlace, ref: PathRef, signal?: AbortSignal): Promise<void> {
  const response = await store.head(place, signal)
  if (!isDirectoryType(response?.header('content-type'))) throw new BackendError('not-found', undefined, { path: ref.path, status: 404 })
}

export async function stat(store: SwiftStore, ref: PathRef, { signal }: OpOptions = {}): Promise<RemoteItem> {
  throwIfAborted(signal)
  if (isRoot(ref)) return makeItem('/', 'directory')
  const place = await store.locate(ref, signal)
  const extra = regionOf(place.region)
  if (!keyOf(ref.path)) {
    store.touch(place)
    const response = await store.headers(place, signal)
    return makeItem(ref.path, 'volume', { ...containerAttributes(response, place.region.region), acl: containerAcl(response) }, extra)
  }
  const response = await store.head(place, signal)
  if (response && (ref.type !== 'directory' || isDirectoryType(response.header('content-type')))) {
    const attributes = objectAttributes(response, place.region.region)
    if (ref.versionId !== undefined) return makeItem(ref.path, 'file', { ...attributes, previousVersion: true }, { ...extra, versionId: ref.versionId })
    return makeItem(ref.path, isDirectoryType(attributes.contentType) && !attributes.size ? 'directory' : 'file', attributes, extra)
  }
  if (ref.type === 'directory' && await hasChildren(store, place, signal)) return makeItem(ref.path, 'directory', extra, extra)
  throw new BackendError('not-found', undefined, { path: ref.path, status: 404 })
}

export async function hasChildren(store: SwiftStore, place: ObjectPlace, signal?: AbortSignal): Promise<boolean> {
  const response = await store.request({ region: place.region, container: place.container }, { query: { format: 'json', prefix: place.key + '/', limit: 1 }, ...(signal && { signal }) })
  return (await response.json<Row[] | undefined>() ?? []).length > 0
}

export async function read(store: SwiftStore, ref: PathRef, { offset = 0, length, signal }: ReadOptions = {}): Promise<Readable> {
  const place = await store.locate(ref, signal)
  if (!place.key) throw new BackendError('invalid-argument', 'Not a file', { path: ref.path })
  if (length === 0) return emptyStream()
  const range = rangeHeader(offset, length)
  const response = await store.request(place, { headers: { range }, allow: [416], ...(signal && { signal }) })
  if (response.status === 416) {
    await response.discard()
    // A range that starts right at the end is empty, not wrong.
    if (response.header('content-range')?.endsWith('/' + offset)) return emptyStream()
    throw new BackendError('invalid-argument', 'The requested range is outside of the file', { path: ref.path, status: 416 })
  }
  if (response.status === 206) {
    const start = /^bytes (\d+)-/i.exec(response.header('content-range') ?? '')?.[1]
    if (Number(start) !== offset) { response.body.destroy(); throw new BackendError('interoperability', 'The server sent another part of the file than requested', { path: ref.path }) }
    return connect(response.body, new PassThrough(), signal)
  }
  const md5 = contentMd5(response)
  const content = connect(response.body, new VerifyingStream(md5 ? { md5 } : {}), signal)
  return range === undefined ? content : connect(content, new SliceStream(offset, length))
}
