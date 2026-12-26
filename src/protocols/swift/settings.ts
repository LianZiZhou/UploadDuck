import type { AclFeature, Choice, LocationFeature, MetadataFeature, OpOptions, PathRef, Quota, StorageClassFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { isRoot, keyOf } from '../../core/util/paths.ts'
import { aclHeaders, containerAcl, GRANTEES, ROLES } from './acl.ts'
import { metadataHeaders, metadataName, readMetadata } from './headers.ts'
import type { MetadataOwner } from './headers.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { readersOf, segmentsContainer } from './segments.ts'
import type { ObjectPlace, Place, SwiftStore } from './store.ts'

const only = (signal: AbortSignal | undefined) => signal ? { signal } : {}

export function createMetadata(store: SwiftStore): MetadataFeature {
  /** Files, folders with a placeholder, containers, and the account for the root. */
  const resolve = async (item: PathRef, signal?: AbortSignal, change = false): Promise<{ owner: MetadataOwner; place: Place }> => {
    if (!isRoot(item)) {
      const { region, container, key, version } = await store.locate(item, signal, change)
      return key ? { owner: 'Object', place: { region, container, key, ...(version !== undefined && { version }) } } : { owner: 'Container', place: { region, container } }
    }
    throwIfAborted(signal)
    return { owner: 'Account', place: { region: store.regions.find(r => r.region === item.region) ?? store.regions[0]! } }
  }
  const head = async (place: Place, item: PathRef, signal?: AbortSignal) => {
    const response = await store.head(place, signal)
    if (!response) throw new BackendError('not-found', undefined, { path: item.path, status: 404 })
    return response
  }
  return {
    suggestions: ['Content-Type', 'Cache-Control', 'Content-Disposition', 'Content-Encoding', 'X-Delete-At'],
    async get(item, { signal } = {}) {
      const { owner, place } = await resolve(item, signal)
      return readMetadata(owner, await head(place, item, signal))
    },
    async set(item, metadata, { signal } = {}) {
      const { owner, place } = await resolve(item, signal, true)
      if (item.versionId !== undefined) throw new BackendError('unsupported', 'Previous versions cannot be changed', { path: item.path })
      const current = await head(place, item, signal)
      if (owner === 'Object') {
        const headers = metadataHeaders(owner, metadata)
        // The request replaces everything, including the header that makes the object a manifest.
        const manifest = current.header('x-object-manifest')
        const post = (extra: Record<string, string> = {}) => store.send(place, { method: 'POST', headers: { ...headers, ...extra, ...(manifest && { 'x-object-manifest': manifest }) }, ...only(signal) })
        const removed = (response: HttpResponse) => Object.keys(readMetadata(owner, response)).filter(k => /^(content-(?!type)|cache-|expires$|x-robots-)/i.test(k) && !(k in headers))
        await post()
        // Swift drops missing system headers, Ceph keeps them until they are sent empty.
        const kept = removed(current).length ? removed(await head(place, item, signal)) : []
        if (kept.length) await post(Object.fromEntries(kept.map(k => [k, ''])))
        return
      }
      const before = new Map(Object.entries(readMetadata(owner, current)).map(([k, v]) => [k.toLowerCase(), v]))
      const wanted = new Map(Object.entries(metadata).map(([k, v]) => [metadataName(owner, k).toLowerCase(), v]))
      const removed = [...before.keys()].filter(k => !wanted.has(k)).map(k => [`X-Remove-${owner}-Meta-${k}`, 'x'])
      // Only what is new: a quota, for example, can be seen by everybody, but only be set by the provider.
      const changed = Object.fromEntries([...wanted].filter(([k, v]) => before.get(k) !== v))
      await store.send(place, { method: 'POST', headers: { ...metadataHeaders(owner, changed), ...Object.fromEntries(removed) }, ...only(signal) })
      store.touch(place)
    },
  }
}

export function createAcl(store: SwiftStore): AclFeature {
  const isContainer = (item: PathRef) => !isRoot(item) && !keyOf(item.path)
  return {
    async get(item, { signal } = {}) {
      throwIfAborted(signal)
      if (isRoot(item)) return { entries: [] }
      const place = await store.locate(item, signal)
      if (isContainer(item)) store.touch(place)
      const acl = containerAcl(await store.headers(place, signal))
      // Files follow the lists of their container.
      return isContainer(item) ? acl : { entries: acl.entries.map(e => ({ ...e, editable: false })) }
    },
    async set(item, acl, { signal } = {}) {
      if (!isContainer(item)) throw new BackendError('unsupported', 'Access is controlled by the container', { path: item.path })
      const headers = aclHeaders(acl)
      const { region, container } = await store.locate(item, signal, true)
      await store.send({ region, container }, { method: 'POST', headers, ...only(signal) })
      const readers = readersOf(headers['X-Container-Read'])
      await store.send({ region, container: segmentsContainer(container) }, { method: 'POST', allow: [404], headers: 'x-container-read' in readers ? readers : { 'x-remove-container-read': 'x' }, ...only(signal) })
      store.touch({ region, container })
    },
    roles: item => isContainer(item) ? ROLES : [],
    grantees: item => isContainer(item) ? GRANTEES : [],
  }
}

/** Storage policies. They belong to containers and are fixed when one is created. */
export function createStorageClass(store: SwiftStore): StorageClassFeature | undefined {
  const policies = (item?: PathRef): Choice[] => {
    const regions = item && !isRoot(item) ? [store.peek(item)] : store.regions
    const names = regions.flatMap(r => r?.capabilities.policies ?? []).sort((a, b) => Number(b.default) - Number(a.default)).map(p => p.name)
    return [...new Set(names)].map(id => ({ id, label: id }))
  }
  if (!policies().length) return undefined
  const get = async (item: PathRef, { signal }: OpOptions = {}) => {
    throwIfAborted(signal)
    return isRoot(item) ? undefined : (await store.headers(await store.locate(item, signal), signal)).header('x-storage-policy')
  }
  return {
    options: policies, get,
    async set(item, storageClass, options) {
      if (await get(item, options) !== storageClass) throw new BackendError('unsupported', 'The storage policy of a container can only be chosen when it is created', { path: item.path })
    },
  }
}

export function createLocation(store: SwiftStore, selection: string[] = []): LocationFeature | undefined {
  const known = store.regions.flatMap(r => r.region ?? [])
  if (!known.length) return undefined
  // A connection profile can offer a selection.
  const listed = known.filter(r => selection.some(s => s.toLowerCase() === r.toLowerCase())), regions = listed.length ? listed : known
  return {
    options: () => regions.map(id => ({ id, label: id })), defaultRegion: regions[0]!,
    get: async (volume, { signal } = {}) => isRoot(volume) ? undefined : (await store.locate(volume, signal)).region.region,
  }
}

/** Usage of the container of `path` when it has a quota, otherwise of the account in its region or in all regions. */
export async function quota(store: SwiftStore, { path, signal }: OpOptions & { path?: PathRef } = {}): Promise<Quota> {
  throwIfAborted(signal)
  const place: ObjectPlace | undefined = path && !isRoot(path) ? await store.locate(path, signal) : undefined
  if (place) {
    store.touch(place)
    const headers = await store.headers(place, signal)
    const limit = headers.header('x-container-meta-quota-bytes')
    if (limit) return remaining(Number(headers.header('x-container-bytes-used') ?? 0), Number(limit))
  }
  const quotas = await Promise.all((place ? [place.region] : store.regions).map(async region => {
    store.touch({ region })
    const headers = await store.headers({ region }, signal)
    const limit = headers.header('x-account-quota-bytes') ?? headers.header('x-account-meta-quota-bytes')
    return remaining(Number(headers.header('x-account-bytes-used') ?? 0), limit ? Number(limit) : undefined)
  }))
  const used = quotas.reduce((sum, q) => sum + q.used, 0)
  return quotas.every(q => q.available !== undefined) ? { used, available: quotas.reduce((sum, q) => sum + q.available!, 0) } : { used }
}

function remaining(used: number, limit: number | undefined): Quota { return limit === undefined ? { used } : { used, available: Math.max(0, limit - used) } }
