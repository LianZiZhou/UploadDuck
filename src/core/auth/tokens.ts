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
  /** Reads the credential store again: another process may have refreshed the tokens. */
  reload(host: Host, descriptor: ProtocolDescriptor): Promise<OAuthTokens | undefined>
  save(host: Host, descriptor: ProtocolDescriptor, tokens: OAuthTokens): Promise<void>
}

export function createTokenCache(o: { credentials: Pick<CredentialStore, 'loadTokens' | 'saveTokens'>; preferences: OptionReader; log: Logger }): TokenCache {
  const memory = new Map<string, OAuthTokens>()
  const keychain = () => o.preferences.getBoolean('connection.login.keychain', true)
  const reload = async (host: Host, descriptor: ProtocolDescriptor): Promise<OAuthTokens | undefined> => {
    if (!keychain()) return undefined
    const tokens = await o.credentials.loadTokens(host, descriptor).catch((e: unknown) => { o.log.warn('Cannot read saved tokens', { error: e }); return undefined })
    if (tokens) memory.set(accountKey(host), tokens)
    return tokens
  }
  return {
    load: async (host, descriptor) => memory.get(accountKey(host)) ?? reload(host, descriptor),
    reload,
    async save(host, descriptor, tokens) {
      memory.set(accountKey(host), tokens)
      if (keychain()) await o.credentials.saveTokens(host, descriptor, tokens).catch((e: unknown) => o.log.warn('Cannot save tokens', { error: e }))
    },
  }
}
