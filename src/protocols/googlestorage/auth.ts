import { createPrivateKey, sign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { Credentials, Host, OAuthTokens, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'

/** A service account key, as downloaded in JSON format from the Google Cloud console. */
export interface ServiceAccount { email: string; keyId?: string; key: KeyObject; tokenUrl: string; project?: string }

const RENEW_BEFORE = 60_000
const JUST_RENEWED = 5_000

/** Supplies access tokens; parallel requests share one renewal. */
export class TokenSource {
  readonly account: ServiceAccount | undefined
  readonly #obtain: () => Promise<OAuthTokens>
  readonly #refresh: (tokens: OAuthTokens) => Promise<OAuthTokens>
  readonly #consent: (() => Promise<OAuthTokens>) | undefined
  readonly #close: () => void
  #tokens: OAuthTokens | undefined
  #pending: Promise<OAuthTokens> | undefined
  #renewed = 0

  constructor(o: { obtain(): Promise<OAuthTokens>; refresh?(tokens: OAuthTokens): Promise<OAuthTokens>; consent?(): Promise<OAuthTokens>; account?: ServiceAccount; close?(): void }) {
    this.account = o.account
    this.#obtain = o.obtain
    this.#refresh = o.refresh ?? o.obtain
    this.#consent = o.consent
    this.#close = o.close ?? (() => undefined)
  }

  async token(): Promise<string> {
    const tokens = this.#tokens
    const valid = tokens && (tokens.expiresAt === undefined || tokens.expiresAt > Date.now() + RENEW_BEFORE)
    return (valid ? tokens : await this.#share(this.#obtain)).accessToken
  }

  /** After the server rejected a token. Late rejections of requests that were sent with the previous token are ignored. */
  async renew(): Promise<void> {
    const tokens = this.#tokens
    if (tokens && Date.now() - this.#renewed < JUST_RENEWED) return
    await this.#share(tokens ? () => this.#refresh(tokens) : this.#obtain)
    this.#renewed = Date.now()
  }

  /** Asks the user for all permissions again. False when that is not possible. */
  async consent(): Promise<boolean> {
    if (!this.#consent) return false
    await this.#share(this.#consent)
    return true
  }

  close(): void { this.#close() }

  #share(fn: () => Promise<OAuthTokens>): Promise<OAuthTokens> {
    this.#pending ??= fn().then(tokens => (this.#tokens = tokens)).finally(() => { this.#pending = undefined })
    return this.#pending
  }
}

/** The key is a file, or its content when it was given in place of a password (command line). */
export async function loadServiceAccount(credentials: Credentials): Promise<ServiceAccount | undefined> {
  if (hasInlineKey(credentials)) return parseServiceAccount(credentials.password!)
  if (!credentials.identityFile) return undefined
  const path = credentials.identityFile.replace(/^~(?=[\\/])/, homedir())
  const text = await readFile(path, 'utf8').catch(e => { throw new BackendError('login-failure', `Cannot read the key file ${path}`, { cause: e }) })
  return parseServiceAccount(text)
}

export function hasInlineKey(credentials: Credentials): boolean { return credentials.password?.trimStart().startsWith('{') ?? false }

export function parseServiceAccount(text: string): ServiceAccount {
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) as Record<string, unknown> } catch { /* reported below */ }
  const { type, client_email: email, private_key: pem, private_key_id: keyId, token_uri: tokenUrl, project_id: project } = json
  if (type !== 'service_account' || typeof email !== 'string' || typeof pem !== 'string') {
    throw new BackendError('login-failure', 'The file is not a JSON key of a Google service account')
  }
  let key: KeyObject
  // The cause is left out, because it could quote the key.
  try { key = createPrivateKey(pem) } catch { throw new BackendError('login-failure', 'The private key of the service account is damaged') }
  return {
    email, key, tokenUrl: typeof tokenUrl === 'string' ? tokenUrl : 'https://oauth2.googleapis.com/token',
    ...(typeof keyId === 'string' && { keyId }), ...(typeof project === 'string' && { project }),
  }
}

/** Signed request for an access token (RFC 7523 section 2.1). */
export function createAssertion(account: ServiceAccount, scopes: string[], now = Date.now()): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const issued = Math.floor(now / 1000)
  const content = part({ alg: 'RS256', typ: 'JWT', ...(account.keyId && { kid: account.keyId }) })
    + '.' + part({ iss: account.email, scope: scopes.join(' '), aud: account.tokenUrl, iat: issued, exp: issued + 3600 })
  return `${content}.${sign('sha256', Buffer.from(content), account.key).toString('base64url')}`
}

/** Tokens of a service account when a key is given, otherwise of the user who logs in with the browser. */
export async function createTokenSource(context: SessionContext, host: Host, descriptor: ProtocolDescriptor, credentials: Credentials, signal?: AbortSignal): Promise<TokenSource> {
  const { oauth } = descriptor
  if (!oauth) throw new BackendError('unsupported', 'The connection profile has no OAuth configuration')
  const account = await loadServiceAccount(credentials)
  if (!account) {
    const user = credentials.username ? { ...host, username: credentials.username } : host
    // Only the first token may be abandoned together with the connection attempt.
    let attempt = signal
    return new TokenSource({
      obtain: () => {
        const options = attempt && { signal: attempt }
        attempt = undefined
        return context.oauth.authorize(user, descriptor, oauth, options)
      },
      refresh: tokens => context.oauth.refresh(user, descriptor, oauth, tokens),
      consent: () => context.oauth.authorize(user, descriptor, oauth, { force: true, ...(signal && { signal }) }),
    })
  }
  const http = new HttpClient({
    context,
    mapError: (response, body) => {
      if (response.status >= 500 || response.status === 429) return undefined
      let reply: { error?: string; error_description?: string } = {}
      try { reply = JSON.parse(body.toString('utf8')) as typeof reply } catch { /* not JSON */ }
      return new BackendError('login-failure', reply.error_description || reply.error || 'The key of the service account was rejected', { status: response.status })
    },
  })
  return new TokenSource({
    account,
    obtain: async () => {
      const reply = await http.json<{ access_token?: string; expires_in?: number } | undefined>({
        method: 'POST', url: account.tokenUrl,
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: createAssertion(account, oauth.scopes) }),
      })
      if (!reply?.access_token) throw new BackendError('interoperability', 'The token server returned no access token')
      return { accessToken: reply.access_token, expiresAt: Date.now() + (reply.expires_in ?? 3600) * 1000 }
    },
    close: () => http.close(),
  })
}
