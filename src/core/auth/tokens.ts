import type { Host, OAuthTokens, ProtocolDescriptor } from '../contracts/host.ts'
import type { Logger, OptionReader } from '../contracts/context.ts'
import type { CredentialStore } from '../contracts/services.ts'

/** Identifies an account in memory. The user name is the one of the bookmark, which may still be unknown before the first login. */
export function accountKey(host: Host): string {
  return JSON.stringify([host.uuid, host.protocol, host.vendor, host.hostname, host.port, host.username])
}

/** OAuth tokens of all accounts: in memory for this run, and in the credential store if the user wants that. */
export interface TokenCache {
  load(host: Host, descriptor: ProtocolDescriptor): Promise<OAuthTokens | undefined>
  /** Tokens that another process has saved after `known`, whose refresh token may be used up then. */
  newer(host: Host, descriptor: ProtocolDescriptor, known: OAuthTokens): Promise<OAuthTokens | undefined>
  save(host: Host, descriptor: ProtocolDescriptor, tokens: OAuthTokens): Promise<void>
}

export function createTokenCache(o: { credentials: Pick<CredentialStore, 'loadTokens' | 'saveTokens'>; preferences: OptionReader; log: Logger }): TokenCache {
  const memory = new Map<string, OAuthTokens>()
  const keychain = () => o.preferences.getBoolean('connection.login.keychain', true)
  const read = async (host: Host, descriptor: ProtocolDescriptor): Promise<OAuthTokens | undefined> => {
    if (!keychain()) return undefined
    return o.credentials.loadTokens(host, descriptor).catch((e: unknown) => { o.log.warn('Cannot read saved tokens', { error: e }); return undefined })
  }
  const remember = (host: Host, tokens: OAuthTokens | undefined) => { if (tokens) memory.set(accountKey(host), tokens); return tokens }
  return {
    load: async (host, descriptor) => memory.get(accountKey(host)) ?? remember(host, await read(host, descriptor)),
    async newer(host, descriptor, known) {
      const saved = await read(host, descriptor)
      // Older ones are left when saving has failed.
      return saved && saved.refreshToken !== known.refreshToken && (saved.expiresAt ?? 0) >= (known.expiresAt ?? 0) ? remember(host, saved) : undefined
    },
    async save(host, descriptor, tokens) {
      memory.set(accountKey(host), tokens)
      if (keychain()) await o.credentials.saveTokens(host, descriptor, tokens).catch((e: unknown) => o.log.warn('Cannot save tokens', { error: e }))
    },
  }
}
