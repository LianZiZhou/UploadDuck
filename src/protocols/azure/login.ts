import type { Credentials, Host, OAuthConfig, OAuthTokens, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import { API_VERSION, parseSas } from './auth.ts'
import type { Authorization } from './auth.ts'

/** Login servers of Microsoft Entra ID. Any other authority in a challenge could be an attempt to steal the login. */
const AUTHORITIES = ['login.microsoftonline.com', 'login.microsoft.com', 'login.windows.net', 'login.microsoftonline.us', 'login.partner.microsoftonline.cn', 'login.chinacloudapi.cn']
/** Tokens are renewed this long before they expire. */
const RENEW_BEFORE = 2 * 60_000

/** Key, signature or nothing: what the user entered decides. */
export function credentialAuthorization(credentials: Credentials, account: string): Authorization {
  if (credentials.anonymous) return { kind: 'anonymous' }
  const secret = credentials.password?.trim() ?? ''
  const sas = parseSas(secret)
  if (sas) {
    if (sas.expires !== undefined && sas.expires < Date.now()) throw new BackendError('login-failure', 'The shared access signature has expired')
    return { kind: 'sas', sas }
  }
  const key = Buffer.from(secret, 'base64')
  if (!key.length || !/^[A-Za-z0-9+/]+={0,2}$/.test(secret)) throw new BackendError('login-failure', 'The password is neither an access key nor a shared access signature')
  return { kind: 'key', account, key }
}

/** Asks the storage account which tenant and login server is responsible for it. */
async function discoverAuthority(context: SessionContext, blobUrl: string, signal?: AbortSignal): Promise<string | undefined> {
  const http = new HttpClient({ context })
  try {
    const response = await http.send({ url: `${blobUrl}/?comp=list`, headers: { 'x-ms-version': API_VERSION }, allow: true, ...(signal && { signal }) })
    const uri = /authorization_uri="?([^\s",]+)/.exec(response.header('www-authenticate') ?? '')?.[1]
    if (!uri || !URL.canParse(uri)) return undefined
    const url = new URL(uri), tenant = url.pathname.split('/')[1]
    if (url.protocol === 'https:' && AUTHORITIES.includes(url.host) && tenant) return `https://${url.host}/${tenant}/`
    context.log.warn('Ignored the login server announced by the storage account', { host: url.host })
    return undefined
  } finally { http.close() }
}

/** Fills in the tenant unless a connection profile names one. */
export async function resolveOAuth(context: SessionContext, config: OAuthConfig, blobUrl: string, signal?: AbortSignal): Promise<OAuthConfig> {
  const generic = /^https:\/\/[^/]+\/(?:common|organizations)\//
  if (!generic.test(config.authorizationUrl) || !generic.test(config.tokenUrl)) return config
  const authority = await discoverAuthority(context, blobUrl, signal)
  if (!authority) return config
  return { ...config, authorizationUrl: config.authorizationUrl.replace(generic, authority), tokenUrl: config.tokenUrl.replace(generic, authority) }
}

/** Keeps the access token of Microsoft Entra ID valid; parallel requests share one renewal. */
export class TokenSource {
  readonly #context: SessionContext
  readonly #host: Host
  readonly #descriptor: ProtocolDescriptor
  readonly #config: OAuthConfig
  readonly #closing = new AbortController()
  #tokens: OAuthTokens | undefined
  #renewal: Promise<OAuthTokens> | undefined
  /** Token that the last request used. */
  #used: string | undefined

  constructor(context: SessionContext, host: Host, descriptor: ProtocolDescriptor, config: OAuthConfig) {
    this.#context = context
    this.#host = host
    this.#descriptor = descriptor
    this.#config = config
  }

  get tokens(): OAuthTokens | undefined { return this.#tokens }

  async authorize(signal?: AbortSignal): Promise<void> {
    this.#tokens = await this.#context.oauth.authorize(this.#host, this.#descriptor, this.#config, signal && { signal })
  }

  async token(): Promise<string> {
    if (!this.#tokens) await this.authorize(this.#closing.signal)
    if ((this.#tokens!.expiresAt ?? Infinity) - RENEW_BEFORE < Date.now()) await this.#renew()
    this.#used = this.#tokens!.accessToken
    return this.#used
  }

  /** After the server rejected a token. */
  async refresh(): Promise<void> {
    // Another request may have renewed it in the meantime.
    if (this.#renewal || this.#used === this.#tokens?.accessToken) await this.#renew()
  }

  close(): void { this.#closing.abort() }

  async #renew(): Promise<void> {
    this.#renewal ??= this.#context.oauth.refresh(this.#host, this.#descriptor, this.#config, this.#tokens!, this.#closing.signal)
    try { this.#tokens = await this.#renewal } finally { this.#renewal = undefined }
  }
}
