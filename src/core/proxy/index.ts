import type { Connector, ConnectOptions, Logger, LoginPrompt, OptionReader } from '../contracts/context.ts'
import type { Credentials } from '../contracts/host.ts'
import type { CredentialStore, PlatformServices } from '../contracts/services.ts'
import { createSingleFlight } from '../auth/single-flight.ts'
import type { SingleFlight } from '../auth/single-flight.ts'
import { BackendError, isCanceled } from '../errors.ts'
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
    // Going on without it could bypass a proxy that is there to protect the user.
    if (fromEnvironment === 'invalid') throw new BackendError('proxy-failure', 'The proxy address in the environment is not valid')
    if (fromEnvironment) return [fromEnvironment]
    const url = `${target.port === 80 ? 'http' : 'https'}://${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}/`
    const system = await config.platform.resolveSystemProxy(url).catch((e: unknown) => { log.warn('Cannot read the system proxy settings', { error: e }); return 'DIRECT' })
    const list = parsePac(system)
    const down = (p: ProxySettings | 'direct') => p !== 'direct' && (state.unreachable.get(addressOf(p)) ?? 0) > Date.now()
    return list.length ? [...list.filter(p => !down(p)), ...list.filter(down)] : ['direct']
  }

  const open = (settings: ProxySettings, o: ConnectOptions) => leaveOnAbort(createConnector({ ...base, proxy: async () => settings }).connect(o), o.signal)

  async function connectThrough(proxy: ProxySettings, o: ConnectOptions): ReturnType<Connector['connect']> {
    const key = addressOf(proxy)
    for (;;) {
      const known = state.logins.get(key)
      const used = known ? { ...proxy, username: known.username, password: known.password } : proxy
      try { return await open(used, o) } catch (e) { if (!wantsLogin(e)) throw e }
      const socket = await logIn(proxy, used, key, o)
      if (socket) return socket
    }
  }

  /**
   * Finds a login to replace the refused one and connects with it. Connections that fail at the same time wait for this one
   * and then try themselves: a wrong password must be sent only once, because domain accounts get locked.
   */
  async function logIn(proxy: ProxySettings, used: ProxySettings, key: string, o: ConnectOptions): Promise<Awaited<ReturnType<Connector['connect']>> | undefined> {
    let socket: Awaited<ReturnType<Connector['connect']>> | undefined
    let failure: unknown
    await state.flight(key, o.signal, async signal => {
      const current = state.logins.get(key)
      if (current && !isSame(current, used)) return
      const stored = keychain() ? await loadLogin(key) : undefined
      let candidate = stored && !isSame(stored, used) ? stored : undefined
      for (let refused = used; ;) {
        candidate ??= await ask(refused, o.signal && signal)
        const settings = { ...proxy, username: candidate.username, password: candidate.password }
        try { socket = await open(settings, { ...o, signal }) } catch (e) {
          if (wantsLogin(e)) { refused = settings; candidate = undefined; continue }
          if (!isAboutTarget(e)) throw e
          // The login is good, the problem is behind the proxy.
          failure = e
        }
        state.logins.set(key, candidate)
        if (candidate.save) {
          await credentials.setSecret(SECRET_SERVICE, key, JSON.stringify([candidate.username, candidate.password])).catch((e: unknown) => log.warn('Cannot save the proxy password', { error: e }))
        }
        // The caller may have left while others still waited.
        if (o.signal?.aborted) socket?.destroy()
        return
      }
    }, config.prompt)
    if (failure) throw failure
    return socket
  }
  async function loadLogin(key: string): Promise<ProxyLogin | undefined> {
    try {
      const [username, password] = JSON.parse(await credentials.getSecret(SECRET_SERVICE, key) ?? '[]') as string[]
      return username !== undefined && password !== undefined ? { username, password } : undefined
    } catch (e) { log.warn('Cannot read the proxy password', { error: e }); return undefined }
  }
  async function ask(proxy: ProxySettings, signal: AbortSignal | undefined): Promise<ProxyLogin> {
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

function isSame(login: ProxyLogin, used: ProxySettings): boolean { return login.username === used.username && login.password === used.password }
function addressOf(p: ProxySettings): string { return `${p.kind}://${p.host}:${p.port}` }

function proxyCause(e: unknown): { code?: unknown; message?: string } | undefined {
  return e instanceof BackendError && e.code === 'proxy-failure' ? e.cause as { code?: unknown; message?: string } : undefined
}
/** The connector and the SOCKS library report these conditions by message only. */
function wantsLogin(e: unknown): boolean { return /authentication required|authentication failed|no accepted authentication type/i.test(proxyCause(e)?.message ?? '') }
/** The proxy has accepted the login, but refuses the target or cannot reach it, or the tunnel stands and TLS fails. */
function isAboutTarget(e: unknown): boolean {
  const cause = proxyCause(e)
  if (!cause) return !isCanceled(e)
  return (cause instanceof BackendError && typeof cause.status === 'number') || /proxy rejected connection/i.test(cause?.message ?? '')
}
function isUnreachable(e: unknown): boolean {
  const cause = proxyCause(e)
  return cause !== undefined && (/^(connection-(refused|timeout|lost)|resolve-failed)$/.test(String(cause.code)) || /E(CONNREFUSED|TIMEDOUT|HOSTUNREACH|NETUNREACH|CONNRESET)|ENOTFOUND|Proxy connection timed out/.test(cause.message ?? ''))
}
