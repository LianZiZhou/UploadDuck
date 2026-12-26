import type { Connector, ConnectOptions, Logger, LoginPrompt, OptionReader } from '../contracts/context.ts'
import type { Credentials } from '../contracts/host.ts'
import type { CredentialStore, PlatformServices } from '../contracts/services.ts'
import { createSingleFlight } from '../auth/single-flight.ts'
import type { SingleFlight } from '../auth/single-flight.ts'
import { BackendError } from '../errors.ts'
import { createConnector } from '../net/connector.ts'
import type { ConnectorOptions, ProxySettings } from '../net/connector.ts'
import { environmentProxy, isBypassed, isLoopback, parsePac, parseProxyUrl } from './rules.ts'
import type { Target } from './rules.ts'

export { environmentProxy, isBypassed, parsePac, parseProxyUrl } from './rules.ts'

interface ProxyLogin { username: string; password: string; save?: boolean }
/** Knowledge about proxies that all sessions share. */
export interface ProxyState { logins: Map<string, ProxyLogin>; unreachable: Map<string, number>; flight: SingleFlight }
export function createProxyState(): ProxyState { return { logins: new Map(), unreachable: new Map(), flight: createSingleFlight() } }

export interface ProxyConnectorOptions extends Omit<ConnectorOptions, 'proxy'> {
  /** `connection.proxy.enable`, `connection.proxy.url` (manual proxy) and `connection.proxy.bypass`. */
  options: OptionReader
  platform: Pick<PlatformServices, 'resolveSystemProxy'>
  /** Proxy environment variables; they win over the system settings when set. */
  environment?: Record<string, string | undefined>
  credentials: Pick<CredentialStore, 'getSecret' | 'setSecret'>
  /** Asks for the proxy password; null when dismissed. */
  prompt: (prompt: LoginPrompt, signal?: AbortSignal) => Promise<Credentials | null>
  log: Logger
  state?: ProxyState
}

const SECRET_SERVICE = 'UploadDuck Proxy'
/** A proxy that could not be reached is tried last for this long. */
const RETRY_AFTER = 5 * 60_000

/** Connects through the proxy that applies to each target and asks for its password when needed. */
export function createProxyConnector(config: ProxyConnectorOptions): Connector {
  const { options, log, credentials, state = createProxyState() } = config
  const base: ConnectorOptions = {
    trust: config.trust, ...(config.timeout !== undefined && { timeout: config.timeout }), ...(config.preferIPv6 !== undefined && { preferIPv6: config.preferIPv6 }),
  }
  const keychain = () => options.getBoolean('connection.login.keychain', true)

  /** Proxies to try in this order; `direct` means none. */
  async function candidates(target: Target): Promise<(ProxySettings | 'direct')[]> {
    if (!options.getBoolean('connection.proxy.enable', true) || isLoopback(target.host)) return ['direct']
    const manual = options.getString('connection.proxy.url', '').trim()
    if (manual) {
      if (isBypassed(target, options.getList('connection.proxy.bypass', ['<local>']))) return ['direct']
      const proxy = parseProxyUrl(manual)
      if (!proxy) throw new BackendError('proxy-failure', 'The proxy address in the preferences is not valid')
      return [proxy]
    }
    const fromEnvironment = config.environment && environmentProxy(target, config.environment)
    if (fromEnvironment) return [fromEnvironment]
    const url = `${target.port === 80 ? 'http' : 'https'}://${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}/`
    const system = await config.platform.resolveSystemProxy(url).catch((e: unknown) => { log.warn('Cannot read the system proxy settings', { error: e }); return 'DIRECT' })
    const list = parsePac(system)
    const down = (p: ProxySettings | 'direct') => p !== 'direct' && (state.unreachable.get(addressOf(p)) ?? 0) > Date.now()
    return list.length ? [...list.filter(p => !down(p)), ...list.filter(down)] : ['direct']
  }

  async function connectThrough(proxy: ProxySettings, o: ConnectOptions): ReturnType<Connector['connect']> {
    const key = addressOf(proxy)
    const known = state.logins.get(key)
    let settings = proxy.password === undefined && known ? { ...proxy, ...known } : proxy
    for (;;) {
      try {
        const { kind, host, port, username, password } = settings
        const socket = await leaveOnAbort(createConnector({ ...base, proxy: async () => ({ kind, host, port, ...(username !== undefined && { username }), ...(password !== undefined && { password }) }) }).connect(o), o.signal)
        const login = state.logins.get(key)
        if (login?.save) {
          login.save = false
          await credentials.setSecret(SECRET_SERVICE, key, JSON.stringify([login.username, login.password])).catch((e: unknown) => log.warn('Cannot save the proxy password', { error: e }))
        }
        return socket
      } catch (e) {
        if (!wantsLogin(e)) throw e
        settings = { ...proxy, ...await login(settings, key, o.signal) }
      }
    }
  }

  /** Replaces the login in `rejected`. Connections that fail at the same time share one prompt. */
  function login(rejected: ProxySettings, key: string, signal?: AbortSignal): Promise<ProxyLogin> {
    const isNew = (l: ProxyLogin | undefined): l is ProxyLogin => l !== undefined && (l.username !== rejected.username || l.password !== rejected.password)
    return state.flight(key, signal, async abort => {
      const current = state.logins.get(key)
      if (isNew(current)) return current
      const stored = !current && keychain() ? await loadLogin(key) : undefined
      const answer = isNew(stored) ? stored : await ask(rejected, abort)
      state.logins.set(key, answer)
      return answer
    })
  }
  async function loadLogin(key: string): Promise<ProxyLogin | undefined> {
    try {
      const [username, password] = JSON.parse(await credentials.getSecret(SECRET_SERVICE, key) ?? '[]') as string[]
      return username !== undefined && password !== undefined ? { username, password } : undefined
    } catch (e) { log.warn('Cannot read the proxy password', { error: e }); return undefined }
  }
  async function ask(proxy: ProxySettings, signal: AbortSignal): Promise<ProxyLogin> {
    const answer = await config.prompt({
      title: 'Proxy Authentication',
      reason: proxy.username === undefined ? `The proxy server ${proxy.host}:${proxy.port} requires a user name and password.` : `The proxy server ${proxy.host}:${proxy.port} did not accept the user name or password.`,
      fields: { username: { label: 'Username', ...(proxy.username !== undefined && { value: proxy.username }) }, password: { label: 'Password', secret: true }, save: keychain() },
    }, signal)
    if (!answer) throw new BackendError('login-canceled')
    return { username: answer.username ?? '', password: answer.password ?? '', save: answer.save === true && keychain() }
  }

  return {
    async connect(o) {
      const list = await candidates(o)
      for (const [i, proxy] of list.entries()) {
        if (proxy === 'direct') return createConnector(base).connect(o)
        try {
          return await connectThrough(proxy, o)
        } catch (e) {
          if (!isUnreachable(e)) throw e
          state.unreachable.set(addressOf(proxy), Date.now() + RETRY_AFTER)
          if (i === list.length - 1) throw e
          log.warn('Proxy is not reachable, trying the next one', { proxy: addressOf(proxy) })
        }
      }
      throw new BackendError('proxy-failure')
    },
    upgrade: (socket, host, tls) => createConnector(base).upgrade(socket, host, tls),
  }
}

/** The SOCKS library cannot be interrupted; a socket that arrives late is closed. */
function leaveOnAbort(connecting: ReturnType<Connector['connect']>, signal?: AbortSignal): ReturnType<Connector['connect']> {
  if (!signal) return connecting
  return new Promise((resolve, reject) => {
    const onAbort = () => { reject(new BackendError('canceled')); connecting.then(socket => socket.destroy(), () => undefined) }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    connecting.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function addressOf(p: ProxySettings): string { return `${p.kind}://${p.host}:${p.port}` }

function proxyCause(e: unknown): { code?: unknown; message?: string } | undefined {
  return e instanceof BackendError && e.code === 'proxy-failure' ? e.cause as { code?: unknown; message?: string } : undefined
}
/** The connector and the SOCKS library report these conditions by message only. */
function wantsLogin(e: unknown): boolean { return /authentication required|authentication failed|no accepted authentication type/i.test(proxyCause(e)?.message ?? '') }
function isUnreachable(e: unknown): boolean {
  const cause = proxyCause(e)
  return cause !== undefined && (/^(connection-(refused|timeout|lost)|resolve-failed)$/.test(String(cause.code)) || /E(CONNREFUSED|TIMEDOUT|HOSTUNREACH|NETUNREACH|CONNRESET)|ENOTFOUND|Proxy connection timed out/.test(cause.message ?? ''))
}
