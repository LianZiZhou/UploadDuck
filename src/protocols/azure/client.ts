import net from 'node:net'
import type { Host, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import type { PathRef } from '../../core/contracts/item.ts'
import { BackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse, OutgoingRequest } from '../../core/net/http.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { encodePath, keyOf, volumeOf } from '../../core/util/paths.ts'
import { API_VERSION, delegationSas, serviceSas, sharedKey } from './auth.ts'
import type { Authorization, SasRequest, SignableRequest, UserDelegationKey } from './auth.ts'
import { azureError } from './errors.ts'

export interface Endpoint {
  account: string
  /** Base URL of the Blob service, without trailing slash. Includes the account for path-style addresses. */
  blob: string
  /** Base URL of the Data Lake Storage service when it can be derived from the host name. */
  dfs?: string
}

/** First label of `<account>.blob.<cloud suffix>`; the same for the read-only secondary endpoint. */
export function accountOf(hostname: string): string | undefined {
  return /^([^.]+)\.(?:.+\.)?(?:blob|dfs)\./i.exec(hostname)?.[1]?.replace(/-secondary$/, '')
}

/** Works for all clouds, private links and DNS zones; addresses without account in the host name (Azurite) carry it in the path. */
export function resolveEndpoint(host: Host, descriptor: ProtocolDescriptor, username?: string): Endpoint {
  let hostname = (host.hostname || descriptor.defaultHostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  const account = username?.trim() || accountOf(hostname)
  if (!account) throw new BackendError('invalid-argument', 'The storage account name is missing')
  if (hostname.startsWith('blob.')) hostname = `${account}.${hostname}`
  hostname = hostname.replace(/\.dfs\./, '.blob.')
  const pathStyle = net.isIP(hostname) !== 0 || !hostname.includes('.')
  const prefix = descriptor.context !== undefined ? descriptor.context.replace(/^\/*(?=.)/, '/').replace(/\/+$/, '') : pathStyle ? `/${account}` : ''
  const scheme = descriptor.secure ? 'https' : 'http'
  const base = (name: string) => `${scheme}://${net.isIPv6(name) ? `[${name}]` : name}${host.port && host.port !== (descriptor.secure ? 443 : 80) ? `:${host.port}` : ''}${prefix}`
  return { account, blob: base(hostname), ...(hostname.includes('.blob.') && { dfs: base(hostname.replace('.blob.', '.dfs.')) }) }
}

/** Parsed `versionId` of a reference. */
export type Revision =
  | { kind: 'versionid' | 'snapshot'; value: string }
  /** Soft-deleted file of an account with a hierarchical namespace. */
  | { kind: 'deletion'; value: string }
  /** Soft-deleted file without versioning. */
  | { kind: 'deleted' }

export function parseRevision(id: string): Revision {
  if (id === 'deleted') return { kind: 'deleted' }
  const prefixed = /^(snapshot|deletion):(.+)$/.exec(id)
  return prefixed ? { kind: prefixed[1] as 'snapshot' | 'deletion', value: prefixed[2]! } : { kind: 'versionid', value: id }
}

export interface BlobName { container: string; key: string; versionId?: string }

export function blobName(ref: PathRef): BlobName {
  const container = volumeOf(ref.path)
  if (!container) throw new BackendError('invalid-argument', 'Files can only be stored in containers', { path: ref.path })
  const key = keyOf(ref.path)
  if (key.split('/').some(part => part === '.' || part === '..')) throw new BackendError('invalid-filename', 'Azure Storage cannot address names consisting of dots only', { path: ref.path })
  return { container, key, ...(ref.versionId !== undefined && { versionId: ref.versionId }) }
}

/** Query parameter that addresses the version or snapshot of `name`. */
export function revisionQuery(name: BlobName): Record<string, string> {
  if (name.versionId === undefined) return {}
  const revision = parseRevision(name.versionId)
  if (revision.kind === 'versionid' || revision.kind === 'snapshot') return { [revision.kind]: revision.value }
  throw new BackendError('unsupported', 'Restore the deleted file before opening it', { path: `/${name.container}/${name.key}` })
}

export interface AzureRequest extends Omit<HttpRequest, 'url' | 'headers'> {
  container?: string
  key?: string
  /** Use the Data Lake Storage endpoint. */
  dfs?: boolean
  headers?: Record<string, string | number | undefined>
}

/** Lists header names whose case matters; removed again before sending. */
const CASE_HEADER = 'x-uploadduck-case'
/** For requests that the server completes only after moving or checking a lot of data. */
export const LONG_TIMEOUT = 5 * 60_000
/** Validity of signatures for the source of a server-side copy. */
const COPY_SAS_VALIDITY = 60 * 60_000

/** REST client of one storage account. */
export class AzureClient {
  readonly endpoint: Endpoint
  readonly authorization: Authorization
  readonly #http: HttpClient

  constructor(context: SessionContext, endpoint: Endpoint, authorization: Authorization) {
    this.endpoint = endpoint
    this.authorization = authorization
    this.#http = new HttpClient({
      context,
      authorize: request => this.#authorize(request),
      onUnauthorized: async () => {
        if (authorization.kind !== 'token') return false
        await authorization.refresh()
        return true
      },
      mapError: (response, body) => {
        const after = Number(response.header('retry-after'))
        return azureError(response.status, response.header('x-ms-error-code'), body.toString('utf8'), {
          ...this.#remotePath(response.url), ...(after > 0 && { retryAfter: Math.min(after * 1000, 120_000) }),
        })
      },
    })
  }

  url(container = '', key = '', dfs = false): string {
    const base = dfs ? this.endpoint.dfs : this.endpoint.blob
    if (base === undefined) throw new BackendError('unsupported', 'The Data Lake Storage endpoint of this server is unknown')
    return `${base}/${container}${key && '/' + encodePath(key)}`
  }

  /** Resolves with the response headers received; the caller consumes the body. */
  open(request: AzureRequest): Promise<HttpResponse> {
    const { container, key, dfs, headers = {}, ...rest } = request
    // HttpClient lower-cases names, but the service keeps the case of metadata names for display.
    const cased = Object.keys(headers).filter(name => name !== name.toLowerCase())
    return this.#http.request({ ...rest, url: this.url(container, key, dfs), headers: { ...headers, ...(cased.length > 0 && { [CASE_HEADER]: cased.join(',') }) } })
  }

  /** Discards the response body. */
  async send(request: AzureRequest): Promise<HttpResponse> {
    const response = await this.open(request)
    await response.discard()
    return response
  }

  async xml(request: AzureRequest): Promise<XmlNode> { return (await this.open(request)).xml() }

  /** Properties of a blob, version or snapshot. */
  head(name: BlobName, signal?: AbortSignal): Promise<HttpResponse> {
    return this.send({ method: 'HEAD', container: name.container, key: name.key, query: revisionQuery(name), ...(signal && { signal }) })
  }

  /** Adds what authorizes `request`; also used for the parts of a batch. */
  async sign(request: SignableRequest): Promise<void> {
    const { authorization } = this
    if (authorization.kind === 'sas') {
      // The URL object is reused when a request is repeated.
      if (!request.url.searchParams.has('sig')) request.url.search = [request.url.search.slice(1), authorization.sas.query].filter(Boolean).join('&')
      return
    }
    request.headers['x-ms-date'] = new Date().toUTCString()
    if (authorization.kind === 'token') request.headers.authorization = `Bearer ${await authorization.token()}`
    if (authorization.kind === 'key') request.headers.authorization = sharedKey(request, authorization.account, authorization.key)
  }

  /**
   * Source of a server-side copy as headers. `x-ms-copy-source` is fetched by the service like by any other client unless
   * `sameAccount` says that the operation reads it with the authorization of the request.
   */
  async copySource(name: BlobName, sameAccount: boolean): Promise<Record<string, string>> {
    const { authorization } = this
    const revision = revisionQuery(name)
    const parameters = Object.entries(revision).map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    const headers: Record<string, string> = {}
    if (authorization.kind === 'sas') parameters.push(authorization.sas.query)
    else if (!sameAccount && authorization.kind === 'token') headers['x-ms-copy-source-authorization'] = `Bearer ${await authorization.token()}`
    else if (!sameAccount && authorization.kind === 'key') return { 'x-ms-copy-source': this.signedUrl(name, Date.now() + COPY_SAS_VALIDITY)! }
    headers['x-ms-copy-source'] = this.url(name.container, name.key) + (parameters.length ? '?' + parameters.join('&') : '')
    return headers
  }

  /** URL with read permission, or undefined when this login cannot sign one. */
  signedUrl(name: BlobName, expires: number, delegation?: UserDelegationKey): string | undefined {
    const [parameter, value] = Object.entries(revisionQuery(name))[0] ?? []
    const request: SasRequest = {
      account: this.endpoint.account, container: name.container, key: name.key, permissions: 'r', expires,
      https: this.endpoint.blob.startsWith('https:'), ...(parameter && value && { revision: { parameter: parameter as 'versionid' | 'snapshot', value } }),
    }
    const { authorization } = this
    const sas = delegation ? delegationSas(delegation, request) : authorization.kind === 'key' ? serviceSas(authorization.key, request) : undefined
    return sas && `${this.url(name.container, name.key)}?${sas}`
  }

  close(): void { this.#http.close() }

  async #authorize(request: OutgoingRequest): Promise<void> {
    const { headers } = request
    headers['x-ms-version'] = API_VERSION
    const cased = headers[CASE_HEADER]
    if (cased !== undefined) {
      delete headers[CASE_HEADER]
      for (const name of String(cased).split(',')) {
        const value = headers[name.toLowerCase()]!
        delete headers[name.toLowerCase()]
        headers[name] = value
      }
    }
    await this.sign(request)
  }

  #remotePath(url: URL): { path?: string } {
    const base = [this.endpoint.blob, this.endpoint.dfs].find(b => b !== undefined && url.href.startsWith(b + '/'))
    const path = base && url.origin + url.pathname
    return path && path.length > base.length + 1 ? { path: decodeURIComponent(path.slice(base.length)) } : {}
  }
}
