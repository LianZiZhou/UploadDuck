import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Host } from '../../../core/contracts/index.ts'
import { BackendError } from '../../../core/errors.ts'
import { Mutex, sleep, throwIfAborted } from '../../../core/util/async.ts'
import { awsCall, awsCodeOf } from './client.ts'
import { localTime } from './clock.ts'
import { endpointOf } from './endpoints.ts'
import { awsDirectory } from './profiles.ts'
import { browserCode } from './browser.ts'
import { setting } from './settings.ts'
import type { AuthEnv, AwsCredentials } from './types.ts'

/** An IAM Identity Center portal. `name` is the `sso-session` section of the AWS CLI configuration. */
export interface SsoSession { startUrl: string; region: string; name?: string; scopes: string[] }

/** Times are epoch milliseconds. */
interface PortalToken { accessToken: string; expiresAt: number; client?: { id: string; secret: string; expiresAt: number }; refreshToken?: string }
interface Registration { clientId: string; clientSecret: string; clientSecretExpiresAt?: number }
interface TokenResponse { accessToken?: string; expiresIn?: number; refreshToken?: string }

const REFRESH_WINDOW = 5 * 60_000
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

/**
 * Access token that `aws sso login` left. The files of the AWS CLI are only read, and its refresh token is not used: it
 * works once, so that the CLI would have to sign in again.
 */
async function cliToken(env: AuthEnv, session: SsoSession): Promise<PortalToken | undefined> {
  try {
    const file = join(awsDirectory(env.context.options), 'sso', 'cache', createHash('sha1').update(session.name ?? session.startUrl).digest('hex') + '.json')
    const token = JSON.parse(await readFile(file, 'utf8')) as { startUrl?: string; region?: string; accessToken?: string; expiresAt?: string }
    const expiresAt = Date.parse(token.expiresAt ?? '')
    const valid = typeof token.accessToken === 'string' && Number.isFinite(expiresAt) && token.startUrl === session.startUrl && token.region === session.region
    return valid ? { accessToken: token.accessToken!, expiresAt } : undefined
  } catch { return undefined }
}

/** Tokens of this process by portal. Sign-ins and renewals of one portal wait for each other. */
const portals = new Map<string, { lock: Mutex; token?: PortalToken }>()
export function clearPortalTokens(): void { portals.clear() }

/** The credential store keeps the tokens under a host of their own; one portal serves many bookmarks. */
function account(session: SsoSession): Host {
  return { uuid: 'aws-identity-center', protocol: 's3', hostname: new URL(session.startUrl).hostname, port: 443, username: `${session.region} ${session.startUrl}` }
}

async function ownToken(env: AuthEnv, session: SsoSession): Promise<PortalToken | undefined> {
  try {
    const token = JSON.parse((await env.context.login.stored(account(session), env.descriptor)).password ?? '') as Partial<PortalToken>
    return typeof token.accessToken === 'string' && typeof token.expiresAt === 'number' ? token as PortalToken : undefined
  } catch { return undefined }
}

function oidc<T>(env: AuthEnv, session: SsoSession, path: string, json: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const { url } = endpointOf('sso-oidc', session.region, env.context.options)
  return awsCall(env.context, { method: 'POST', url: url + path, json, retries: 0, ...(signal && { signal }) }, r => r.json<T>())
}

async function keep(env: AuthEnv, session: SsoSession, client: PortalToken['client'], response: TokenResponse, previousRefresh?: string): Promise<PortalToken> {
  if (!response.accessToken) throw new BackendError('interoperability', 'IAM Identity Center returned no access token')
  const refreshToken = response.refreshToken ?? previousRefresh
  const token: PortalToken = { accessToken: response.accessToken, expiresAt: Date.now() + (response.expiresIn ?? 3600) * 1000, ...(client && { client }), ...(refreshToken && { refreshToken }) }
  const host = account(session)
  await env.context.login.succeeded(host, env.descriptor, { username: host.username!, password: JSON.stringify(token), save: true })
  return token
}

/** Access token of the portal: known, refreshed, or from a sign-in in the browser. The portal does not accept `rejected` ones any more. */
function portalToken(env: AuthEnv, session: SsoSession, rejected: ReadonlySet<string>, signal?: AbortSignal): Promise<string> {
  const key = `${session.region} ${session.startUrl}`
  const portal = portals.get(key) ?? { lock: new Mutex() }
  portals.set(key, portal)
  return portal.lock.run(async () => {
    throwIfAborted(signal)
    const own = portal.token ??= await ownToken(env, session)
    const usable = [own, await cliToken(env, session)].filter(t => t !== undefined && !rejected.has(t.accessToken)) as PortalToken[]
    const lasting = (ms: number) => usable.find(t => t.expiresAt - Date.now() > ms)?.accessToken
    return lasting(REFRESH_WINDOW) ?? await renewed() ?? lasting(0) ?? (portal.token = await signIn(env, session, signal)).accessToken

    async function renewed(): Promise<string | undefined> {
      if (!own?.refreshToken || !own.client || own.client.expiresAt <= Date.now()) return undefined
      const { client, refreshToken } = own
      try {
        const response = await oidc<TokenResponse>(env, session, '/token', { clientId: client.id, clientSecret: client.secret, grantType: 'refresh_token', refreshToken }, signal)
        portal.token = await keep(env, session, client, response, refreshToken)
        return portal.token.accessToken
      } catch (e) {
        if (signal?.aborted) throw e
        env.context.log.info('Cannot refresh the Identity Center token', { code: awsCodeOf(e) })
        return undefined
      }
    }
  })
}

async function signIn(env: AuthEnv, session: SsoSession, signal?: AbortSignal): Promise<PortalToken> {
  const device = !env.context.oauth.redirect || env.context.options.getBoolean('s3.sso.devicecode', false)
  const registration = await oidc<Registration>(env, session, '/client/register', {
    clientName: 'UploadDuck', clientType: 'public', scopes: session.scopes,
    ...(device ? { grantTypes: [DEVICE_GRANT, 'refresh_token'] }
      // Registered without a port: any loopback port is accepted later (RFC 8252).
      : { grantTypes: ['authorization_code', 'refresh_token'], redirectUris: ['http://127.0.0.1/oauth/callback'], issuerUrl: session.startUrl }),
  }, signal)
  const { clientId, clientSecret } = registration
  const client = { id: clientId, secret: clientSecret, expiresAt: (registration.clientSecretExpiresAt ?? 0) * 1000 }
  if (device) return keep(env, session, client, await deviceFlow(env, session, registration, signal))
  const { url } = endpointOf('sso-oidc', session.region, env.context.options)
  const { code, codeVerifier, redirectUri } = await browserCode(env, {
    url: url + '/authorize', challengeMethod: 'S256', params: { client_id: clientId, scopes: session.scopes.join(' ') }, ...(signal && { signal }),
  })
  return keep(env, session, client, await oidc<TokenResponse>(env, session, '/token', { clientId, clientSecret, grantType: 'authorization_code', code, codeVerifier, redirectUri }, signal))
}

async function deviceFlow(env: AuthEnv, session: SsoSession, { clientId, clientSecret }: Registration, signal?: AbortSignal): Promise<TokenResponse> {
  const start = await oidc<{ deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete?: string; expiresIn?: number; interval?: number }>(
    env, session, '/device_authorization', { clientId, clientSecret, startUrl: session.startUrl }, signal)
  const deadline = Date.now() + (start.expiresIn ?? 600) * 1000
  await env.context.oauth.open?.(start.verificationUriComplete ?? start.verificationUri)
  const question = env.context.login.confirm('AWS IAM Identity Center', `Open ${start.verificationUri} in a browser and confirm the code ${start.userCode}.`, { ok: 'Continue', cancel: 'Cancel' })
  // The question stays open after an abort, but must not keep others from the portal.
  const confirmed = await new Promise<boolean>((resolve, reject) => {
    const onAbort = () => reject(new BackendError('canceled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    question.then(resolve, reject).finally(() => signal?.removeEventListener('abort', onAbort))
  })
  if (!confirmed) throw new BackendError('login-canceled')
  for (let interval = (start.interval ?? 5) * 1000; Date.now() < deadline; await sleep(interval, signal)) {
    try {
      return await oidc<TokenResponse>(env, session, '/token', { clientId, clientSecret, grantType: DEVICE_GRANT, deviceCode: start.deviceCode }, signal)
    } catch (e) {
      const code = awsCodeOf(e)
      if (code === 'SlowDownException' || code === 'slow_down') interval += 5000
      else if (code === 'ExpiredTokenException' || code === 'expired_token') break
      else if (code !== 'AuthorizationPendingException' && code !== 'authorization_pending') throw e
    }
  }
  throw new BackendError('login-failure', 'The device code has expired before the sign-in was confirmed.')
}

/** Calls the access portal. Tokens can be revoked before they expire: ours, the one of the AWS CLI. */
async function portal<T>(env: AuthEnv, session: SsoSession, path: string, query: Record<string, string | undefined>, signal?: AbortSignal): Promise<T> {
  const { url } = endpointOf('sso', session.region, env.context.options)
  const call = (token: string) => awsCall(env.context, {
    url: url + path, query, headers: { 'x-amz-sso_bearer_token': token }, ...(signal && { signal }),
  }, r => r.json<T>())
  const rejected = new Set<string>()
  for (;;) {
    const token = await portalToken(env, session, rejected, signal)
    try { return await call(token) } catch (e) {
      if (awsCodeOf(e) !== 'UnauthorizedException' || rejected.size >= 2) throw e
      rejected.add(token)
    }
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
  return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken, expiresAt: localTime(c.expiration, endpointOf('sso', session.region, env.context.options).url) }
}

export function ssoScopes(value: string | undefined): string[] { return value?.split(/[\s,]+/).filter(Boolean) ?? ['sso:account:access'] }

/** Settings of a connection without AWS CLI profile. */
export function ssoSettings(env: AuthEnv) {
  return {
    startUrl: setting(env, 'sso_start_url'), region: setting(env, 'sso_region'), account: setting(env, 'sso_account_id'), role: setting(env, 'sso_role_name'),
    scopes: ssoScopes(setting(env, 'sso_registration_scopes')),
  }
}
