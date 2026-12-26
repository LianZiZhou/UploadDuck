import type { Credentials, Host, ProtocolDescriptor, SessionContext } from '../../../core/contracts/index.ts'
import { confirmServers, CONSOLE, CONTAINER, forgetConsent, IDENTITY_CENTER, INSTANCE, isAmazon, profileSource } from './consent.ts'
import type { Source } from './consent.ts'
import { containerCredentials, instanceCredentials } from './metadata.ts'
import { awsDirectory, loadAwsConfig, profileSettings } from './profiles.ts'
import type { AwsConfig } from './profiles.ts'
import { askFor } from './prompts.ts'
import { clearSharedProviders as clearProviders, sharedProvider, staticProvider } from './provider.ts'
import type { Load } from './provider.ts'
import { mfaOf, roleOf, setting } from './settings.ts'
import { consoleCredentials, identityCenterCredentials, mfaSessionCredentials, profileCredentials, roleCredentials, staticKeys, webIdentityCredentials } from './sources.ts'
import { clearPortalTokens } from './sso.ts'
import type { AuthEnv, AuthMode, AwsCredentials, AwsCredentialsProvider, AwsLogin } from './types.ts'

/** Forgets everything this process has obtained. */
export function clearSharedProviders(): void { clearProviders(); clearPortalTokens(); forgetConsent() }

/** How a connection obtains credentials: named by our own descriptors, derived from the keys of other connection profiles. */
export function authMode(d: ProtocolDescriptor): AuthMode {
  if (d.authorization?.startsWith('aws-')) return d.authorization as AuthMode
  if (d.oauth) return 'aws-web-identity'
  if (/^https?:/.test(d.context ?? '')) return d.context!.includes('/iam/security-credentials') ? 'aws-instance' : 'aws-container'
  if (d.properties?.sso_start_url) return 'aws-sso'
  if (d.roleConfigurable && d.vendor) return 'aws-role'
  if (d.properties?.['s3.mfa.configurable'] === 'true') return 'aws-mfa'
  if (d.usernameConfigurable && !d.passwordConfigurable) return 'aws-profile'
  return 'aws-keys'
}

type Share = (load: Load, secret?: unknown) => AwsCredentialsProvider

/** Login of an S3 connection. Reads the AWS CLI configuration; everything else waits for `get` of the provider. */
export function awsLogin(host: Host, descriptor: ProtocolDescriptor, context: SessionContext): AwsLogin {
  const env: AuthEnv = { host, descriptor, context }
  const mode = authMode(descriptor)
  const share: Share = (load, secret) => sharedProvider(() => [
    mode, host.uuid, host.hostname, host.port, host.region, descriptor.vendor, secret, roleOf(env), mfaOf(env),
    ...['sso_start_url', 'sso_region', 'sso_account_id', 'sso_role_name'].map(key => setting(env, key)),
  ], load)
  const automatic = (load: Load): AwsLogin => ({
    interactive: false, prompt: { title: descriptor.description, fields: {} }, complete: () => true, provider: () => share(load),
  })
  const own = (source: Source, load: Load): AwsLogin => automatic(async (signal, state) => { await confirmServers(env, source, false, signal); return load(signal, state) })
  const metadataUrl = /^https?:/.test(descriptor.context ?? '') ? descriptor.context : undefined
  switch (mode) {
    // Issued for this server by the token service that the connection profile names.
    case 'aws-web-identity': return automatic(signal => webIdentityCredentials(env, signal))
    case 'aws-sso': return own(IDENTITY_CENTER, signal => identityCenterCredentials(env, signal))
    case 'aws-console': return own(CONSOLE, async (signal, state) => ({ credentials: await consoleCredentials(env, signal, state) }))
    case 'aws-instance': return own(INSTANCE, signal => instanceCredentials(env, metadataUrl, signal))
    case 'aws-container': return own(CONTAINER, signal => containerCredentials(env, metadataUrl, signal))
    case 'aws-profile': return profileLogin(env, share)
    default: return keyLogin(env, mode, share)
  }
}

function readConfig(env: AuthEnv): AwsConfig {
  try { return loadAwsConfig(awsDirectory(env.context.options)) } catch (e) {
    env.context.log.warn('Cannot read the AWS configuration files', { error: (e as Error).message })
    return { profiles: new Map(), sessions: new Map() }
  }
}

/** Credentials of a profile of the AWS CLI. */
function profileProvider(env: AuthEnv, name: string, share: Share): AwsCredentialsProvider {
  const settings = profileSettings(readConfig(env), name)
  return share(async (signal, state) => {
    // Nothing can be sent for a profile that does not exist.
    if (settings[0]?.[1]) await confirmServers(env, profileSource(name), settings.some(([, profile]) => profile?.role_arn), signal)
    return profileCredentials(env, name, signal, state)
  }, settings)
}

function profileLogin(env: AuthEnv, share: Share): AwsLogin {
  const names = [...readConfig(env).profiles.keys()]
  return {
    interactive: true,
    prompt: {
      title: env.descriptor.description,
      fields: { username: {
        label: env.descriptor.usernamePlaceholder ?? 'Profile Name', ...(names.includes('default') && { value: 'default' }),
        ...(names.length > 0 && { choices: names.map(id => ({ id, label: id })) }),
      } },
    },
    complete: c => !!c.username,
    provider: c => profileProvider(env, c.username || 'default', share),
  }
}

function keyLogin(env: AuthEnv, mode: AuthMode, share: Share): AwsLogin {
  const { descriptor } = env
  // Other servers get keys of the AWS CLI only through the protocol variant made for that.
  const { profiles } = isAmazon(env) ? readConfig(env) : { profiles: new Map<string, Record<string, string>>() }
  /** The secret of an access key id may be known to the AWS CLI. */
  const known = (id: string): { name: string; keys: AwsCredentials } | undefined => {
    for (const [name, profile] of profiles) { const keys = staticKeys(profile); if (keys?.accessKeyId === id) return { name, keys } }
    return undefined
  }
  const plain = mode === 'aws-keys'
  const suggestion = profiles.get('default')?.aws_access_key_id
  return {
    interactive: true,
    prompt: {
      title: descriptor.description,
      fields: {
        username: { label: descriptor.usernamePlaceholder ?? 'Access Key ID', ...(suggestion && { value: suggestion }) },
        password: { label: descriptor.passwordPlaceholder ?? 'Secret Access Key', secret: true },
        ...(plain && descriptor.anonymousConfigurable && { anonymous: true }), save: true,
      },
    },
    complete: c => c.anonymous === true || (!!c.username && (!!c.password || (plain && profiles.has(c.username)) || known(c.username) !== undefined)),
    provider: c => {
      if (c.anonymous || !c.username) return undefined
      const name = c.username
      if (plain && !c.password && profiles.has(name)) return profileProvider(env, name, share)
      const found = c.password ? undefined : known(name)
      const keys = found?.keys ?? keysOf(c)
      const secret = [keys.accessKeyId, keys.secretAccessKey, keys.sessionToken]
      const exchange = (load: Load) => share(async (signal, state) => { if (found) await confirmServers(env, profileSource(found.name), true, signal); return load(signal, state) }, secret)
      if (mode === 'aws-mfa') return exchange(signal => mfaSessionCredentials(env, keys, signal))
      if (mode === 'aws-role' || roleOf(env)) return exchange(signal => roleCredentials(env, keys, signal))
      if (needsToken(keys)) return share(async () => ({ credentials: await withSessionToken(env, keys, c) }), secret)
      return staticProvider(keys)
    },
  }
}

function keysOf(c: Credentials): AwsCredentials {
  return { accessKeyId: c.username!.trim(), secretAccessKey: (c.password ?? '').trim(), ...(c.sessionToken && { sessionToken: c.sessionToken }) }
}

/** Access key ids of temporary credentials begin with ASIA and are useless without their session token. */
function needsToken(keys: AwsCredentials): boolean { return /^ASIA[A-Z0-9]{12,}$/.test(keys.accessKeyId) && !keys.sessionToken }

async function withSessionToken(env: AuthEnv, keys: AwsCredentials, credentials: Credentials): Promise<AwsCredentials> {
  const sessionToken = await askFor(env, 'Provide additional login credentials', 'The access key belongs to temporary credentials.', 'Session Token', { secret: true })
  if (!sessionToken) return keys
  // Saved together with the access key after the login.
  credentials.sessionToken = sessionToken
  return { ...keys, sessionToken }
}
