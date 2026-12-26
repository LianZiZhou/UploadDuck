import type { Host, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { BearerTokens, checkedUrl, httpError, parseFields, withTranscript } from './shared.ts'
import type { UserInfo } from './types.ts'

/** Requests to the Storegate API of the account. */
export class StoregateApi {
  readonly #tokens: BearerTokens
  readonly #http: HttpClient
  readonly #userInfoUrl: string
  readonly #version: string
  readonly #secure: boolean
  /** Ends with a slash. */
  #base: string
  /** Origin of the web interface for this account. */
  webOrigin: string | undefined

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    this.#tokens = new BearerTokens(host, descriptor, context)
    this.#http = new HttpClient({
      context: withTranscript(context, hideTickets), mapError: (response, body) => httpError('Storegate', response, parseFields(body).message),
      headers: { accept: 'application/json' }, authorize: this.#tokens.authorize, onUnauthorized: this.#tokens.onUnauthorized,
    })
    this.#secure = descriptor.secure
    this.#base = `${descriptor.secure ? 'https' : 'http'}://${host.hostname}:${host.port}/api/`
    this.#version = context.options.getString('storegate.api.version', 'v4.3')
    this.#userInfoUrl = descriptor.oauth ? new URL('userinfo', descriptor.oauth.tokenUrl).href : ''
  }

  async login(signal?: AbortSignal): Promise<void> {
    await this.#tokens.login(signal)
    // Accounts are spread over several servers.
    const { web_url_api: api, web_url_web: web } = await this.userInfo(signal)
    if (api) this.#base = checkedUrl(api, this.#secure, 'Storegate').href.replace(/\/*$/, '/')
    if (web) this.webOrigin = checkedUrl(web, this.#secure, 'Storegate').origin
  }

  async userInfo(signal?: AbortSignal): Promise<UserInfo> {
    return await this.#http.json<UserInfo | undefined>({ url: this.#userInfoUrl, ...(signal && { signal }) }) ?? {}
  }

  close(): void {
    this.#tokens.close()
    this.#http.close()
  }

  /** `resource` is relative to the versioned API, or an absolute URL that the server has handed out. */
  request({ resource, ...request }: Omit<HttpRequest, 'url'> & { resource: string }): Promise<HttpResponse> {
    return this.#http.request({
      ...request, url: /^https?:/i.test(resource) ? checkedUrl(resource, this.#secure, 'Storegate') : `${this.#base}${this.#version}/${resource}`,
      // A lost answer does not tell whether a change was made.
      ...((request.method ?? 'GET') !== 'GET' && { retries: 0 }),
    })
  }

  async json<T>(request: Parameters<StoregateApi['request']>[0]): Promise<T> { return (await this.request(request)).json<T>() }

  async send(request: Parameters<StoregateApi['request']>[0]): Promise<number> {
    const response = await this.request(request)
    await response.discard()
    return response.status
  }
}

/** Download tickets and upload sessions are part of the URL and work without further login. */
function hideTickets(line: string): string {
  return line.replace(/^(GET \S*\/download\/)\S+/, '$1********').replace(/^((?:PUT|DELETE) \S*\/upload\b)\S+/, '$1/********').replace(/^(location: https?:\/\/[^/\s]+).*/i, '$1/********')
}
