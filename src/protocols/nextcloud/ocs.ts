import type { BackendErrorCode } from '../../core/errors.ts'
import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { DavHttp } from './dav.ts'
import type { Flavor, ServerStatus } from './endpoint.ts'

interface OcsMeta { status?: string; statuscode?: number | string; message?: string | null }
interface OcsEnvelope<T> { ocs?: { meta?: OcsMeta; data?: T } }

export interface OcsRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  query?: Record<string, string | number | undefined>
  form?: Record<string, string | number | undefined>
  signal?: AbortSignal | undefined
}

/** Open Collaboration Services: the JSON API next to WebDAV. */
export class Ocs {
  readonly #http: DavHttp
  readonly #root: string
  /** `root` is the encoded URL path of the installation. */
  constructor(http: DavHttp, root: string) { this.#http = http; this.#root = root }

  async request<T>(path: string, o: OcsRequest = {}): Promise<T> {
    const method = o.method ?? 'GET'
    const form = o.form && new URLSearchParams(Object.entries(o.form).flatMap(([k, v]) => v === undefined ? [] : [[k, String(v)]]))
    const response = await this.#http.request({
      method, url: `${this.#root}/ocs/v2.php/${path}`, query: { format: 'json', ...o.query },
      headers: { 'ocs-apirequest': 'true', accept: 'application/json' }, ...(form && { body: form }),
      // Failures carry a message worth showing. A repeated POST could create a second share.
      allow: [400, 403, 404, 500], ...(method !== 'GET' && { retries: 0 }), ...(o.signal && { signal: o.signal }),
    })
    const text = await response.text()
    let envelope: OcsEnvelope<T> | undefined
    try { envelope = JSON.parse(text) as OcsEnvelope<T> } catch { /* reported below */ }
    const meta = envelope?.ocs?.meta
    if (!meta) throw new BackendError(response.ok ? 'interoperability' : httpStatusToCode(response.status), `Unexpected response of the sharing API (${response.status})`, { status: response.status })
    const code = Number(meta.statuscode)
    if (code !== 100 && code !== 200) throw new BackendError(ocsStatusToCode(code), meta.message || `The server refused the request (${code})`, { status: code })
    return envelope!.ocs!.data as T
  }
}

function ocsStatusToCode(status: number): BackendErrorCode {
  if (status === 997) return 'login-failure'
  if (status === 998) return 'not-found'
  if (status === 996 || status === 999) return 'interoperability'
  return httpStatusToCode(status)
}

export interface OcsUser { id: string; email?: string | null; 'display-name'?: string; displayname?: string }

/** The parts of the capabilities document that change what this client does. PHP encodes empty objects as `[]`. */
export interface Capabilities {
  dav?: { chunking?: string; trashbin?: string; reports?: unknown }
  files?: {
    versioning?: boolean
    version_deletion?: boolean
    undelete?: boolean
    delete_from_trash?: boolean
    /** Version of the locking API of the `files_lock` app. */
    locking?: string
    privateLinks?: boolean
    chunked_upload?: { max_size?: number; max_parallel_count?: number }
    tus_support?: { version?: string; resumable?: string; extension?: string; max_chunk_size?: number; http_method_override?: string }
  }
  files_sharing?: {
    api_enabled?: boolean
    public?: { enabled?: boolean; upload?: boolean }
    /** Shortest search term for accounts (ownCloud, Infinite Scale). */
    search_min_length?: number
    /** Disabled when accounts are only found by their complete name or address (ownCloud). */
    user_enumeration?: { enabled?: boolean }
  }
  checksums?: { supportedTypes?: string[]; preferredUploadType?: string }
  spaces?: { enabled?: boolean; version?: string }
}
export interface CapabilitiesDocument { version?: { major?: number; string?: string }; capabilities?: Capabilities }

/** The product name can be themed, so what the server is able to do decides. */
export function detectFlavor(protocol: string, status: ServerStatus | undefined, capabilities: Capabilities): Flavor {
  if (capabilities.spaces?.enabled || capabilities.files?.tus_support) return 'ocis'
  const { dav, files } = capabilities
  if (dav?.trashbin || dav?.reports || files?.privateLinks !== undefined || /owncloud/i.test(status?.productname ?? '')) return 'owncloud'
  if (/nextcloud/i.test(status?.productname ?? '') || files?.versioning !== undefined || dav?.chunking) return 'nextcloud'
  return protocol === 'owncloud' ? 'owncloud' : 'nextcloud'
}
