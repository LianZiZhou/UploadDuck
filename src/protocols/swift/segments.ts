import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import type { HeaderMap } from '../../core/net/http.ts'
import { mapLimit } from '../../core/util/async.ts'
import { encodePath, encodeRfc3986 } from '../../core/util/paths.ts'
import { statusError } from './errors.ts'
import { carriedHeaders, isDirectoryType, largeObjectKind, unquote } from './headers.ts'
import type { ObjectPlace, Place, Region, SwiftStore } from './store.ts'

/** Server-side copies and manifest checks answer only when they are done. */
export const SLOW = 15 * 60_000
export const PARALLEL = 8
const CACHE_MS = 60_000

export const segmentsContainer = (container: string) => `.${container}-segments`
/** Containers that only hold segments: our own and those of the `swift` command line client. */
export const isSegmentsContainer = (name: string) => /^\..+-segments$|._segments$/.test(name)
export const segmentName = (prefix: string, number: number) => prefix + String(number).padStart(8, '0')
/** Folder for the segments of one upload, `<key>/slo/<time>/<size>/`. */
export function segmentPrefix(key: string, size: number | undefined, now = Date.now()): string { return `${key}/slo/${(now / 1000).toFixed(3)}/${size ?? 0}/` }

export interface Segment extends ObjectPlace { size: number; /** The segment is a complete, ordinary object. */ plain: boolean }
export interface ObjectInfo { large: 'static' | 'dynamic' | undefined; size: number; directory: boolean; /** Metadata to repeat when the object is written again. */ headers: HeaderMap; manifest?: string }

/** Headers of the object itself instead of the target of a symbolic link. Undefined when it does not exist. */
export async function inspectObject(store: SwiftStore, place: Place, signal?: AbortSignal): Promise<ObjectInfo | undefined> {
  const response = await store.send(place, { method: 'HEAD', query: { symlink: 'get' }, allow: [404], ...(signal && { signal }) })
  if (!response.ok) return undefined
  const size = Number(response.header('content-length') ?? 0)
  const manifest = response.header('x-object-manifest')
  return { size, large: largeObjectKind(response), directory: size === 0 && isDirectoryType(response.header('content-type')), headers: carriedHeaders(response), ...(manifest && { manifest }) }
}

function splitPath(path: string): { container: string; key: string } | undefined {
  const [, container, key] = /^\/*([^/]+)\/(.+)$/s.exec(path) ?? []
  return container && key ? { container, key } : undefined
}
function decode(value: string): string { try { return decodeURIComponent(value) } catch { return value } }

/** Entry of a manifest as returned by `multipart-manifest=get`. */
interface ManifestEntry { name?: string; bytes?: number; range?: string; sub_slo?: boolean; data?: string }

/** Segments of a large object in order. Inline data of a manifest appears as segment that is not `plain`. */
export async function segmentsOf(store: SwiftStore, place: ObjectPlace, info: ObjectInfo, signal?: AbortSignal): Promise<Segment[]> {
  const { region } = place
  if (info.large === 'static') {
    const response = await store.request(place, { query: { 'multipart-manifest': 'get' }, ...(signal && { signal }) })
    return (await response.json<ManifestEntry[]>()).map(e => ({
      region, container: '', key: '', ...splitPath(e.name ?? ''), size: e.bytes ?? 0, plain: e.name !== undefined && e.range === undefined && !e.sub_slo,
    }))
  }
  // `<container>/<prefix>`; without a prefix the manifest covers a complete container.
  const target = splitPath(decode(info.manifest ?? ''))
  const out: Segment[] = []
  if (target) for await (const rows of store.rows({ region, container: target.container }, { prefix: target.key }, signal)) {
    for (const row of rows) if (row.name) out.push({ region, container: target.container, key: row.name, size: row.bytes ?? 0, plain: row.slo_etag === undefined })
  }
  return out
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

/**
 * Segments that belong to nobody once the object is replaced or deleted. Only containers made for segments are
 * touched, since a manifest can also refer to ordinary files. Versioned containers keep old manifests that need them.
 */
export async function ownSegments(store: SwiftStore, place: ObjectPlace, info: ObjectInfo | undefined, signal?: AbortSignal): Promise<ObjectPlace[]> {
  if (!info?.large || !store.options.getBoolean('openstack.delete.largeobject.segments', true) || place.version !== undefined) return []
  if (await versioningOf(store, place, signal)) return []
  return (await segmentsOf(store, place, info, signal)).filter(s => s.container !== place.container && isSegmentsContainer(s.container))
}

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

interface BulkResult { 'Response Status': string; 'Response Body'?: string; Errors?: [string, string][] }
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

/** Removes left-over segments. The actual operation has succeeded by then, so failures are only logged. */
export async function discardSegments(store: SwiftStore, segments: ObjectPlace[], signal?: AbortSignal): Promise<void> {
  try {
    const [failure] = await removeObjects(store, segments, signal)
    if (failure) throw failure.error
  } catch (e) { store.log.warn('Segments of a large file could not be deleted', { reason: String(e) }) }
}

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
export async function serverCopy(store: SwiftStore, from: ObjectPlace, to: ObjectPlace, options: { manifest?: boolean; signal?: AbortSignal } = {}): Promise<string | undefined> {
  const signal = options.signal && { signal: options.signal }
  const path = (p: ObjectPlace) => `/${encodeRfc3986(p.container)}/${encodePath(p.key)}`
  // Versions and manifests are addressed by query parameters, which only the COPY method documents.
  const response = from.version !== undefined || options.manifest
    ? await store.send(from, { method: 'COPY', headers: { destination: path(to), 'content-length': 0 }, query: options.manifest ? { 'multipart-manifest': 'get' } : {}, timeout: SLOW, ...signal })
    : await store.send(to, { method: 'PUT', headers: { 'x-copy-from': path(from) }, timeout: SLOW, ...signal })
  return unquote(response.header('etag'))
}
