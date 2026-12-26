import { readFile } from 'node:fs/promises'
import { BackendError, isCanceled, toBackendError } from '../../../core/errors.ts'
import { awsCodeOf } from './client.ts'
import { ConsoleSignIn, cachedLogin } from './console.ts'
import { endpointOf } from './endpoints.ts'
import { containerCredentials, instanceCredentials } from './metadata.ts'
import { processCredentials } from './process.ts'
import { awsDirectory, loadAwsConfig } from './profiles.ts'
import type { AwsConfig } from './profiles.ts'
import { askFor, withMfa } from './prompts.ts'
import type { Loaded, LoadState } from './provider.ts'
import { mfaOf, remember, roleOf, setting } from './settings.ts'
import { ssoAccounts, ssoCredentials, ssoRoles, ssoScopes, ssoSettings } from './sso.ts'
import type { SsoSession } from './sso.ts'
import { assumeRole, assumeRoleWithWebIdentity, getSessionToken, sessionName, suggestMfaDevice } from './sts.ts'
import type { RoleRequest } from './sts.ts'
import type { AuthEnv, AwsCredentials } from './types.ts'

const regionOf = (env: AuthEnv): string | undefined => env.host.region || env.descriptor.region || undefined
/** Region of the token service, whose address is checked before the user signs in or enters a code. */
function tokenRegion(env: AuthEnv): string | undefined {
  const region = regionOf(env)
  endpointOf('sts', region, env.context.options)
  return region
}
const CODE_REASON = 'Enter the current code of your MFA device.'

function roleRequest(env: AuthEnv, roleArn: string | undefined, name?: string): RoleRequest {
  const durationSeconds = setting(env, 's3.assumerole.durationseconds')
  const policy = setting(env, 's3.assumerole.policy')
  const externalId = setting(env, 's3.assumerole.externalid', 'external_id')
  return {
    sessionName: sessionName(setting(env, 's3.assumerole.rolesessionname') ?? name ?? `uploadduck-${Math.floor(Date.now() / 1000)}`),
    ...(roleArn && { roleArn }), ...(durationSeconds && { durationSeconds }), ...(policy && { policy }), ...(externalId && { externalId }),
  }
}

async function askForRole(env: AuthEnv): Promise<string> {
  const arn = await askFor(env, 'Provide additional login credentials', 'Enter the IAM role to use for this connection.', 'Role Amazon Resource Name (ARN)')
  if (arn) remember(env, { role_arn: arn })
  return arn
}

/** STS AssumeRole with an access key. MFA is used when configured, and offered when the role denies access without it. */
export async function roleCredentials(env: AuthEnv, credentials: AwsCredentials, signal: AbortSignal): Promise<Loaded> {
  const region = tokenRegion(env)
  const options = { signal, ...(region && { region }) }
  const role = roleRequest(env, roleOf(env) ?? await askForRole(env))
  const serial = mfaOf(env)
  if (serial) return { credentials: await withMfa(env, { serial }, CODE_REASON, mfa => assumeRole(env, credentials, role, mfa, options)) }
  try { return { credentials: await assumeRole(env, credentials, role, undefined, options) } } catch (denied) {
    if (awsCodeOf(denied) !== 'AccessDenied') throw denied
    const suggestion = await suggestMfaDevice(env, credentials, options).catch(() => undefined)
    if (signal.aborted) throw new BackendError('canceled')
    try {
      return { credentials: await withMfa(env, { ...(suggestion && { suggestion }) }, `The role may require multi-factor authentication: ${(denied as Error).message}`, mfa => assumeRole(env, credentials, role, mfa, options)) }
    } catch (e) { throw isCanceled(e) && !signal.aborted ? denied : e }
  }
}

/** STS GetSessionToken with MFA. */
export async function mfaSessionCredentials(env: AuthEnv, credentials: AwsCredentials, signal: AbortSignal): Promise<Loaded> {
  const region = tokenRegion(env)
  const durationSeconds = setting(env, 's3.assumerole.durationseconds')
  const options = { signal, ...(region && { region }), ...(durationSeconds && { durationSeconds }) }
  const serial = mfaOf(env)
  const suggestion = serial ? undefined : await suggestMfaDevice(env, credentials, options)
  return { credentials: await withMfa(env, { ...(serial && { serial }), ...(suggestion && { suggestion }) }, CODE_REASON, mfa => getSessionToken(env, credentials, mfa, options)) }
}

/** Claims of a JWT, for display and expiry only; STS verifies the token. */
function claims(token: string): Record<string, unknown> {
  try { return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown> } catch { return {} }
}

/** OpenID Connect sign-in through `context.oauth`, exchanged with AssumeRoleWithWebIdentity. */
export async function webIdentityCredentials(env: AuthEnv, signal: AbortSignal): Promise<Loaded> {
  const { host, descriptor, context } = env
  const config = descriptor.oauth
  if (!config) throw new BackendError('invalid-argument', 'The connection profile names no OpenID Connect provider.')
  const region = tokenRegion(env)
  const arn = roleOf(env) ?? (descriptor.roleConfigurable ? await askForRole(env) : undefined)
  let tokens = await context.oauth.authorize(host, descriptor, config, { signal })
  const tokenOf = () => tokens.idToken ?? tokens.accessToken
  const exchange = () => {
    const token = tokenOf()
    const { email, preferred_username: user, sub } = claims(token)
    const name = [email, user, sub].find((v): v is string => typeof v === 'string' && v !== '')
    return assumeRoleWithWebIdentity(env, token, roleRequest(env, arn, name), { signal, ...(region && { region }) })
  }
  // `expiresAt` describes the access token; the ID token has its own lifetime.
  const isStale = () => { const { exp } = claims(tokenOf()); return typeof exp === 'number' && exp * 1000 < Date.now() + 30_000 }
  const renew = async () => {
    const old = tokenOf()
    tokens = await context.oauth.refresh(host, descriptor, config, tokens, signal)
    // Not every provider issues another ID token without a new sign-in.
    if (tokenOf() === old || isStale()) tokens = await context.oauth.authorize(host, descriptor, config, { signal, force: true })
  }
  const stale = isStale()
  if (stale) await renew()
  try { return { credentials: await exchange() } } catch (e) {
    if (stale || !/^(ExpiredToken|InvalidIdentityToken)/.test(awsCodeOf(e) ?? '')) throw e
    await renew()
    return { credentials: await exchange() }
  }
}

export async function consoleCredentials(env: AuthEnv, signal: AbortSignal, state: LoadState, region = env.host.region, name = ''): Promise<AwsCredentials> {
  const signIn = state.signIns.get(name) ?? new ConsoleSignIn()
  state.signIns.set(name, signIn)
  return signIn.credentials(env, region || undefined, signal)
}

// ---- IAM Identity Center

function portalOf(config: AwsConfig, name: string): { session: SsoSession; account?: string; role?: string } | undefined {
  const profile = config.profiles.get(name)
  if (!profile || !(profile.sso_session || profile.sso_start_url)) return undefined
  const session = profile.sso_session ? config.sessions.get(profile.sso_session) : undefined
  if (profile.sso_session && !session) throw new BackendError('login-failure', `The sso-session ${profile.sso_session} of the AWS profile ${name} does not exist.`)
  const { sso_start_url: startUrl, sso_region: region, sso_registration_scopes: scopes } = { ...profile, ...session }
  if (!startUrl || !region) throw new BackendError('login-failure', `The AWS profile ${name} lacks sso_start_url or sso_region.`)
  return {
    session: { startUrl, region, scopes: ssoScopes(scopes), ...(profile.sso_session && { name: profile.sso_session }) },
    ...(profile.sso_account_id && { account: profile.sso_account_id }), ...(profile.sso_role_name && { role: profile.sso_role_name }),
  }
}

const SSO_TITLE = 'AWS IAM Identity Center'

/** Settings of the bookmark, of a chosen AWS CLI profile, or entered by the user. Account and role are skipped when there is only one. */
export async function identityCenterCredentials(env: AuthEnv, signal: AbortSignal): Promise<Loaded> {
  const saved = ssoSettings(env)
  let { account, role } = saved
  let session: SsoSession | undefined
  let region: string | undefined
  const cli = setting(env, 'sso_session')
  if (saved.startUrl && saved.region) session = { startUrl: saved.startUrl, region: saved.region, scopes: saved.scopes, ...(cli && { name: cli }) }
  else {
    const config = loadAwsConfig(awsDirectory(env.context.options))
    const names = [...config.profiles].filter(([, p]) => p.sso_session || p.sso_start_url).map(([name]) => name)
    const wanted = env.host.username && names.includes(env.host.username) ? env.host.username : undefined
    const name = wanted ?? (names.length ? await askFor(env, SSO_TITLE, 'Choose a profile of the AWS CLI, or cancel to enter the settings.', 'Profile Name', { choices: names.map(id => ({ id, label: id })) })
      .catch(e => { if (signal.aborted || !isCanceled(e)) throw e; return undefined }) : undefined)
    const portal = name ? portalOf(config, name) : undefined
    if (portal) {
      session = portal.session
      account ??= portal.account
      role ??= portal.role
      region = config.profiles.get(name!)?.region
    }
  }
  if (!session) {
    const startUrl = saved.startUrl ?? await askFor(env, SSO_TITLE, 'Enter the AWS access portal URL or issuer URL of your organization.', 'SSO Start URL')
    if (!startUrl.startsWith('https://')) throw new BackendError('invalid-argument', 'The SSO start URL must begin with https://.')
    const guess = /\.portal\.([a-z0-9-]+)\.app\.aws/.exec(startUrl)?.[1] ?? 'us-east-1'
    session = { startUrl, scopes: saved.scopes, region: saved.region ?? await askFor(env, SSO_TITLE, 'Enter the region IAM Identity Center is enabled in.', 'SSO Region', { value: guess }) }
  }
  if (!account) {
    const accounts = await ssoAccounts(env, session, signal)
    if (!accounts.length) throw new BackendError('access-denied', 'No AWS account is assigned to this user.')
    account = accounts.length === 1 ? accounts[0]!.accountId
      : await askFor(env, SSO_TITLE, 'Choose the AWS account.', 'AWS Account ID', { choices: accounts.map(a => ({ id: a.accountId, label: a.accountName ? `${a.accountName} (${a.accountId})` : a.accountId })) })
  }
  if (!role) {
    const roles = await ssoRoles(env, session, account, signal)
    if (!roles.length) throw new BackendError('access-denied', `No permission set is assigned to this user in account ${account}.`)
    role = roles.length === 1 ? roles[0]! : await askFor(env, SSO_TITLE, 'Choose the permission set.', 'Permission Set', { choices: roles.map(id => ({ id, label: id })) })
  }
  const credentials = await ssoCredentials(env, session, account, role, signal)
  remember(env, { sso_start_url: session.startUrl, sso_region: session.region, sso_account_id: account, sso_role_name: role, ...(session.name && { sso_session: session.name }) })
  return { credentials, ...(region && { region }) }
}

// ---- AWS CLI profiles

/** Resolves a profile of the AWS CLI including role chains. Errors are login failures, so that another profile can be chosen. */
export async function profileCredentials(env: AuthEnv, name: string, signal: AbortSignal, state: LoadState): Promise<Loaded> {
  const config = loadAwsConfig(awsDirectory(env.context.options))
  const region = config.profiles.get(name)?.region || undefined
  return { credentials: await resolve(name, []), ...(region && { region }) }

  async function resolve(name: string, seen: string[]): Promise<AwsCredentials> {
    const profile = config.profiles.get(name)
    if (!profile) throw new BackendError('login-failure', `The profile ${name} does not exist in the AWS configuration files.`)
    if (seen.includes(name)) throw new BackendError('login-failure', `The AWS profile ${name} refers to itself through source_profile.`)
    const keys = staticKeys(profile)
    // The AWS CLI prefers the keys of a source profile to its role.
    if (keys && seen.length) return keys
    if (profile.role_arn) return assume(name, profile, keys, [...seen, name])
    if (keys) return keys
    const portal = portalOf(config, name)
    if (portal) {
      if (!portal.account || !portal.role) throw new BackendError('login-failure', `The AWS profile ${name} lacks sso_account_id or sso_role_name.`)
      return ssoCredentials(env, portal.session, portal.account, portal.role, signal)
    }
    if (profile.login_session) return await cachedLogin(env, profile.login_session) ?? consoleCredentials(env, signal, state, profile.region, name)
    if (profile.credential_process) return processCredentials(profile.credential_process, signal)
    throw new BackendError('login-failure', `The AWS profile ${name} contains no credentials.`)
  }

  async function assume(name: string, profile: Record<string, string>, keys: AwsCredentials | undefined, seen: string[]): Promise<AwsCredentials> {
    const region = profile.region || regionOf(env)
    const options = { signal, ...(region && { region }) }
    const role: RoleRequest = {
      roleArn: profile.role_arn!, sessionName: sessionName(profile.role_session_name || `uploadduck-${Math.floor(Date.now() / 1000)}`),
      ...(profile.duration_seconds && { durationSeconds: profile.duration_seconds }), ...(profile.external_id && { externalId: profile.external_id }),
    }
    if (profile.web_identity_token_file) {
      const path = profile.web_identity_token_file
      const token = await readFile(path, 'utf8').catch(e => { throw toBackendError(e, { fallback: 'local-io', path }) })
      return assumeRoleWithWebIdentity(env, token.trim(), role, options)
    }
    const source = await sourceOf(name, profile, keys, seen)
    const serial = profile.mfa_serial
    return serial ? withMfa(env, { serial }, CODE_REASON, mfa => assumeRole(env, source, role, mfa, options)) : assumeRole(env, source, role, undefined, options)
  }

  async function sourceOf(name: string, profile: Record<string, string>, keys: AwsCredentials | undefined, seen: string[]): Promise<AwsCredentials> {
    if (profile.source_profile) {
      // A profile may name itself when it also holds the access key.
      return profile.source_profile === name && keys ? keys : resolve(profile.source_profile, seen)
    }
    switch (profile.credential_source) {
      case 'Ec2InstanceMetadata': return (await instanceCredentials(env, undefined, signal)).credentials
      case 'EcsContainer': return (await containerCredentials(env, undefined, signal)).credentials
      case 'Environment': {
        const { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret, AWS_SESSION_TOKEN: token } = process.env
        if (id && secret) return { accessKeyId: id, secretAccessKey: secret, ...(token && { sessionToken: token }) }
        throw new BackendError('login-failure', `The AWS profile ${name} takes its access key from the environment, which contains none.`)
      }
      default: throw new BackendError('login-failure', `The AWS profile ${name} needs source_profile or credential_source to assume its role.`)
    }
  }
}

export function staticKeys(profile: Record<string, string> | undefined): AwsCredentials | undefined {
  if (!profile?.aws_access_key_id || !profile.aws_secret_access_key) return undefined
  const token = profile.aws_session_token
  return { accessKeyId: profile.aws_access_key_id, secretAccessKey: profile.aws_secret_access_key, ...(token && { sessionToken: token }) }
}
