import type { CdnDistribution, CdnMethod, PathRef, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpClient, HttpResponse } from '../../core/net/http.ts'
import { encodeRfc3986, encodePath, isFolder, keyOf, volumeOf } from '../../core/util/paths.ts'
import { NO_DISTRIBUTION } from './types.ts'
import type { CdnProvider } from './types.ts'

export interface CloudFilesCdnOptions {
  /** Adds `X-Auth-Token` and renews it. */
  client: HttpClient
  /** CDN management endpoint for the region of the container, including the account, without trailing slash. */
  managementUrl(volume: PathRef, signal?: AbortSignal): Promise<string>
  /** Storage endpoint, needed for index and error documents and for purging folders. */
  storageUrl?(volume: PathRef): Promise<string>
}

const MIN_TTL = 900
const MAX_TTL = 31_536_000
/** Purged objects per account and day. */
const PURGE_LIMIT = 25

/** Akamai distribution of Rackspace Cloud Files containers. */
export function cloudFilesCdn({ client, managementUrl, storageUrl }: CloudFilesCdnOptions): CdnProvider {
  const known = new Map<string, { http?: string; https?: string; streaming?: string; ios?: string }>()
  const container = (volume: PathRef): string => {
    const name = volumeOf(volume.path)
    if (!name) throw new BackendError('invalid-argument', 'Choose a container.')
    return name
  }
  const cdnUrl = async (volume: PathRef, signal?: AbortSignal) => `${await managementUrl(volume, signal)}/${encodeRfc3986(container(volume))}`
  const storage = async (volume: PathRef) => storageUrl && `${await storageUrl(volume)}/${encodeRfc3986(container(volume))}`

  async function read(volume: PathRef, method: CdnMethod, options: { signal?: AbortSignal } = {}): Promise<CdnDistribution> {
    if (method !== 'download') throw new BackendError('unsupported', 'Rackspace Cloud Files offers download distributions only.')
    const signal = options.signal && { signal: options.signal }
    const url = await storage(volume)
    const [cdn, web] = await Promise.all([
      client.send({ method: 'HEAD', url: await cdnUrl(volume, options.signal), allow: [404], ...signal }),
      url ? client.send({ method: 'HEAD', url, ...signal }) : undefined,
    ])
    const index = web?.header('x-container-meta-web-index')
    const error = web?.header('x-container-meta-web-error')
    const documents = { ...(index && { indexDocument: index }), ...(error && { errorDocument: error }) }
    // 404: the container exists but was never published.
    if (cdn.status === 404) {
      known.delete(container(volume))
      return { method, enabled: false, status: NO_DISTRIBUTION, cnames: [], ...documents }
    }
    const enabled = isTrue(cdn, 'x-cdn-enabled')
    const uri = (name: string) => cdn.header(name)?.trim().replace(/\/$/, '') || undefined
    const links = { http: uri('x-cdn-uri'), https: uri('x-cdn-ssl-uri'), streaming: uri('x-cdn-streaming-uri'), ios: uri('x-cdn-ios-uri') }
    if (enabled) known.set(container(volume), Object.fromEntries(Object.entries(links).filter(([, v]) => v)))
    else known.delete(container(volume))
    const ttl = Number(cdn.header('x-ttl'))
    const base = links.https ?? links.http
    return {
      method, enabled, status: enabled ? 'CDN Enabled' : 'CDN Disabled', cnames: [], ...documents, ...(base && { url: base }), ...(ttl > 0 && { ttl }),
      logging: { enabled: isTrue(cdn, 'x-log-retention'), target: '.CDN_ACCESS_LOGS' },
    }
  }

  async function write(volume: PathRef, wanted: CdnDistribution, options: { signal?: AbortSignal } = {}): Promise<CdnDistribution> {
    const current = await read(volume, wanted.method, options)
    const signal = options.signal && { signal: options.signal }
    if (wanted.enabled || current.status !== NO_DISTRIBUTION) {
      const ttl = wanted.ttl ?? current.ttl
      await client.send({
        // PUT publishes a container for the first time, POST changes a published one.
        method: current.status === NO_DISTRIBUTION ? 'PUT' : 'POST', url: await cdnUrl(volume, options.signal), ...signal,
        headers: {
          'x-cdn-enabled': wanted.enabled ? 'True' : 'False', 'x-log-retention': (wanted.logging ?? current.logging)?.enabled ? 'True' : 'False',
          'x-ttl': ttl === undefined ? undefined : Math.min(MAX_TTL, Math.max(MIN_TTL, Math.round(ttl))),
        },
      })
    }
    const url = await storage(volume)
    const headers = { ...document('Web-Index', current.indexDocument, wanted.indexDocument), ...document('Web-Error', current.errorDocument, wanted.errorDocument) }
    if (url && Object.keys(headers).length) await client.send({ method: 'POST', url, headers, ...signal })
    return read(volume, wanted.method, options)
  }

  /** Object names below a folder, one more than may be purged. */
  async function objectsBelow(folder: PathRef, signal?: AbortSignal): Promise<string[]> {
    const url = await storage(folder)
    if (!url) throw new BackendError('unsupported', 'Only files can be removed from the cache.')
    const prefix = keyOf(folder.path)
    const entries = await client.json<{ name?: string }[]>({ url, query: { format: 'json', limit: PURGE_LIMIT + 1, prefix: prefix ? prefix + '/' : undefined }, ...(signal && { signal }) })
    return (entries ?? []).flatMap(e => e.name === undefined ? [] : [e.name])
  }

  return {
    name: 'Akamai',
    supports: { index: true, cname: false, logging: true, analytics: false },
    methods: () => ['download'],
    read,
    write,
    async purge(volume, _method, files, options = {}) {
      const names = new Set<string>()
      for (const file of files) for (const name of isFolder(file) ? await objectsBelow(file, options.signal) : [keyOf(file.path)]) names.add(name)
      if (names.size > PURGE_LIMIT) throw limitReached()
      const base = await cdnUrl(volume, options.signal)
      for (const name of names) {
        const response = await client.send({ method: 'DELETE', url: `${base}/${encodePath(name)}`, allow: [498], ...(options.signal && { signal: options.signal }) })
        if (response.status === 498) throw limitReached()
      }
    },
    urls(file) {
      const links = known.get(volumeOf(file.path) ?? '')
      if (!links) return []
      const path = '/' + encodePath(keyOf(file.path))
      const entry = (base: string | undefined, label: string): UrlEntry[] => base ? [{ kind: 'cdn', url: base + path, label }] : []
      return [...entry(links.http, 'Akamai CDN URL (HTTP)'), ...entry(links.https, 'Akamai CDN URL (HTTPS)'), ...entry(links.streaming, 'Akamai CDN URL (Streaming)'), ...entry(links.ios, 'Akamai CDN URL (iOS Streaming)')]
    },
    close() { known.clear() },
  }
}

function isTrue(response: HttpResponse, header: string): boolean { return response.header(header)?.trim().toLowerCase() === 'true' }

function document(name: string, current: string | undefined, wanted: string | undefined): Record<string, string> {
  if ((current ?? '') === (wanted ?? '')) return {}
  return wanted ? { [`X-Container-Meta-${name}`]: wanted } : { [`X-Remove-Container-Meta-${name}`]: 'true' }
}

function limitReached(): BackendError {
  return new BackendError('quota-exceeded', `Rackspace removes at most ${PURGE_LIMIT} files per day from the cache. Ask Rackspace support to clear the cache of a complete container.`)
}
