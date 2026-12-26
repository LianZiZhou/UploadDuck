import type { CdnDistribution } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { HttpClient, basicAuth } from '../../core/net/http.ts'
import type { HttpRequest } from '../../core/net/http.ts'
import type { SessionContext } from '../../core/contracts/index.ts'
import { serviceAddress } from '../s3/auth/endpoints.ts'
import { NO_DISTRIBUTION } from './types.ts'
import type { Distribution } from './types.ts'
import type { CdnMethod } from '../../core/contracts/index.ts'

interface Zone { id: string; name: string; status: string; type: string; originurl?: string; cachemaxexpire?: string; [option: string]: string | null | undefined }
interface Alias { id: string; name: string; zone_id: string }
interface Reply<T> { status: string; description?: string; data?: T }

const ENDPOINT = 'https://api.keycdn.com'
/** The API accepts 64 KB. */
const BODY_LIMIT = 60_000
/** Options that give one URL several copies in the cache, of which the API only purges those that are named. */
const VARIANTS = ['cachekeyscheme', 'cachekeycookie', 'cachekeydevice', 'cachekeywebp', 'cachekeycountry', 'cachebr']

/** Pull zones of a KeyCDN account. `origin` is scheme and host of the web server. */
export class KeyCdn {
  readonly #http: HttpClient
  readonly #context: SessionContext

  constructor(context: SessionContext, apiKey: string) {
    this.#context = context
    this.#http = new HttpClient({
      context, baseUrl: serviceAddress(context.options.getString('cdn.keycdn.endpoint', '') || ENDPOINT), headers: { authorization: basicAuth(apiKey, ''), accept: 'application/json' },
      mapError: (response, body) => {
        const message = description(body)
        // The API answers 401 as well as 403 for an unknown key.
        if (response.status === 401 || response.status === 403) return new BackendError('login-failure', message ?? 'KeyCDN rejected the API key.', { status: response.status })
        return message === undefined || response.status >= 429 ? undefined : new BackendError(response.status === 404 ? 'not-found' : 'invalid-argument', message, { status: response.status })
      },
    })
  }

  close(): void { this.#http.close() }

  async #call<T>(request: HttpRequest): Promise<T> {
    const reply = await this.#http.json<Reply<T>>({ ...request, redirect: 'manual' })
    if (reply?.status !== 'success') throw new BackendError('interoperability', reply?.description ?? 'Unexpected response of KeyCDN')
    return reply.data as T
  }

  async #zone(origin: string, signal?: AbortSignal): Promise<Zone | undefined> {
    const { zones } = await this.#call<{ zones?: Zone[] }>({ url: '/zones.json', ...(signal && { signal }) })
    const matching = (zones ?? []).filter(z => z.type === 'pull' && z.originurl?.replace(/\/+$/, '').toLowerCase() === origin.toLowerCase())
    return matching.find(z => z.status === 'active') ?? matching[0]
  }

  async #aliases(zone: Zone, signal?: AbortSignal): Promise<Alias[]> {
    const { zonealiases } = await this.#call<{ zonealiases?: Alias[] }>({ url: '/zonealiases.json', ...(signal && { signal }) })
    return (zonealiases ?? []).filter(a => String(a.zone_id) === String(zone.id))
  }

  /**
   * Without `url`: the host name of a zone is `<name>-<number of the account>.kxcdn.com`, but the API does not tell the
   * number. A wrong one would lead to the zone of somebody else.
   */
  async read(origin: string, method: CdnMethod, signal?: AbortSignal): Promise<Distribution> {
    const zone = await this.#zone(origin, signal)
    if (!zone) return { method, enabled: false, status: NO_DISTRIBUTION, origin, cnames: [] }
    const aliases = await this.#aliases(zone, signal)
    const enabled = zone.status === 'active'
    const minutes = Number(zone.cachemaxexpire)
    return {
      id: String(zone.id), method, enabled, status: enabled ? 'Deployed' : 'Inactive', origin,
      cnames: aliases.map(a => a.name), ...(minutes > 0 && { ttl: minutes * 60 }),
      // The shared certificate is only valid for the host name of the zone.
      ...(zone.sslcert !== 'custom' && zone.sslcert !== 'letsencrypt' && { insecureNames: true }),
    }
  }

  async write(origin: string, wanted: CdnDistribution, signal?: AbortSignal): Promise<Distribution> {
    const options = signal && { signal }
    let zone = await this.#zone(origin, signal)
    if (!zone && !wanted.enabled) return this.read(origin, wanted.method, signal)
    const status = wanted.enabled ? 'active' : 'inactive'
    const expire = wanted.ttl === undefined ? undefined : String(Math.min(525_949, Math.max(1, Math.round(wanted.ttl / 60))))
    if (!zone) {
      const json = { name: zoneName(origin), type: 'pull', originurl: origin, status, ...(expire && { cachemaxexpire: expire }) }
      zone = (await this.#call<{ zone: Zone }>({ method: 'POST', url: '/zones.json', json, retries: 0, ...options })).zone
    } else {
      const json = { ...(zone.status !== status && { status }), ...(expire && expire !== String(zone.cachemaxexpire) && { cachemaxexpire: expire }) }
      if (Object.keys(json).length) await this.#call({ method: 'PUT', url: `/zones/${zone.id}.json`, json, ...options })
    }
    const aliases = await this.#aliases(zone, signal)
    const names = new Set(wanted.cnames.map(c => c.trim().toLowerCase()).filter(Boolean))
    for (const name of names) if (!aliases.some(a => a.name.toLowerCase() === name)) await this.#call({ method: 'POST', url: '/zonealiases.json', json: { name, zone_id: zone.id }, retries: 0, ...options })
    // Last, so that a site stays online when a new name is refused.
    for (const alias of aliases) if (!names.has(alias.name.toLowerCase())) await this.#call({ method: 'DELETE', url: `/zonealiases/${alias.id}.json`, ...options })
    return this.read(origin, wanted.method, signal)
  }

  /** Removes files from the cache, or everything where they cannot be addressed: folders are given as `undefined`. */
  async purge(origin: string, paths: string[] | undefined, signal?: AbortSignal): Promise<void> {
    const zone = await this.#zone(origin, signal)
    if (!zone) throw new BackendError('not-found', 'There is no KeyCDN zone from whose cache files can be removed.')
    // Only with this option files are cached under the name of an alias. Otherwise the unknown host name of the zone counts.
    const single = zone.cachekeyhost === 'enabled' && zone.cacheignorequerystring !== 'disabled' && VARIANTS.every(o => !zone[o] || zone[o] === 'disabled')
    const urls = paths && single ? (await this.#aliases(zone, signal)).flatMap(a => paths.map(p => a.name + p)) : []
    if (urls.length && Buffer.byteLength(JSON.stringify({ urls })) <= BODY_LIMIT) {
      return void await this.#call({ method: 'DELETE', url: `/zones/purgeurl/${zone.id}.json`, json: { urls }, ...(signal && { signal }) })
    }
    if (paths && !await this.#context.login.confirm('Clear cache', `KeyCDN cannot remove single files from the cache of the zone ${zone.name}. Clear the cache of the whole zone?`, { ok: 'Clear Cache' })) throw new BackendError('canceled')
    await this.#call({ url: `/zones/purge/${zone.id}.json`, ...(signal && { signal }) })
  }
}

function description(body: Buffer): string | undefined {
  try { return (JSON.parse(body.toString('utf8')) as Reply<unknown>).description } catch { return undefined }
}

/** Up to 20 letters and digits. */
function zoneName(origin: string): string { return new URL(origin).hostname.replace(/^www\./, '').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 20) || 'uploadduck' }
