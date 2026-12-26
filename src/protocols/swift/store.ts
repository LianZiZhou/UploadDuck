import type { Logger, OptionReader, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpClient, HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { encodePath, encodeRfc3986, keyOf, volumeOf } from '../../core/util/paths.ts'
import type { Capabilities } from './capabilities.ts'
import type { Endpoint } from './identity.ts'

export interface Region extends Endpoint { capabilities: Capabilities }
/** Address of an account, container or object in one region. */
export interface Place { region: Region; container?: string; key?: string; /** Id of the object versioning API. */ version?: string }
export type ObjectPlace = Place & { container: string; key: string }

/** Row of a JSON listing. */
export interface Row {
  subdir?: string
  name?: string
  bytes?: number
  count?: number
  hash?: string
  slo_etag?: string
  content_type?: string
  last_modified?: string
  version_id?: string
  is_latest?: boolean
  storage_policy?: string
  symlink_path?: string
  /** The link only leads to the newest version. */
  version_symlink?: boolean
}

const CACHE_MS = 60_000
const PAGE = 10_000

/** Requests against the storage endpoints of all regions, plus what is known about containers. */
export class SwiftStore {
  readonly http: HttpClient
  readonly regions: Region[]
  readonly options: OptionReader
  readonly log: Logger
  /** Regions that have a container of this name, only when all have been asked. */
  readonly #regionsOf = new Map<string, Region[]>()
  readonly #heads = new Map<string, { until: number; response: HttpResponse }>()

  constructor(http: HttpClient, regions: Region[]) {
    this.http = http
    this.regions = regions
    this.options = http.context.options
    this.log = http.context.log
  }

  /** Region of a path without asking the server. */
  peek(ref: PathRef): Region | undefined {
    if (this.regions.length === 1) return this.regions[0]
    const container = volumeOf(ref.path)
    return (ref.region === undefined ? undefined : this.regions.find(r => r.region === ref.region)) ?? (container === undefined ? undefined : this.#regionsOf.get(container)?.[0])
  }

  remember(container: string, regions: Region[]): void { this.#regionsOf.set(container, regions) }
  /** After a container has been created or deleted. */
  forget(place: Place & { container: string }): void {
    this.#regionsOf.delete(place.container)
    this.touch(place)
  }
  /** Drops cached headers after a change. Without a container those of the account. */
  touch(place: Place): void { this.#heads.delete(this.url({ region: place.region, ...(place.container !== undefined && { container: place.container }) })) }

  /**
   * Resolves a path to region, container and key. Versions of the legacy mode live in an archive container. Listings pass
   * the region along; without it the first one with this container is read, but `change` does not touch any of several.
   */
  async locate(ref: PathRef, signal?: AbortSignal, change = false): Promise<ObjectPlace> {
    throwIfAborted(signal)
    const container = volumeOf(ref.path)
    if (container === undefined) throw new BackendError('invalid-argument', 'Files can only be stored in a container', { path: ref.path })
    const named = this.regions.length === 1 || this.regions.some(r => r.region === ref.region) ? this.peek(ref) : undefined
    const found = named ? [named] : this.#regionsOf.get(container) ?? await this.#find(container, ref, signal), region = found[0]!
    if (change && found.length > 1) throw new BackendError('invalid-argument', `The container ${container} exists in several regions: ${found.map(r => r.region).join(', ')}. Choose one of them in the bookmark.`, { path: ref.path })
    const archived = ref.versionId?.indexOf('/') ?? -1
    if (archived > 0) return { region, container: ref.versionId!.slice(0, archived), key: ref.versionId!.slice(archived + 1) }
    return { region, container, key: keyOf(ref.path), ...(ref.versionId !== undefined && { version: ref.versionId }) }
  }

  async #find(container: string, ref: PathRef, signal?: AbortSignal): Promise<Region[]> {
    const found = await Promise.all(this.regions.map(async region => {
      const response = await this.send({ region, container }, { method: 'HEAD', allow: [403, 404], ...(signal && { signal }) })
      return response.ok
    }))
    const regions = this.regions.filter((_, i) => found[i])
    if (!regions.length) throw new BackendError('not-found', `The container ${container} does not exist in any region`, { path: ref.path, status: 404 })
    this.remember(container, regions)
    return regions
  }

  url({ region, container, key }: Place): string {
    // `.` and `..` would silently address another object once the URL is normalised.
    if ([container, ...(key?.split('/') ?? [])].some(s => s === '.' || s === '..')) throw new BackendError('invalid-filename', undefined, { path: `/${container}/${key ?? ''}` })
    return region.storageUrl + (container === undefined ? '' : '/' + encodeRfc3986(container)) + (key ? '/' + encodePath(key) : '')
  }

  async request(place: Place, request: Omit<HttpRequest, 'url'>): Promise<HttpResponse> {
    const query = place.version === undefined ? request.query : { 'version-id': place.version, ...request.query }
    try {
      return await this.http.request({ ...request, url: this.url(place), ...(query && { query }) })
    } catch (e) {
      if (!(e instanceof BackendError) || e.path !== undefined || e.code === 'canceled') throw e
      const path = '/' + [place.container, place.key].filter(Boolean).join('/')
      throw new BackendError(e.code, e.message, { title: e.title, path, cause: e.cause, ...(e.status !== undefined && { status: e.status }), ...(e.retryAfter !== undefined && { retryAfter: e.retryAfter }) })
    }
  }
  /** For requests whose response body does not matter. */
  async send(place: Place, request: Omit<HttpRequest, 'url'>): Promise<HttpResponse> {
    const response = await this.request(place, request)
    await response.discard()
    return response
  }

  /** Undefined when the object does not exist. */
  async head(place: Place, signal?: AbortSignal): Promise<HttpResponse | undefined> {
    const response = await this.send(place, { method: 'HEAD', allow: [404], ...(signal && { signal }) })
    return response.ok ? response : undefined
  }

  /** Headers of a container, or of the account when `container` is missing. Cached briefly. */
  async headers(place: Place, signal?: AbortSignal): Promise<HttpResponse> {
    const target: Place = { region: place.region, ...(place.container !== undefined && { container: place.container }) }
    const url = this.url(target)
    const cached = this.#heads.get(url)
    if (cached && cached.until > Date.now()) return cached.response
    const response = await this.send(target, { method: 'HEAD', ...(signal && { signal }) })
    this.#heads.set(url, { until: Date.now() + CACHE_MS, response })
    return response
  }

  /** Pages of a container listing, or of the containers of an account. */
  async *rows(place: Place, query: { prefix?: string; delimiter?: string; versions?: string }, signal?: AbortSignal): AsyncGenerator<Row[]> {
    const { listingLimit, accountLimit } = place.region.capabilities
    // A limit above that of the server is an error, so none is sent when it is unknown.
    const maximum = place.container === undefined ? accountLimit : listingLimit
    const limit = maximum === undefined ? undefined : Math.min(PAGE, maximum)
    let marker: string | undefined, versionMarker: string | undefined
    for (;;) {
      const response = await this.request({ region: place.region, ...(place.container !== undefined && { container: place.container }) }, {
        query: { format: 'json', ...query, limit, marker, version_marker: versionMarker }, headers: { accept: 'application/json' }, ...(signal && { signal }),
      })
      const page = await response.json<Row[] | undefined>() ?? []
      if (page.length) yield page
      const last = page.at(-1)
      const next = last?.subdir ?? last?.name
      if (next === undefined || limit !== undefined && page.length < limit) return
      if (next === marker && last?.version_id === versionMarker) throw new BackendError('interoperability', 'The server repeats the same page of the listing')
      marker = next
      versionMarker = last?.version_id
    }
  }
}
