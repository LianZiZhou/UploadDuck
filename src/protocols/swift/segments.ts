import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import type { HeaderMap } from '../../core/net/http.ts'
import { mapLimit } from '../../core/util/async.ts'
import { encodePath, encodeRfc3986 } from '../../core/util/paths.ts'
import { statusError } from './errors.ts'
import { carriedHeaders, EMPTY_MD5, isDirectoryType, largeObjectKind, unquote } from './headers.ts'
import type { ObjectPlace, Place, Region, Row, SwiftStore } from './store.ts'

/** Server-side copies and manifest checks answer only when they are done. */
export const SLOW = 15 * 60_000
export const PARALLEL = 8
const CACHE_MS = 60_000
/** Any replica may answer otherwise, even one that has missed the last change. What is deleted next depends on the answer. */
const NEWEST = { 'x-newest': 'true' }

export const segmentsContainer = (container: string) => `.${container}-segments`
/** Containers that only hold segments: our own and those of the `swift` command line client. */
export const isSegmentsContainer = (name: string) => /^\..+-segments$|._segments$/.test(name)
export const segmentName = (prefix: string, number: number) => prefix + String(number).padStart(8, '0')
/** Folder for the segments of one upload, `<key>/slo/<time>/<size>/`. */
export function segmentPrefix(key: string, size: number | undefined, now = Date.now()): string { return `${key}/slo/${(now / 1000).toFixed(3)}/${size ?? 0}/` }

export interface Segment extends ObjectPlace { size: number; /** The segment is a complete, ordinary object. */ plain: boolean }
export interface ObjectInfo { large: 'static' | 'dynamic' | undefined; size: number; directory: boolean; /** Symbolic link. */ link: boolean; /** Newest version, in a container with versioning. */ version?: string; /** Metadata to repeat when the object is written again. */ headers: HeaderMap; manifest?: string; etag?: string }

/** Headers of the object itself instead of the target of a symbolic link. Undefined when it does not exist. */
export async function inspectObject(store: SwiftStore, place: Place, signal?: AbortSignal): Promise<ObjectInfo | undefined> {
  const response = await store.send(place, { method: 'HEAD', query: { symlink: 'get' }, headers: NEWEST, allow: [404], ...(signal && { signal }) })
  if (!response.ok) return undefined
  const link = response.header('x-symlink-target'), version = /\?version-id=([\d.]+)$/.exec(link ?? '')?.[1]
  // With versioning every name is a link to its newest version, which can be a large object or a symbolic link itself.
  if (version !== undefined && place.version === undefined) {
    const info = await inspectObject(store, { ...place, version }, signal)
    return info && { ...info, version }
  }
  const size = Number(response.header('content-length') ?? 0)
  const manifest = response.header('x-object-manifest'), etag = unquote(response.header('etag'))
  return {
    size, large: largeObjectKind(response), directory: size === 0 && isDirectoryType(response.header('content-type')), link: link !== undefined,
    headers: carriedHeaders(response), ...(manifest && { manifest }), ...(etag && { etag }),
  }
}

function splitPath(path: string): { container: string; key: string } | undefined {
  const [, container, key] = /^\/*([^/]+)\/(.+)$/s.exec(path) ?? []
  return container && key ? { container, key } : undefined
}
function decode(value: string): string { try { return decodeURIComponent(value) } catch { return value } }

/** Entry of a manifest as returned by `multipart-manifest=get`. */
interface ManifestEntry { name?: string; bytes?: number; range?: string; sub_slo?: boolean; data?: string }

/** `signatures` are the hashes that listings show for the manifest and for copies of it. */
export interface Manifest { segments: Segment[]; signatures: string[] }
/** Segments of a large object in order. Inline data of a manifest appears as segment that is not `plain`. */
export async function readManifest(store: SwiftStore, place: ObjectPlace, info: ObjectInfo, signal?: AbortSignal): Promise<Manifest> {
  const { region } = place
  if (info.large === 'static') {
    const response = await store.request(place, { query: { 'multipart-manifest': 'get' }, headers: NEWEST, ...(signal && { signal }) })
    const segments = (await response.json<ManifestEntry[]>()).map(e => ({
      region, container: '', key: '', ...splitPath(e.name ?? ''), size: e.bytes ?? 0, plain: e.name !== undefined && e.range === undefined && !e.sub_slo,
    }))
    return { segments, signatures: [unquote(response.header('etag')), info.etag].filter(e => e !== undefined) }
  }
  // `<container>/<prefix>`; without a prefix the manifest covers a complete container.
  const target = splitPath(decode(info.manifest ?? ''))
  const out: Segment[] = []
  if (target) for await (const rows of store.rows({ region, container: target.container }, { prefix: target.key }, signal)) {
    for (const row of rows) if (row.name) out.push({ region, container: target.container, key: row.name, size: row.bytes ?? 0, plain: row.slo_etag === undefined })
  }
  return { segments: out, signatures: [EMPTY_MD5] }
}

export type Versioning = { kind: 'objects'; enabled: boolean } | { kind: 'archive'; container: string } | undefined
/** `X-Versions-Enabled`, or one of the legacy headers that name an archive container. */
export async function versioningOf(store: SwiftStore, place: Place, signal?: AbortSignal): Promise<Versioning> {
  const headers = await store.headers(place, signal)
  const enabled = headers.header('x-versions-enabled')
  if (enabled !== undefined) return { kind: 'objects', enabled: /^true$/i.test(enabled) }
  const archive = headers.header('x-versions-location') ?? headers.header('x-history-location')
  return archive ? { kind: 'archive', container: decode(archive).split('/')[0]! } : undefined
}

/** What a large object leaves behind when it is deleted or replaced. */
export interface Leftovers { owner: ObjectPlace; segments: ObjectPlace[]; signatures: string[] }
/**
 * Segments that may belong to nobody once the object is replaced or deleted. Only containers made for segments are
 * touched, since a manifest can also refer to ordinary files. Versioned containers keep old manifests that need them.
 */
export async function ownSegments(store: SwiftStore, place: ObjectPlace, info: ObjectInfo | undefined, signal?: AbortSignal): Promise<Leftovers[]> {
  if (!info?.large || !cleansSegments(store) || place.version !== undefined) return []
  if (await versioningOf(store, place, signal)) return []
  const { segments, signatures } = await readManifest(store, place, info, signal)
  return [{ owner: place, segments: segments.filter(s => s.container !== place.container && isSegmentsContainer(s.container)), signatures }]
}
/** The same for whatever has this name now. */
export async function staleSegments(store: SwiftStore, place: ObjectPlace, signal?: AbortSignal): Promise<Leftovers[]> {
  if (!await hasSegments(store, place.region, signal)) return []
  try { return await ownSegments(store, place, await inspectObject(store, place, signal), signal) } catch (e) {
    // Whoever may write but not read cannot find out, and is allowed to replace and delete files nevertheless.
    if (toBackendError(e).code !== 'access-denied') throw e
    return []
  }
}
export const cleansSegments = (store: SwiftStore) => store.options.getBoolean('openstack.delete.largeobject.segments', true)

const presence = new WeakMap<Region, { until: number; value: boolean }>()
/** Whether the account has segments at all. Spares a request for every deleted file when it has none. */
export async function hasSegments(store: SwiftStore, region: Region, signal?: AbortSignal): Promise<boolean> {
  const cached = presence.get(region)
  if (cached && cached.until > Date.now()) return cached.value
  let value = false
  try {
    for await (const rows of store.rows({ region }, {}, signal)) if (rows.some(r => isSegmentsContainer(r.name ?? ''))) { value = true; break }
  } catch (e) {
    // Users with access to single containers must not list the account.
    if (toBackendError(e).code !== 'access-denied') throw e
    value = true
  }
  presence.set(region, { until: Date.now() + CACHE_MS, value })
  return value
}

/** Creates the container for segments with the storage policy and the readers of the container it belongs to. */
export async function createSegmentsContainer(store: SwiftStore, place: ObjectPlace, signal?: AbortSignal): Promise<string> {
  const container = segmentsContainer(place.container)
  const parent = await store.headers(place, signal)
  await store.send({ region: place.region, container }, {
    // 409: exists with another policy, which is fine as well.
    method: 'PUT', allow: [409], headers: { 'x-storage-policy': parent.header('x-storage-policy'), ...readersOf(parent.header('x-container-read')) }, ...(signal && { signal }),
  })
  presence.set(place.region, { until: Date.now() + CACHE_MS, value: true })
  return container
}
/** Whoever reads the large object has to be able to read its segments, but not to list them. */
export function readersOf(acl: string | undefined): HeaderMap {
  const readers = (acl ?? '').split(',').map(e => e.trim()).filter(e => e && e !== '.rlistings')
  return readers.length ? { 'x-container-read': readers.join(',') } : {}
}

interface BulkResult { 'Response Status': string; 'Response Body'?: string; 'Number Deleted'?: number; 'Number Not Found'?: number; Errors?: [string, string][] }
function checkStatus(result: BulkResult | undefined): asserts result is BulkResult {
  if (!result?.['Response Status']) throw new BackendError('interoperability', 'The server did not report the result of the operation')
  if (/^2/.test(result['Response Status'])) return
  const [name, status] = result.Errors?.[0] ?? []
  throw statusError(result['Response Status'], [result['Response Body'], name && `${decode(name)}: ${status}`].filter(Boolean).join(' '))
}

export interface Failure { place: ObjectPlace; error: BackendError }
/** Deletes objects, with their manifests but without segments. Missing ones count as deleted. Returns what could not be deleted. */
export async function removeObjects(store: SwiftStore, places: ObjectPlace[], signal?: AbortSignal): Promise<Failure[]> {
  const failures: Failure[] = []
  const single = new Set(places)
  for (const region of new Set(places.map(p => p.region))) {
    const { bulkDelete } = region.capabilities
    const bulk = places.filter(p => p.region === region && p.version === undefined)
    if (!bulkDelete || bulk.length < 2) continue
    for (let i = 0; i < bulk.length; i += bulkDelete) {
      const batch = new Map(bulk.slice(i, i + bulkDelete).map(p => [`/${p.container}/${p.key}`, p]))
      const body = [...batch.values()].map(p => `/${encodeRfc3986(p.container)}/${encodePath(p.key)}`).join('\n')
      const response = await store.request({ region }, {
        method: 'POST', query: { 'bulk-delete': '' }, body, headers: { 'content-type': 'text/plain', accept: 'application/json' }, timeout: SLOW, ...(signal && { signal }),
      })
      const result = await response.json<BulkResult | undefined>()
      if (!result?.Errors?.length) checkStatus(result)
      for (const [name, status] of result?.Errors ?? []) {
        const path = decode(name)
        const place = batch.get(path.startsWith('/') ? path : '/' + path)
        if (!place) throw statusError(status, '', path)
        failures.push({ place, error: statusError(status, '', path) })
      }
      // After too many errors the server gives up and says nothing about the rest. Whoever is not mentioned may still be there.
      const settled = (result?.['Number Deleted'] ?? NaN) + (result?.['Number Not Found'] ?? NaN) + (result?.Errors?.length ?? 0)
      if (settled < batch.size) {
        const known = new Set(failures.map(f => f.place))
        for (const [path, place] of batch) if (!known.has(place)) failures.push({ place, error: statusError(result?.['Response Status'] ?? '', result?.['Response Body'] ?? '', path) })
      }
      for (const place of batch.values()) single.delete(place)
    }
  }
  await mapLimit(single, PARALLEL, async place => {
    try { await store.send(place, { method: 'DELETE', allow: [404], ...(signal && { signal }) }) } catch (e) {
      const error = toBackendError(e)
      if (isCanceled(error) || error.retriable) throw error
      failures.push({ place, error })
    }
  })
  for (const { region, container } of places) store.touch({ region, container })
  return failures
}

const addressOf = (p: ObjectPlace) => `${p.container}/${p.key}`
/** More copies of one manifest, or empty files that could be one, are not examined. The segments stay then. */
const MAX_COPIES = 1000

/** Removes left-over segments. The actual operation has succeeded by then, so failures are only logged. */
export async function discardSegments(store: SwiftStore, leftovers: Leftovers[], signal?: AbortSignal): Promise<void> {
  try {
    for (const region of new Set(leftovers.map(l => l.owner.region))) {
      const group = leftovers.filter(l => l.owner.region === region && l.segments.length)
      const segments = new Map(group.flatMap(l => l.segments).map(s => [addressOf(s), s]))
      if (!segments.size) continue
      for (const address of await neededSegments(store, region, group, signal)) segments.delete(address)
      const [failure] = await removeObjects(store, [...segments.values()], signal)
      if (failure) throw failure.error
    }
  } catch (e) { store.log.warn('Segments of a large file could not be deleted', { reason: String(e) }) }
}

/**
 * Segments that a manifest still refers to: a rename that was interrupted leaves two for the same data, and other
 * clients can copy manifests. Copies have the same hash, so listings show them.
 */
async function neededSegments(store: SwiftStore, region: Region, leftovers: Leftovers[], signal?: AbortSignal): Promise<Set<string>> {
  // The name itself can have a new manifest with the same segments, which listings do not always show at once.
  const users = new Map(leftovers.map(l => [addressOf(l.owner), l.owner]))
  const signatures = new Set(leftovers.flatMap(l => l.signatures)), limit = users.size + MAX_COPIES
  const matches = (row: Row) => (signatures.has(row.hash ?? '') || signatures.has(unquote(row.slo_etag) ?? '')) && !isDirectoryType(row.content_type)
  const containers = signatures.size ? new Set(leftovers.flatMap(l => [l.owner.container, ...l.segments.flatMap(s => usersOf(s.container))])) : []
  for (const container of containers) {
    for await (const row of existingRows(store, { region, container }, undefined, signal)) {
      if (!row.name || !matches(row)) continue
      users.set(`${container}/${row.name}`, { region, container, key: row.name })
      if (users.size > limit) throw new BackendError('unsupported', `Too many files in ${container} could refer to the same segments`)
    }
  }
  const needed = await mapLimit(users.values(), PARALLEL, async place => {
    const info = await inspectObject(store, place, signal)
    return info?.large ? (await readManifest(store, place, info, signal)).segments : []
  })
  return new Set(needed.flat().map(addressOf))
}
/** Containers with manifests for a container of segments: the one it is named after, and the archive of that one. */
function usersOf(segments: string): string[] {
  const container = /^\.(.+)-segments$/s.exec(segments)?.[1] ?? /^(.+)_segments$/s.exec(segments)?.[1]
  return container === undefined ? [] : [container, archiveContainer(container)]
}
export const archiveContainer = (container: string) => `.${container}-versions`

/** Rows of a container that may not exist. */
export async function* existingRows(store: SwiftStore, place: Place, prefix?: string, signal?: AbortSignal): AsyncGenerator<Row> {
  try { for await (const rows of store.rows(place, prefix ? { prefix } : {}, signal)) yield* rows } catch (e) { if (toBackendError(e).code !== 'not-found') throw e }
}

/** Whether the server may have carried out a request that failed for us. */
export function uncertain(e: unknown): boolean { const error = toBackendError(e); return error.retriable || isCanceled(error) }

/** Entry of a manifest as sent with `multipart-manifest=put`. */
export interface SegmentEntry { path: string; size_bytes: number; etag?: string }
/** Creates a static large object and returns its ETag. */
export async function putManifest(store: SwiftStore, place: ObjectPlace, segments: SegmentEntry[], headers: HeaderMap, signal?: AbortSignal): Promise<string | undefined> {
  const response = await store.request(place, {
    // The server checks every segment first; the heartbeat keeps the connection alive meanwhile.
    method: 'PUT', query: { 'multipart-manifest': 'put', heartbeat: 'on' }, headers: { ...headers, accept: 'application/json' }, body: JSON.stringify(segments), timeout: SLOW, ...(signal && { signal }),
  })
  if (response.status !== 202) { await response.discard(); return unquote(response.header('etag')) }
  const result = await response.json<BulkResult & { Etag?: string } | undefined>()
  checkStatus(result)
  return unquote((result as { Etag?: string }).Etag)
}

/** Copies one object inside the region and returns the ETag of the copy. */
export async function serverCopy(store: SwiftStore, from: ObjectPlace, to: ObjectPlace, options: { /** Copies the manifest or the symbolic link itself instead of the content. */ manifest?: boolean; link?: boolean; signal?: AbortSignal } = {}): Promise<string | undefined> {
  const signal = options.signal && { signal: options.signal }
  const path = (p: ObjectPlace) => `/${encodeRfc3986(p.container)}/${encodePath(p.key)}`
  // Versions and manifests are addressed by query parameters, which only the COPY method documents.
  const response = from.version !== undefined || options.manifest || options.link
    ? await store.send(from, { method: 'COPY', headers: { destination: path(to), 'content-length': 0 }, query: { ...(options.manifest && { 'multipart-manifest': 'get' }), ...(options.link && { symlink: 'get' }) }, timeout: SLOW, ...signal })
    : await store.send(to, { method: 'PUT', headers: { 'x-copy-from': path(from) }, timeout: SLOW, ...signal })
  return unquote(response.header('etag'))
}
