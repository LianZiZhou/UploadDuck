import type { Readable } from 'node:stream'
import type { Host, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, httpStatusToCode, toBackendError } from '../../core/errors.ts'
import { HttpClient, rangeHeader } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { sleep } from '../../core/util/async.ts'
import { BearerTokens, checkedUrl, hideRequestPath, httpError, parseFields, rangeOf, withTranscript } from '../storegate/shared.ts'
import type { Download, LogEntry, Pagination } from './types.ts'

/** Largest page of a listing. */
const PAGE_SIZE = 300
const VIRUS = 'avScan.virusFound'
/** Files that are too large for the virus scan can still be downloaded; infected ones cannot. */
const ACCEPTED = 'avScan.fileTooBig'
const PREPARATION_TIMEOUT = 10 * 60_000

type ApiRequest = Omit<HttpRequest, 'url'> & { resource: string }

/** Requests to the DeepBox API, and to the pre-signed addresses it hands out for downloads. Those never see the access token. */
export class DeepBoxApi {
  readonly #tokens: BearerTokens
  readonly #http: HttpClient
  readonly #storage: HttpClient
  readonly #secure: boolean

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    this.#secure = descriptor.secure
    this.#tokens = new BearerTokens(host, descriptor, context)
    this.#http = new HttpClient({
      context, mapError,
      baseUrl: `${descriptor.secure ? 'https' : 'http'}://${host.hostname}:${host.port}/api/v1`,
      headers: { accept: 'application/json, */*' }, authorize: this.#tokens.authorize, onUnauthorized: this.#tokens.onUnauthorized,
    })
    this.#storage = new HttpClient({ context: withTranscript(context, hideRequestPath), mapError: response => httpError('The download server', response) })
  }

  login(signal?: AbortSignal): Promise<void> { return this.#tokens.login(signal) }

  close(): void {
    this.#tokens.close()
    this.#http.close()
    this.#storage.close()
  }

  request({ resource, ...request }: ApiRequest): Promise<HttpResponse> {
    // A lost answer does not tell whether a change was made.
    return this.#http.request({ ...request, url: `/${resource}`, ...((request.method ?? 'GET') !== 'GET' && { retries: 0 }) })
  }

  async json<T>(request: ApiRequest): Promise<T> { return (await this.request(request)).json<T>() }

  async send(request: ApiRequest): Promise<void> { await (await this.request(request)).discard() }

  /** Reads a listing to the end. `field` names the property that contains the entries. */
  async *pages<T, P extends { pagination: Pagination }>(resource: string, field: keyof P, query: Record<string, string | boolean>, signal?: AbortSignal): AsyncGenerator<T[]> {
    for (let offset = 0; ;) {
      const page = await this.json<P>({ resource, query: { ...query, offset, limit: PAGE_SIZE }, ...(signal && { signal }) })
      const entries = page[field] as T[]
      yield entries
      offset += entries.length
      if (!entries.length || entries.length < (page.pagination.limit ?? PAGE_SIZE)) return
    }
  }

  async all<T, P extends { pagination: Pagination }>(resource: string, field: keyof P, query: Record<string, string | boolean>, signal?: AbortSignal): Promise<T[]> {
    const out: T[] = []
    for await (const page of this.pages<T, P>(resource, field, query, signal)) out.push(...page)
    return out
  }

  /** Pre-signed address of a file, valid for 30 minutes. */
  async downloadUrl(nodeId: string, signal?: AbortSignal): Promise<string> {
    try {
      const response = await this.request({ resource: `nodes/${nodeId}/downloadUrl`, query: { acceptMessageIds: ACCEPTED }, ...(signal && { signal }) })
      const text = await response.text()
      return this.#checked(text.startsWith('"') ? JSON.parse(text) : text)
    } catch (e) {
      // Without the right to direct downloads the file has to be prepared first.
      const error = toBackendError(e)
      if (error.status !== 403) throw error
      return this.#prepareDownload(nodeId, signal)
    }
  }

  async #prepareDownload(nodeId: string, signal?: AbortSignal): Promise<string> {
    const deadline = Date.now() + PREPARATION_TIMEOUT
    let download = await this.json<Download>({ method: 'POST', resource: 'downloads', json: { nodes: [nodeId], includeHidden: true }, ...(signal && { signal }) })
    for (let delay = 250; !download.downloadUrl; delay = Math.min(delay * 2, 5000)) {
      if (download.status === 'failed') throw scanError(download.logEntries) ?? new BackendError('access-denied', 'DeepBox could not prepare the download')
      if (Date.now() > deadline) throw new BackendError('connection-timeout', 'DeepBox did not prepare the download in time')
      const issues = download.status === 'ready-with-issues' ? scanError(download.logEntries) : undefined
      if (issues) throw issues
      await sleep(delay, signal)
      download = await this.json<Download>({ resource: `downloads/${download.downloadId}/status`, query: { acceptMessageIds: ACCEPTED }, ...(signal && { signal }) })
      // It does not come later: the server holds it back because of an issue that is not accepted above.
      if (download.status.startsWith('ready') && !download.downloadUrl) throw scanError(download.logEntries) ?? new BackendError('access-denied', `DeepBox does not allow to download this file: ${download.logEntries.map(e => e.info || e.messageId).join(', ')}`)
    }
    return this.#checked(download.downloadUrl)
  }

  #checked(address: unknown): string { return checkedUrl(address, this.#secure, 'DeepBox').href }

  async download(nodeId: string, offset: number, length: number | undefined, signal?: AbortSignal): Promise<Readable> {
    const url = await this.downloadUrl(nodeId, signal)
    const range = rangeHeader(offset, length)
    const response = await this.#storage.request({ url, noAuth: true, allow: [416], ...(range && { headers: { range } }), ...(signal && { signal }) })
    return rangeOf(response, { offset, length, signal })
  }
}

function scanError(entries: Pick<LogEntry, 'messageId'>[]): BackendError | undefined {
  return entries.some(e => e.messageId === VIRUS) ? new BackendError('access-denied', 'DeepBox found a virus in this file and does not allow to download it') : undefined
}

function mapError(response: HttpResponse, body: Buffer): BackendError {
  const { message, messageId, details } = parseFields(body)
  const text = [message, ...(Array.isArray(details) ? details : [])].filter(v => typeof v === 'string' && v).join(' ')
  // 422 reports missing rights on the contents of a folder.
  return (typeof messageId === 'string' && scanError([{ messageId }])) || httpError('DeepBox', response, text, response.status === 422 ? 'access-denied' : httpStatusToCode(response.status))
}
