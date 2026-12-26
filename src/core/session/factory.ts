import os from 'node:os'
import path from 'node:path'
import type { Logger, SessionContext, TranscriptListener } from '../contracts/context.ts'
import type { Credentials, Host, ProtocolDescriptor } from '../contracts/host.ts'
import type { AppPaths, CredentialStore, PlatformServices, PreferenceStore, ProfileRegistry, SessionFactory, VaultService } from '../contracts/services.ts'
import { createHostKeyCallback, createKnownHosts } from '../auth/known-hosts.ts'
import { createLoginCallback } from '../auth/login.ts'
import { createOAuthService, createOAuthState } from '../auth/oauth.ts'
import type { Prompts } from '../auth/prompts.ts'
import { createCertificateCallback, createCertificateExceptions, trustSystemAuthorities } from '../auth/trust.ts'
import { BackendError } from '../errors.ts'
import { createProxyConnector, createProxyState } from '../proxy/index.ts'

export interface SessionFactoryOptions {
  registry: Pick<ProfileRegistry, 'find' | 'module'>
  preferences: PreferenceStore
  credentials: CredentialStore
  prompts: Prompts
  platform: Pick<PlatformServices, 'openExternal' | 'resolveSystemProxy'>
  paths: Pick<AppPaths, 'support'>
  log: Logger
  vaults?: Pick<VaultService, 'wrap'>
  transcript?: TranscriptListener
  /** Proxy variables (`https_proxy`, `all_proxy`, `no_proxy` ...) take effect when given. For the command line client. */
  environment?: Record<string, string | undefined>
  /** Called after every successful login, e.g. to keep the user name or `host.custom` in the bookmark. */
  onLogin?: (host: Host, username: string | undefined) => void
}

/** One browser connection or transfer: its own prompts, log drawer and entered passwords. */
export interface SessionScope {
  prompts?: Prompts
  transcript?: TranscriptListener
  /** Tried before the stored credentials of this host, and saved after the login only when `save` is set. */
  initial?: { host: Host; credentials: Credentials }
}

/** Creates sessions that are not connected yet: call `connect`, or use a `SessionPool`, which does. */
export interface ScopedSessionFactory extends SessionFactory {
  /** The environment sessions get, for services that work without one. */
  context(host: Host, descriptor: ProtocolDescriptor): Promise<SessionContext>
}
export interface SessionServices extends ScopedSessionFactory {
  /**
   * A factory with other prompts. Passwords entered in a scope are kept in memory for all its sessions, so use one scope
   * for all pools of a connection. Token cache, accepted certificates and host keys are shared by all scopes.
   */
  scoped(scope: SessionScope): ScopedSessionFactory
  /** Delivers a custom scheme OAuth redirect. False when no login waits for it. */
  handleCallback(url: string): boolean
}

export function createSessionFactory(o: SessionFactoryOptions): SessionServices {
  const { preferences, credentials, platform, log } = o
  const oauthState = createOAuthState({ credentials, preferences, log })
  const proxyState = createProxyState()
  const knownHosts = createKnownHosts({ preferences, log })
  const exceptions = createCertificateExceptions({ file: path.join(o.paths.support, 'certificates.json'), log })
  let started = false

  const scoped = (scope: SessionScope): ScopedSessionFactory => {
    const prompts = scope.prompts ?? o.prompts
    const login = createLoginCallback({ credentials, prompts, preferences, tokens: oauthState.tokens, log, ...(scope.initial && { initial: scope.initial }) })
    const services = {
      hostKeys: createHostKeyCallback(knownHosts, prompts), trust: createCertificateCallback(exceptions, prompts),
      transcript: scope.transcript ?? o.transcript ?? (() => undefined), log, userAgent: userAgent(),
    }
    const context = async (host: Host, descriptor: ProtocolDescriptor, overrides: Partial<SessionContext> = {}): Promise<SessionContext> => {
      if (!started) { started = true; trustSystemAuthorities(log) }
      const options = overrides.options ?? preferences.forHost(host, descriptor)
      const base = {
        ...services, options,
        login: {
          ...login,
          // Protocols also file other secrets under modified copies of the host; only the real login concerns the bookmark.
          succeeded: async (h, d, c) => { await login.succeeded(h, d, c); if (h === host) o.onLogin?.(host, c.username) },
          confirm: async (title, message, choice) => choice?.suppressKey && !options.getBoolean(choice.suppressKey, true) ? true : login.confirm(title, message, choice),
        } satisfies SessionContext['login'],
        ...overrides,
      }
      const connector = overrides.connector ?? createProxyConnector({
        trust: base.trust, options, platform, credentials, log, state: proxyState,
        timeout: options.getNumber('connection.timeout.seconds', 30) * 1000, preferIPv6: options.getBoolean('connection.dns.ipv6', false),
        ...(o.environment && { environment: o.environment }),
        prompt: (prompt, signal) => prompts.ask({ kind: 'login', host, descriptor, prompt }, signal),
      })
      const oauth = overrides.oauth ?? createOAuthService({ context: { ...base, connector }, prompts, platform, preferences, state: oauthState })
      return { ...base, connector, oauth }
    }
    const create: SessionFactory = async (host, overrides) => {
      const descriptor = o.registry.find(host.protocol, host.vendor)
      if (!descriptor) throw new BackendError('unsupported', `Unknown protocol ${host.protocol}`)
      const module = await o.registry.module(host.protocol)
      const session = module.createSession(host, descriptor, await context(host, descriptor, overrides))
      return o.vaults ? o.vaults.wrap(session) : session
    }
    return Object.assign(create, { context })
  }
  return Object.assign(scoped({}), { scoped, handleCallback: oauthState.handleCallback })
}

function userAgent(): string {
  const version = typeof __VERSION__ === 'string' ? __VERSION__ : 'dev'
  return `UploadDuck/${version} (${{ win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform as string] ?? process.platform} ${os.release()})`
}
