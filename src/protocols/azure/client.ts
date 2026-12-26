import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { Readable } from 'node:stream'
import type { Host, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import type { PathRef } from '../../core/contracts/item.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse, OutgoingRequest } from '../../core/net/http.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { retry, runOnce } from '../../core/util/async.ts'
import { encodePath, keyOf, volumeOf } from '../../core/util/paths.ts'
import { keyOfPath } from '../googlestorage/names.ts'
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

export interface BlobName { container: string; key: string; versionId?: string; /** Stands for the container itself. */ root?: boolean }

export function blobName(ref: PathRef): BlobName {
  const container = volumeOf(ref.path)
  if (!container) throw new BackendError('invalid-argument', 'Files can only be stored in containers', { path: ref.path })
  const inside = keyOf(ref.path)
  return { container, key: keyOfPath(inside), ...(inside === '' && { root: true }), ...(ref.versionId !== undefined && { versionId: ref.versionId }) }
}

/** URLs resolve such segments, also when they are escaped, and would lead to something else. */
export function isAddressable(key: string): boolean { return !key.split('/').some(part => part === '.' || part === '..') }

/** Unused name in the same folder, for something that has to wait there until it can take the place of `name`. */
export function sibling(name: BlobName, id: string = randomUUID()): BlobName {
  return { container: name.container, key: `${name.key.slice(0, name.key.lastIndexOf('/') + 1)}.${id}` }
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

/**
 * Whether the server created something (or changed it, with `last-modified`) while a request was under way that began at
 * `started` (`performance.now()`). Both times come from the clock of the server, which reports seconds.
 */
export function createdSince(started: number, response: HttpResponse, header = response.header('x-ms-creation-time') ? 'x-ms-creation-time' : 'last-modified'): boolean {
  const time = (name: string) => Date.parse(response.header(name) ?? '')
  return time(header) >= time('date') - (performance.now() - started) - 1000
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
  /** Repetitions after failures of the connection. */
  readonly #retries: number

  constructor(context: SessionContext, endpoint: Endpoint, authorization: Authorization) {
    this.endpoint = endpoint
    this.authorization = authorization
    this.#retries = context.options.getNumber('connection.retry', 2)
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
    if (!isAddressable(key) || container === '.' || container === '..') throw new BackendError('invalid-filename', 'Azure Storage cannot address names consisting of dots only', { path: `/${container}/${key}` })
    // The names of system containers begin with a dollar sign.
    return `${base}/${encodeURIComponent(container).replace('%24', '$')}${key && '/' + encodePath(key)}`
  }

  /** Resolves with the response headers received; the caller consumes the body. */
  async open(request: AzureRequest): Promise<HttpResponse> {
    const { container, key, dfs, headers = {}, ...rest } = request
    // HttpClient lower-cases names, but the service keeps the case of metadata names for display.
    const cased = Object.keys(headers).filter(name => name !== name.toLowerCase())
    try {
      // The service never redirects, and whoever does must not get the authorization.
      return await this.#http.request({ redirect: 'manual', ...rest, url: this.url(container, key, dfs), headers: { ...headers, ...(cased.length > 0 && { [CASE_HEADER]: cased.join(',') }) } })
    } catch (e) {
      const error = toBackendError(e), { authorization } = this
      if (!(rest.body instanceof Readable) || error.status !== 401 || authorization.kind !== 'token') throw error
      // The content cannot be sent again from here. The transfer repeats it with a new token.
      await authorization.refresh()
      throw new BackendError('expired-token', error.message, { status: 401, cause: e })
    }
  }

  /** Discards the response body. */
  async send(request: AzureRequest): Promise<HttpResponse> {
    const response = await this.open(request)
    await response.discard()
    return response
  }

  /** For requests whose repetition would fail after a lost answer. `check` looks for what the request did since `started`. */
  once(request: AzureRequest, check: (started: number) => Promise<HttpResponse | undefined>): Promise<HttpResponse> {
    const started = performance.now()
    return runOnce(() => this.send({ ...request, retries: 0 }), () => check(started), this.#repeat(request))
  }

  /** Deletes something. When the answer to an earlier attempt got lost, it is fine that nothing is there any more. */
  remove(request: AzureRequest): Promise<HttpResponse> {
    return retry(attempt => this.send({ ...request, method: 'DELETE', retries: 0, ...(attempt > 0 && { allow: [404] }) }), this.#repeat(request))
  }

  #repeat({ signal }: AzureRequest) { return { retries: this.#retries, ...(signal && { signal }) } }

  async xml(request: AzureRequest): Promise<XmlNode> { return (await this.open(request)).xml() }

  /** Properties of a blob, version or snapshot. */
  head(name: BlobName, signal?: AbortSignal, allow?: number[]): Promise<HttpResponse> {
    return this.send({ method: 'HEAD', container: name.container, key: name.key, query: revisionQuery(name), ...(allow && { allow }), ...(signal && { signal }) })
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
