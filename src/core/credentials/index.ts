import { join } from 'node:path'
import type { Logger } from '../contracts/context.ts'
import type { Credentials, Host, OAuthTokens, ProtocolDescriptor } from '../contracts/host.ts'
import type { AppPaths, CredentialStore, PlatformServices, PreferenceStore } from '../contracts/services.ts'
import { toBackendError } from '../errors.ts'
import { fileBackend, keyringBackend, serialized, splitting, WINDOWS_LIMIT, withFallback } from './backends.ts'
import type { SecretBackend } from './backends.ts'

export type { SecretBackend } from './backends.ts'

export interface CredentialStoreOptions {
  paths: AppPaths
  preferences: PreferenceStore
  platform?: Pick<PlatformServices, 'encrypt' | 'decrypt'>
  /** Replaces the operating system's credential store. */
  backend?: SecretBackend
  log?: Logger
}

const PREFIX = 'UploadDuck: '
/** Account that remembers the user name for bookmarks without one. */
const LAST_USER = '(user name)'

/**
 * Secrets of bookmarks. Entries are named `UploadDuck: sftp://example.net:22` with the user name as account, so that
 * bookmarks for the same login share them. Loading and saving credentials never rejects: a login must not fail because
 * the store does. `delete` and `setSecret` do. With `connection.login.keychain` off nothing is read or written.
 * Without a credential store, secrets last for the session unless `connection.login.plaintext` is on.
 */
export function createCredentialStore(options: CredentialStoreOptions): CredentialStore {
  const { paths, preferences, platform, log } = options
  const system = splitting(options.backend ?? keyringBackend(), process.platform === 'win32' ? WINDOWS_LIMIT : Infinity)
  const file = fileBackend(join(paths.support, 'credentials.json'), {
    platform, plaintext: () => preferences.getBoolean('connection.login.plaintext', false),
    onPlaintext: () => log?.warn('Passwords are saved without encryption because connection.login.plaintext is set'),
  })
  const failed = (e: unknown) => log?.warn('The credential store of the system failed', { reason: toBackendError(e).message })
  const backend = serialized(withFallback(system, file, failed))
  const enabled = () => preferences.getBoolean('connection.login.keychain', true)

  const read = async (service: string, account: string): Promise<string | undefined> => {
    if (!enabled()) return undefined
    try { return await backend.get(PREFIX + service, account) } catch (e) { failed(e); return undefined }
  }
  const write = async (service: string, account: string, secret: string): Promise<void> => {
    if (!enabled()) return
    try { await backend.set(PREFIX + service, account, secret) } catch (e) { failed(e) }
  }

  const server = (host: Host) => `${host.protocol}://${host.hostname.toLowerCase()}:${host.port}`
  /** Names the issuer: another connection profile for the same server must not get tokens that it would send elsewhere. */
  const oauth = (host: Host, { vendor, oauth: config }: ProtocolDescriptor) => ['oauth', server(host), vendor, config?.tokenUrl].filter(Boolean).join(' ')
  const privateKey = 'private key'
  const certificate = 'client certificate'

  const loadTokens = async (host: Host, descriptor: ProtocolDescriptor): Promise<OAuthTokens | undefined> => {
    // Bookmarks without user name can belong to different accounts of one provider.
    for (const account of [host.username, host.uuid]) {
      const tokens = account ? parseTokens(await read(oauth(host, descriptor), account)) : undefined
      if (tokens) return tokens
    }
    return undefined
  }
  const saveTokens = async (host: Host, descriptor: ProtocolDescriptor, tokens: OAuthTokens): Promise<void> => {
    const { accessToken, refreshToken, idToken, expiresAt } = tokens
    await write(oauth(host, descriptor), host.username || host.uuid, JSON.stringify({ accessToken, refreshToken, idToken, expiresAt }))
    // Saved before the user name was known. It must not apply to another user name later.
    if (host.username) await backend.delete(PREFIX + oauth(host, descriptor), host.uuid).catch(failed)
  }

  return {
    async load(host, descriptor) {
      const username = host.username || (host.anonymous ? undefined : await read(server(host), LAST_USER))
      const credentials: Credentials = {
        ...(username && { username }), ...(host.anonymous && { anonymous: true }),
        ...(host.identityFile && { identityFile: host.identityFile }), ...(host.clientCertificate && { clientCertificate: host.clientCertificate }),
      }
      const [password, identityPassphrase, clientCertificatePassphrase, tokens] = await Promise.all([
        host.anonymous ? undefined : read(server(host), username || host.uuid),
        host.identityFile ? read(privateKey, host.identityFile) : undefined,
        host.clientCertificate ? read(certificate, host.clientCertificate) : undefined,
        loadTokens(host, descriptor),
      ])
      if (password !== undefined) credentials.password = password
      if (identityPassphrase !== undefined) credentials.identityPassphrase = identityPassphrase
      if (clientCertificatePassphrase !== undefined) credentials.clientCertificatePassphrase = clientCertificatePassphrase
      if (tokens) credentials.oauth = tokens
      return credentials
    },
    async save(host, descriptor, credentials) {
      if (credentials.save === false) return
      const { username = host.username, password, identityFile = host.identityFile, identityPassphrase, clientCertificate = host.clientCertificate, clientCertificatePassphrase } = credentials
      if (password !== undefined && !credentials.anonymous) {
        await write(server(host), username || host.uuid, password)
        if (username && !host.username) await write(server(host), LAST_USER, username)
      }
      if (identityFile && identityPassphrase !== undefined) await write(privateKey, identityFile, identityPassphrase)
      if (clientCertificate && clientCertificatePassphrase !== undefined) await write(certificate, clientCertificate, clientCertificatePassphrase)
      if (credentials.oauth) await saveTokens(host, descriptor, credentials.oauth)
    },
    async delete(host, descriptor) {
      const username = host.username || await read(server(host), LAST_USER)
      const entries: [string, string][] = [[server(host), host.uuid], [oauth(host, descriptor), host.uuid]]
      if (username) entries.push([server(host), username], [oauth(host, descriptor), username])
      if (!host.username) entries.push([server(host), LAST_USER])
      if (host.identityFile) entries.push([privateKey, host.identityFile])
      if (host.clientCertificate) entries.push([certificate, host.clientCertificate])
      for (const [service, account] of entries) await backend.delete(PREFIX + service, account).catch(unavailable)
    },
    loadTokens, saveTokens,
    getSecret: read,
    async setSecret(service, account, secret) {
      try {
        if (secret === undefined) await backend.delete(PREFIX + service, account)
        else if (enabled()) await backend.set(PREFIX + service, account, secret)
      } catch (e) { unavailable(e) }
    },
  }
}

function unavailable(e: unknown): never {
  throw toBackendError(e, { fallback: 'local-access-denied', title: 'The password cannot be stored' })
}

function parseTokens(text: string | undefined): OAuthTokens | undefined {
  if (text === undefined) return undefined
  try {
    const value = JSON.parse(text) as OAuthTokens
    return typeof value?.accessToken === 'string' ? value : undefined
  } catch { return undefined }
}
