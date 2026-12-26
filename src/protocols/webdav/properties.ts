import type { MetadataFeature, PathRef, TimestampFeature } from '../../core/contracts/index.ts'
import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import { DAV_NS, dav, propertyDate } from './multistatus.ts'
import type { DavResource, PropertyName, PropertyValue } from './multistatus.ts'

/** Reads and writes the properties of one resource. */
export interface PropertyAccess {
  /** Undefined names ask for all properties. */
  lookup(ref: PathRef, names: PropertyName[] | undefined, signal?: AbortSignal): Promise<DavResource>
  /** Resolves with the properties the server refused. */
  patch(ref: PathRef, set: PropertyValue[], remove: PropertyName[], signal?: AbortSignal): Promise<(PropertyName & { status: number })[]>
}

/** Namespace of custom properties, shared with other clients based on the Sardine library. */
export const CUSTOM_NS = 'SAR:'
export const MICROSOFT_NS = 'urn:schemas-microsoft-com:'
const custom = (name: string): PropertyName => ({ ns: CUSTOM_NS, name })
const win32 = (name: string): PropertyName => ({ ns: MICROSOFT_NS, name })

const SERVER_MODIFIED = dav('getlastmodified')
const MODIFIED = custom('lastmodified')
/** The server's own date when `MODIFIED` was stored. A different date means that the file has changed since. */
const MODIFIED_SERVER = custom('lastmodified_server')
const WIN32_MODIFIED = win32('Win32LastModifiedTime')
const WIN32_CREATED = win32('Win32CreationTime')

/** Properties needed by `modifiedOf`. */
export const TIMESTAMP_PROPERTIES = [SERVER_MODIFIED, MODIFIED, MODIFIED_SERVER, WIN32_MODIFIED]

/** Modification date of a resource, preferring a stored original date as long as the file is unchanged. */
export function modifiedOf(resource: DavResource, microsoft: boolean): number | undefined {
  const server = propertyDate(resource, SERVER_MODIFIED)
  const stored = propertyDate(resource, MODIFIED)
  if (stored !== undefined && (server === undefined || propertyDate(resource, MODIFIED_SERVER) === server)) return stored
  // Elsewhere this is a plain property that goes stale when the file is overwritten.
  const windows = propertyDate(resource, WIN32_MODIFIED)
  return microsoft ? windows ?? server : server ?? windows
}

/** Dates have a resolution of one second. */
const sameTime = (a: number | undefined, b: number): boolean => a !== undefined && Math.abs(a - b) < 1000
const httpDate = (ms: number): string => new Date(ms).toUTCString()

/** Nextcloud answers uploads that announce a date before 2 January 1970 with an error. */
export const isStorableTime = (ms: number): boolean => ms > 86_400_000 + 999

type Times = { modified?: number; created?: number }
type Strategy = (times: Times, server: number | undefined) => PropertyValue[]
const strategies: Record<'live' | 'both' | 'custom' | 'win32' | 'seconds', Strategy> = {
  live: ({ modified }) => modified === undefined ? [] : [{ ...SERVER_MODIFIED, value: httpDate(modified) }],
  custom: ({ modified }, server) => modified === undefined ? [] : [
    { ...MODIFIED, value: httpDate(modified) }, ...(server === undefined ? [] : [{ ...MODIFIED_SERVER, value: httpDate(server) }]),
  ],
  win32: ({ modified, created }) => [
    ...(modified === undefined ? [] : [{ ...WIN32_MODIFIED, value: httpDate(modified) }]),
    ...(created === undefined ? [] : [{ ...WIN32_CREATED, value: httpDate(created) }]),
  ],
  both: (times, server) => [...strategies.custom(times, server), ...strategies.win32(times, server)],
  // Property of ownCloud, which rclone has adopted.
  seconds: ({ modified }) => modified === undefined ? [] : [{ ...dav('lastmodified'), value: String(Math.floor(modified / 1000)) }],
}

const refused = (failed: (PropertyName & { status: number })[], path: string): BackendError =>
  new BackendError(httpStatusToCode(failed[0]!.status), `The server refused to store the property ${failed[0]!.name}`, { path, status: failed[0]!.status })

/**
 * Servers differ in what they accept: a writable `getlastmodified`, custom properties, or the property used by the
 * Windows client or by ownCloud. The first way whose result can be read back is used for the rest of the session.
 */
export function timestampFeature(access: PropertyAccess, microsoft: () => boolean): TimestampFeature {
  let chosen: Strategy | 'none' | undefined
  /** Files whose attributes could not be changed at all, which says little about other files. */
  let denials = 0
  /** Resolves with the properties the server refused. */
  const send = async (strategy: Strategy, ref: PathRef, times: Times, signal?: AbortSignal) => {
    const server = strategy !== strategies.custom && strategy !== strategies.both ? undefined : propertyDate(await access.lookup(ref, [SERVER_MODIFIED], signal), SERVER_MODIFIED)
    return access.patch(ref, strategy(times, server), [], signal)
  }
  const apply = async (...request: Parameters<typeof send>) => {
    const failed = await send(...request)
    if (failed.length) throw refused(failed, request[1].path)
  }
  return {
    async set(ref, times, { signal } = {}) {
      const { modified } = times
      if (chosen === 'none') throw unsupported(ref)
      if (modified === undefined) {
        if (times.created !== undefined && microsoft()) await apply(strategies.win32, ref, times, signal)
        return
      }
      if (chosen) return apply(chosen, ref, times, signal)
      const { live, both, custom, win32, seconds } = strategies
      let denied: BackendError | undefined
      // The last one leaves a useless property behind on servers that store everything, so it is tried when all others have failed.
      for (const strategy of microsoft() ? [win32, live, both, custom, seconds] : [live, both, custom, win32, seconds]) {
        try {
          if ((await send(strategy, ref, times, signal)).length) continue
        } catch (e) {
          if (!(e instanceof BackendError) || e.retriable || !['access-denied', 'conflict', 'unsupported', 'invalid-argument', 'interoperability'].includes(e.code)) throw e
          if (e.code === 'access-denied') denied = e
          continue
        }
        if (sameTime(modifiedOf(await access.lookup(ref, TIMESTAMP_PROPERTIES, signal), microsoft()), modified)) { chosen = strategy; return }
      }
      if (denied && ++denials < 3) throw denied
      chosen = 'none'
      throw unsupported(ref)
    },
  }
}

const unsupported = (ref: PathRef): BackendError => new BackendError('unsupported', 'The server does not store modification dates', { path: ref.path })

/** Namespaces of properties that servers calculate. */
const LIVE = [DAV_NS, 'http://apache.org/dav/props/', 'http://ucb.openoffice.org/dav/props/', MICROSOFT_NS, 'http://schemas.microsoft.com/', 'http://owncloud.org/ns', 'http://nextcloud.org/ns', 'http://open-collaboration-services.org/ns', 'http://sabredav.org/ns']

/** Custom properties appear by name; properties of foreign namespaces as `{namespace}name`. */
function toKey({ ns, name }: PropertyName): string { return ns === CUSTOM_NS ? name : `{${ns}}${name}` }
function fromKey(key: string): PropertyName {
  const [, ns = CUSTOM_NS, name = ''] = /^(?:\{([^}]*)\})?(.*)$/s.exec(key.trim()) ?? []
  if (!/^[\p{L}_][\p{L}\p{N}._-]*$/u.test(name) || !ns) throw new BackendError('invalid-argument', `"${key}" cannot be used as a property name. Use letters, digits, dots and hyphens.`)
  return { ns, name }
}

export function metadataFeature(access: PropertyAccess): MetadataFeature {
  const get = async (ref: PathRef, signal?: AbortSignal): Promise<Record<string, string>> => {
    const { properties } = await access.lookup(ref, undefined, signal)
    const dates = [MODIFIED, MODIFIED_SERVER]
    return Object.fromEntries(properties
      .filter(p => !LIVE.some(ns => p.ns === ns || (ns.endsWith('/') && p.ns.startsWith(ns))) && p.ns !== '' && !dates.some(d => d.ns === p.ns && d.name === p.name))
      .map(p => [toKey(p), p.text]))
  }
  return {
    get: (ref, { signal } = {}) => get(ref, signal),
    async set(ref, metadata, { signal } = {}) {
      const wanted = Object.entries(metadata).map(([key, value]) => ({ ...fromKey(key), value }))
      const current = await get(ref, signal)
      const set = wanted.filter(p => current[toKey(p)] !== p.value)
      const remove = Object.keys(current).map(fromKey).filter(c => !wanted.some(w => w.ns === c.ns && w.name === c.name))
      if (!set.length && !remove.length) return
      const failed = await access.patch(ref, set, remove, signal)
      if (failed.length) throw refused(failed, ref.path)
    },
  }
}
