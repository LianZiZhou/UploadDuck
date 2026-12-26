import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BackendError } from '../../../core/errors.ts'
import { sleep } from '../../../core/util/async.ts'
import { awsCall, awsCodeOf } from './client.ts'
import { endpointOf } from './endpoints.ts'
import { awsDirectory } from './profiles.ts'
import { browserCode } from './browser.ts'
import { setting } from './settings.ts'
import type { AuthEnv, AwsCredentials } from './types.ts'

/** An IAM Identity Center portal. `name` is the `sso-session` section of the AWS CLI configuration. */
export interface SsoSession { startUrl: string; region: string; name?: string; scopes: string[] }

/** Cache file format shared with the AWS CLI and SDKs. */
interface CachedToken {
  startUrl: string; region: string; accessToken: string; expiresAt: string
  clientId?: string; clientSecret?: string; registrationExpiresAt?: string; refreshToken?: string
}
interface Registration { clientId: string; clientSecret: string; clientSecretExpiresAt?: number }
interface TokenResponse { accessToken?: string; expiresIn?: number; refreshToken?: string }

const REFRESH_WINDOW = 5 * 60_000
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')

function cacheFile(env: AuthEnv, session: SsoSession): string {
  return join(awsDirectory(env.context.options), 'sso', 'cache', createHash('sha1').update(session.name ?? session.startUrl).digest('hex') + '.json')
}

async function readCache(env: AuthEnv, session: SsoSession): Promise<CachedToken | undefined> {
  try {
    const token = JSON.parse(await readFile(cacheFile(env, session), 'utf8')) as Partial<CachedToken>
    const valid = typeof token.accessToken === 'string' && Number.isFinite(Date.parse(token.expiresAt ?? ''))
      && (token.startUrl === undefined || token.startUrl === session.startUrl) && (token.region === undefined || token.region === session.region)
    return valid ? token as CachedToken : undefined
  } catch { return undefined }
}

async function writeCache(env: AuthEnv, session: SsoSession, token: CachedToken): Promise<void> {
  const file = cacheFile(env, session)
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await mkdir(join(file, '..'), { recursive: true, mode: 0o700 })
    await writeFile(temporary, JSON.stringify(token), { mode: 0o600 })
    await chmod(temporary, 0o600)
    await rename(temporary, file)
  } catch (e) {
    await rm(temporary, { force: true }).catch(() => undefined)
    // The token still works for this session.
    env.context.log.warn('Cannot write the Identity Center token cache', { error: (e as Error).message })
  }
}

function oidc<T>(env: AuthEnv, session: SsoSession, path: string, json: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const { url } = endpointOf('sso-oidc', session.region, env.context.options)
  return awsCall(env.context, { method: 'POST', url: url + path, json, retries: 0, ...(signal && { signal }) }, r => r.json<T>())
}

async function store(env: AuthEnv, session: SsoSession, client: Pick<CachedToken, 'clientId' | 'clientSecret' | 'registrationExpiresAt'>, response: TokenResponse, previousRefresh?: string): Promise<string> {
  if (!response.accessToken) throw new BackendError('interoperability', 'IAM Identity Center returned no access token')
  const refreshToken = response.refreshToken ?? previousRefresh
  await writeCache(env, session, {
    startUrl: session.startUrl, region: session.region, accessToken: response.accessToken,
    expiresAt: iso(Date.now() + (response.expiresIn ?? 3600) * 1000), ...client, ...(refreshToken && { refreshToken }),
  })
  return response.accessToken
}

/** Access token of the portal: cached, refreshed, or from a sign-in in the browser. `force` ignores the cached access token. */
export async function ssoToken(env: AuthEnv, session: SsoSession, options: { signal?: AbortSignal; force?: boolean } = {}): Promise<string> {
  const { signal, force } = options
  const cached = await readCache(env, session)
  if (cached) {
    const remaining = Date.parse(cached.expiresAt) - Date.now()
    if (!force && remaining > REFRESH_WINDOW) return cached.accessToken
    const { clientId, clientSecret, registrationExpiresAt, refreshToken } = cached
    if (clientId && clientSecret && refreshToken && Date.parse(registrationExpiresAt ?? '') > Date.now()) {
      try {
        const response = await oidc<TokenResponse>(env, session, '/token', { clientId, clientSecret, grantType: 'refresh_token', refreshToken }, signal)
        return await store(env, session, { clientId, clientSecret, registrationExpiresAt }, response, refreshToken)
      } catch (e) {
        if (signal?.aborted) throw e
        env.context.log.info('Cannot refresh the Identity Center token', { code: awsCodeOf(e) })
      }
    }
    if (!force && remaining > 0) return cached.accessToken
  }
  return signIn(env, session, signal)
}

async function signIn(env: AuthEnv, session: SsoSession, signal?: AbortSignal): Promise<string> {
  const device = !env.context.oauth.redirect || env.context.options.getBoolean('s3.sso.devicecode', false)
  const registration = await oidc<Registration>(env, session, '/client/register', {
    clientName: 'UploadDuck', clientType: 'public', scopes: session.scopes,
    ...(device ? { grantTypes: [DEVICE_GRANT, 'refresh_token'] }
      // Registered without a port: any loopback port is accepted later (RFC 8252).
      : { grantTypes: ['authorization_code', 'refresh_token'], redirectUris: ['http://127.0.0.1/oauth/callback'], issuerUrl: session.startUrl }),
  }, signal)
  const { clientId, clientSecret } = registration
  const client = { clientId, clientSecret, registrationExpiresAt: iso((registration.clientSecretExpiresAt ?? 0) * 1000) }
  if (device) return store(env, session, client, await deviceFlow(env, session, registration, signal))
  const { url } = endpointOf('sso-oidc', session.region, env.context.options)
  const { code, codeVerifier, redirectUri } = await browserCode(env, {
    url: url + '/authorize', challengeMethod: 'S256', params: { client_id: clientId, scopes: session.scopes.join(' ') }, ...(signal && { signal }),
  })
  return store(env, session, client, await oidc<TokenResponse>(env, session, '/token', { clientId, clientSecret, grantType: 'authorization_code', code, codeVerifier, redirectUri }, signal))
}

async function deviceFlow(env: AuthEnv, session: SsoSession, { clientId, clientSecret }: Registration, signal?: AbortSignal): Promise<TokenResponse> {
  const start = await oidc<{ deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete?: string; expiresIn?: number; interval?: number }>(
    env, session, '/device_authorization', { clientId, clientSecret, startUrl: session.startUrl }, signal)
  const deadline = Date.now() + (start.expiresIn ?? 600) * 1000
  await env.context.oauth.open?.(start.verificationUriComplete ?? start.verificationUri)
  const confirmed = await env.context.login.confirm('AWS IAM Identity Center', `Open ${start.verificationUri} in a browser and confirm the code ${start.userCode}.`, { ok: 'Continue', cancel: 'Cancel' })
  if (!confirmed) throw new BackendError('login-canceled')
  for (let interval = (start.interval ?? 5) * 1000; Date.now() < deadline; await sleep(interval, signal)) {
    try {
      return await oidc<TokenResponse>(env, session, '/token', { clientId, clientSecret, grantType: DEVICE_GRANT, deviceCode: start.deviceCode }, signal)
    } catch (e) {
      const code = awsCodeOf(e)
      if (code === 'SlowDownException' || code === 'slow_down') interval += 5000
      else if (code !== 'AuthorizationPendingException' && code !== 'authorization_pending') throw e
    }
  }
  throw new BackendError('login-failure', 'The device code has expired before the sign-in was confirmed.')
}

/** Calls the access portal; a revoked token leads to one new sign-in. */
async function portal<T>(env: AuthEnv, session: SsoSession, path: string, query: Record<string, string | undefined>, signal?: AbortSignal): Promise<T> {
  const { url } = endpointOf('sso', session.region, env.context.options)
  const call = (token: string) => awsCall(env.context, {
    url: url + path, query, headers: { 'x-amz-sso_bearer_token': token }, ...(signal && { signal }),
  }, r => r.json<T>())
  try { return await call(await ssoToken(env, session, { ...(signal && { signal }) })) } catch (e) {
    if (awsCodeOf(e) !== 'UnauthorizedException') throw e
    return call(await ssoToken(env, session, { force: true, ...(signal && { signal }) }))
  }
}

async function all<T>(page: (token?: string) => Promise<{ items?: T[]; nextToken?: string | null }>): Promise<T[]> {
  const items: T[] = []
  let token: string | undefined
  do {
    const response = await page(token)
    items.push(...response.items ?? [])
    token = response.nextToken ?? undefined
  } while (token)
  return items
}

export interface SsoAccount { accountId: string; accountName?: string; emailAddress?: string }
export function ssoAccounts(env: AuthEnv, session: SsoSession, signal?: AbortSignal): Promise<SsoAccount[]> {
  return all(async token => {
    const r = await portal<{ accountList?: SsoAccount[]; nextToken?: string }>(env, session, '/assignment/accounts', { max_result: '100', next_token: token }, signal)
    return { items: r.accountList, nextToken: r.nextToken }
  })
}

export function ssoRoles(env: AuthEnv, session: SsoSession, accountId: string, signal?: AbortSignal): Promise<string[]> {
  return all(async token => {
    const r = await portal<{ roleList?: { roleName: string }[]; nextToken?: string }>(env, session, '/assignment/roles', { account_id: accountId, max_result: '100', next_token: token }, signal)
    return { items: r.roleList?.map(role => role.roleName), nextToken: r.nextToken }
  })
}

export async function ssoCredentials(env: AuthEnv, session: SsoSession, accountId: string, roleName: string, signal?: AbortSignal): Promise<AwsCredentials> {
  const { roleCredentials: c } = await portal<{ roleCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration: number } }>(
    env, session, '/federation/credentials', { role_name: roleName, account_id: accountId }, signal)
  if (!c) throw new BackendError('interoperability', 'IAM Identity Center returned no credentials')
  return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken, expiresAt: c.expiration }
}

export function ssoScopes(value: string | undefined): string[] { return value?.split(/[\s,]+/).filter(Boolean) ?? ['sso:account:access'] }

/** Settings of a connection without AWS CLI profile. */
export function ssoSettings(env: AuthEnv) {
  return {
    startUrl: setting(env, 'sso_start_url'), region: setting(env, 'sso_region'), account: setting(env, 'sso_account_id'), role: setting(env, 'sso_role_name'),
    scopes: ssoScopes(setting(env, 'sso_registration_scopes')),
  }
}
