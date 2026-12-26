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
import { isServerName } from '../net/connector.ts'
import { accountKey } from '../auth/tokens.ts'
import { createProxyConnector, createProxyState } from '../proxy/index.ts'
import { createLoginGate } from './gate.ts'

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
  /** Told about decisions of the user that are being saved, so that the end of the program can wait for them. */
  store?: <T>(work: Promise<T>) => Promise<T>
  /** Called after every successful login, e.g. to keep the user name, the chosen files or `host.custom` in the bookmark. */
  onLogin?: (host: Host, login: Pick<Credentials, 'username' | 'identityFile' | 'clientCertificate'>) => void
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
  const { preferences, credentials, platform, log, store = work => work } = o
  const oauthState = createOAuthState({ credentials, preferences, log })
  const proxyState = createProxyState()
  const knownHosts = createKnownHosts({ preferences, log })
  const exceptions = createCertificateExceptions({ file: path.join(o.paths.support, 'certificates.json'), log })
  let started = false

  const scoped = (scope: SessionScope): ScopedSessionFactory => {
    const prompts = scope.prompts ?? o.prompts
    const { initial } = scope
    const initialDescriptor = initial && o.registry.find(initial.host.protocol, initial.host.vendor)
    const login = createLoginCallback({
      credentials, prompts, preferences, tokens: oauthState.tokens, log,
      ...(initial && { initial: initialDescriptor ? { ...initial, host: atItsServer(initial.host, initialDescriptor) } : initial }),
    })
    const gate = createLoginGate()
    const hostKeys = createHostKeyCallback(knownHosts, prompts), trust = createCertificateCallback(exceptions, prompts)
    const services = {
      hostKeys: { ...hostKeys, verify: (...args) => store(hostKeys.verify(...args)) } satisfies SessionContext['hostKeys'],
      trust: { verify: (...args) => store(trust.verify(...args)) } satisfies SessionContext['trust'],
      transcript: scope.transcript ?? o.transcript ?? (() => undefined), log, userAgent: userAgent(),
    }
    const context = async (given: Host, descriptor: ProtocolDescriptor, overrides: Partial<SessionContext> = {}): Promise<SessionContext> => {
      const host = atItsServer(given, descriptor)
      if (!started) { started = true; trustSystemAuthorities(log) }
      const options = overrides.options ?? preferences.forHost(host, descriptor)
      const base = {
        ...services, options,
        login: {
          ...login,
          // Protocols also file other secrets under modified copies of the host; only the real login concerns the bookmark.
          succeeded: async (h, d, c) => { await login.succeeded(h, d, c); if (h === host) o.onLogin?.(host, publicPart(c)) },
          confirm: async (title, message, choice) => choice?.suppressKey && !choice.cautious && !options.getBoolean(choice.suppressKey, true) ? true : login.confirm(title, message, choice),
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
    const create: SessionFactory = async (given, overrides) => {
      const descriptor = o.registry.find(given.protocol, given.vendor)
      if (!descriptor) throw new BackendError('unsupported', `Unknown protocol ${given.protocol}`)
      const host = atItsServer(given, descriptor)
      const module = await o.registry.module(host.protocol)
      const session = module.createSession(host, descriptor, await context(host, descriptor, overrides))
      const connect = session.connect.bind(session)
      session.connect = signal => gate(accountKey(host), signal, () => connect(signal))
      return o.vaults ? o.vaults.wrap(session) : session
    }
    return Object.assign(create, { context })
  }
  return Object.assign(scoped({}), { scoped, handleCallback: oauthState.handleCallback })
}

/**
 * Protocols of a single provider have a fixed server. A bookmark file with another one would send the user's tokens there.
 * Rejects names that are none before any protocol builds an address from them.
 * Returns the same object when nothing has to be corrected: sessions add what they find out to it.
 */
function atItsServer(host: Host, d: ProtocolDescriptor): Host {
  const hostname = !d.hostnameConfigurable && d.defaultHostname && host.hostname.toLowerCase() !== d.defaultHostname.toLowerCase() ? d.defaultHostname : host.hostname
  const port = d.portConfigurable ? host.port : d.defaultPort
  if (!isServerName(hostname)) throw new BackendError('invalid-argument', 'The server name is not valid')
  return hostname === host.hostname && port === host.port ? host : { ...host, hostname, port }
}

/** Without anything secret. */
function publicPart({ username, identityFile, clientCertificate }: Credentials): Pick<Credentials, 'username' | 'identityFile' | 'clientCertificate'> {
  return { ...(username !== undefined && { username }), ...(identityFile !== undefined && { identityFile }), ...(clientCertificate !== undefined && { clientCertificate }) }
}

function userAgent(): string {
  const version = typeof __VERSION__ === 'string' ? __VERSION__ : 'dev'
  return `UploadDuck/${version} (${{ win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform as string] ?? process.platform} ${os.release()})`
}
