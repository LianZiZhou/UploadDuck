import { parseIdToken } from '../../core/auth/oauth.ts'
import type { OAuthConfig, OAuthTokens } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { OutgoingRequest } from '../../core/net/http.ts'
import type { DavAuth } from '../webdav/auth.ts'
import type { DavHttp } from './dav.ts'

const ISSUER = 'http://openid.net/specs/connect/1.0/issuer'

interface WebFinger { links?: { rel?: string; href?: string }[] }
interface Discovery { authorization_endpoint?: string; token_endpoint?: string; scopes_supported?: string[] }

async function document<T>(http: DavHttp, url: string, signal: AbortSignal | undefined): Promise<T | undefined> {
  const response = await http.request({ url, headers: { accept: 'application/json' }, noAuth: true, allow: true, ...(signal && { signal }) })
  if (!response.ok) { await response.discard(); return undefined }
  // Servers without the document often answer with their web interface instead.
  try { return JSON.parse(await response.text()) as T } catch { return undefined }
}

/**
 * Completes the endpoints of an OAuth configuration from the server: WebFinger names the identity provider (the server
 * itself by default), whose discovery document lists the endpoints. Endpoints set by a connection profile win.
 */
export async function resolveOAuth(http: DavHttp, server: string, config: OAuthConfig, signal?: AbortSignal): Promise<OAuthConfig> {
  if (config.authorizationUrl && config.tokenUrl) return config
  const finger = await document<WebFinger>(http, `${server}/.well-known/webfinger?resource=${encodeURIComponent(server)}`, signal)
  const issuer = (finger?.links?.find(l => l.rel === ISSUER)?.href ?? server).replace(/\/$/, '')
  const insecure = () => new BackendError('ssl-failure', 'The identity provider of the server does not use a secure connection.')
  // The authorization address is opened in the browser, which would start other programs for other kinds of address.
  const isWeb = (url: string) => /^https:\/\//i.test(url) || (server.startsWith('http:') && /^http:\/\//i.test(url))
  if (!isWeb(issuer)) throw insecure()
  const provider = await document<Discovery>(http, `${issuer}/.well-known/openid-configuration`, signal)
  if (!provider?.authorization_endpoint || !provider.token_endpoint) {
    throw new BackendError('unsupported', 'The server does not offer a login with OpenID Connect. Choose Nextcloud or ownCloud and log in with an app password instead.')
  }
  const endpoints = [provider.authorization_endpoint, provider.token_endpoint]
  if (!endpoints.every(isWeb)) throw insecure()
  return {
    ...config, authorizationUrl: endpoints[0]!, tokenUrl: endpoints[1]!,
    scopes: config.scopes.filter(s => !provider.scopes_supported || provider.scopes_supported.includes(s)),
    // OpenID Connect only grants offline access, i.e. a refresh token, after asking for consent.
    authorizationParams: { prompt: 'consent', ...config.authorizationParams },
  }
}

/** Name for the bookmark. The login works without it. */
export function accountOf({ idToken }: OAuthTokens): string | undefined {
  try { return idToken === undefined ? undefined : parseIdToken(idToken).preferred_username } catch { return undefined }
}

/** Uploads cannot be repeated after a 401, so tokens are renewed this long before they expire. */
const MARGIN_MS = 60_000

export class BearerAuth implements DavAuth {
  #tokens: OAuthTokens
  #renewal: Promise<void> | undefined
  readonly #refresh: (tokens: OAuthTokens) => Promise<OAuthTokens>
  constructor(tokens: OAuthTokens, refresh: (tokens: OAuthTokens) => Promise<OAuthTokens>) { this.#tokens = tokens; this.#refresh = refresh }

  /** Parallel requests share one refresh. */
  #renew(): Promise<void> {
    this.#renewal ??= this.#refresh(this.#tokens).then(t => { this.#tokens = t }).finally(() => { this.#renewal = undefined })
    return this.#renewal
  }

  async authorize(request: OutgoingRequest): Promise<void> {
    if (this.#tokens.expiresAt !== undefined && this.#tokens.expiresAt - MARGIN_MS < Date.now()) await this.#renew()
    request.headers.authorization = `Bearer ${this.#tokens.accessToken}`
  }

  async challenge(): Promise<boolean> {
    await this.#renew()
    return true
  }
}
