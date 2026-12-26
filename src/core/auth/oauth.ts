import { createHash, randomBytes } from 'node:crypto'
import type { Logger, OAuthService, SessionContext } from '../contracts/context.ts'
import type { Host, OAuthConfig, OAuthTokens, ProtocolDescriptor } from '../contracts/host.ts'
import type { CredentialStore, PlatformServices, PreferenceStore } from '../contracts/services.ts'
import { BackendError } from '../errors.ts'
import { sleep } from '../util/async.ts'
import type { Prompts } from './prompts.ts'
import { createRedirectBroker } from './redirect.ts'
import type { RedirectBroker, RedirectParameters, RedirectReceiver } from './redirect.ts'
import { createSingleFlight } from './single-flight.ts'
import type { SingleFlight } from './single-flight.ts'
import { oauthError, postForm, readTokens } from './token-endpoint.ts'
import type { OAuthClient } from './token-endpoint.ts'
import { accountKey, createTokenCache } from './tokens.ts'
import type { TokenCache } from './tokens.ts'

export { parseIdToken } from './token-endpoint.ts'
export type { IdTokenClaims } from './token-endpoint.ts'

/** `confirmed` once a login with it succeeded. */
interface EnteredClient extends OAuthClient { save: boolean; confirmed?: boolean }
type StateCredentials = Pick<CredentialStore, 'loadTokens' | 'saveTokens' | 'getSecret' | 'setSecret'>
/** Shared by the OAuth services of all windows. */
export interface OAuthState extends RedirectBroker {
  tokens: TokenCache
  credentials: StateCredentials
  flight: SingleFlight
  /** Client ids entered in this run. */
  clients: Map<string, EnteredClient>
  /** Token endpoints that want the client secret as Basic authentication. */
  basic: Set<string>
}
export function createOAuthState(o: { credentials: StateCredentials; preferences: PreferenceStore; log: Logger }): OAuthState {
  return { ...createRedirectBroker(o.log), tokens: createTokenCache(o), credentials: o.credentials, flight: createSingleFlight(), clients: new Map(), basic: new Set() }
}

export interface OAuthServiceOptions {
  /** Environment of the requests to the provider. */
  context: Omit<SessionContext, 'oauth'>
  prompts: Prompts
  platform: Pick<PlatformServices, 'openExternal'>
  /** Client ids: `<protocol>.oauth.clientid` and `<protocol>.oauth.clientsecret`. */
  preferences: PreferenceStore
  state: OAuthState
}
export type DeviceOAuthConfig = OAuthConfig & { deviceAuthorizationUrl: string }
export interface OAuthServiceHandle extends Required<OAuthService> {
  /** Like `authorize`, but the user enters a code in the browser of any device (RFC 8628). */
  authorizeDevice(host: Host, descriptor: ProtocolDescriptor, config: DeviceOAuthConfig, options?: { signal?: AbortSignal; force?: boolean }): Promise<OAuthTokens>
}

const CLIENT_SERVICE = 'oauth client'
/** Tokens are renewed this long before they expire. */
const EXPIRY_MARGIN = 60_000

export function createOAuthService(o: OAuthServiceOptions): OAuthServiceHandle {
  const { prompts, preferences, state } = o
  const { log } = o.context
  const { tokens, flight } = state

  type Account = { host: Host; descriptor: ProtocolDescriptor; config: OAuthConfig }
  type Login = (account: Account, signal: AbortSignal) => Promise<OAuthTokens>

  // ---- client registration

  /** Preference prefixes, most specific first. A connection profile stands for another provider than its protocol. */
  const prefixes = ({ id, vendor }: ProtocolDescriptor) => vendor ? [`${id}-${vendor}`, id] : [id]
  /** Where the user chooses the server, every server has its own clients, and must not see the secrets of others. */
  const serverOf = ({ descriptor, config }: Account) => descriptor.hostnameConfigurable ? URL.parse(config.tokenUrl)?.origin : undefined
  const clientKey = (a: Account) => [prefixes(a.descriptor)[0], serverOf(a)].filter(Boolean).join(' ')
  const entered = (a: Account) => state.clients.get(clientKey(a))

  /** Clients of servers that the user has chosen are saved as a secret of that server. */
  async function savedClient(account: Account): Promise<OAuthClient | undefined> {
    if (!serverOf(account)) return undefined
    try {
      const [clientId, clientSecret] = JSON.parse(await state.credentials.getSecret(CLIENT_SERVICE, clientKey(account)) ?? '[]') as string[]
      return clientId ? { clientId, ...(clientSecret !== undefined && { clientSecret }) } : undefined
    } catch (e) { log.warn('Cannot read the client ID', { error: e }); return undefined }
  }
  async function resolveClient(account: Account, signal: AbortSignal): Promise<OAuthClient> {
    const { host, descriptor, config } = account
    const known = entered(account) ?? await savedClient(account)
    const options = preferences.forHost(host, descriptor)
    const option = (prefix: string, name: string) => options.get(`${prefix}.oauth.${name}`)?.trim() || undefined
    const client = (clientId: string, clientSecret: string | undefined): OAuthClient => ({ clientId, ...(clientSecret !== undefined && { clientSecret }) })
    if (config.clientId && descriptor.vendor) return client(config.clientId, config.clientSecret ?? known?.clientSecret ?? option(prefixes(descriptor)[0]!, 'clientsecret'))
    if (known) return known
    for (const prefix of prefixes(descriptor)) {
      const clientId = option(prefix, 'clientid')
      if (clientId) return client(clientId, option(prefix, 'clientsecret'))
    }
    if (config.clientId) return client(config.clientId, config.clientSecret)

    const { name } = descriptor
    const id = await prompts.ask({
      kind: 'text', title: `${name} Client ID`, save: true,
      message: `UploadDuck does not include a client ID for ${name}. Enter the client ID of an application that is registered at ${URL.parse(config.authorizationUrl)?.hostname || host.hostname}.\n`
        + `Its redirect URI must be ${config.redirectUri.replace(/:0(?=[/?#]|$)/, '')}${/:0([/?#]|$)/.test(config.redirectUri) ? ' (with any port)' : ''}. On a private or company server, ask the administrator to register it.`,
    }, signal)
    if (!id?.value.trim()) throw new BackendError('login-canceled')
    const { value } = await askSecret(name, signal)
    const created: EnteredClient = { clientId: id.value.trim(), clientSecret: value, save: id.save === true }
    state.clients.set(clientKey(account), created)
    return created
  }
  async function askSecret(name: string, signal: AbortSignal, save?: boolean): Promise<{ value: string; save: boolean }> {
    const answer = await prompts.ask({
      kind: 'text', title: `${name} Client Secret`, secret: true, optional: true, ...(save && { save }),
      message: 'Enter the client secret of the application. Leave the field empty if it has none.',
    }, signal)
    if (!answer) throw new BackendError('login-canceled')
    return { value: answer.value.trim(), save: answer.save === true }
  }
  /** Client ids are saved once they turned out to work. */
  async function keepClient(account: Account): Promise<void> {
    const client = entered(account)
    if (!client || client.confirmed) return
    client.confirmed = true
    if (!client.save) return
    const prefix = prefixes(account.descriptor)[0]!
    try {
      if (serverOf(account)) return await state.credentials.setSecret(CLIENT_SERVICE, clientKey(account), JSON.stringify([client.clientId, client.clientSecret]))
      await preferences.set(`${prefix}.oauth.clientid`, client.clientId)
      await preferences.set(`${prefix}.oauth.clientsecret`, client.clientSecret || undefined)
    } catch (e) { log.warn('Cannot save the client ID', { error: e }) }
  }

  // ---- token endpoint

  /** Posts to the token endpoint; finds out how the provider wants the client to identify itself. */
  async function post(account: Account, client: OAuthClient, url: string, parameters: Record<string, string>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const context: SessionContext = { ...o.context, oauth: service }
    const send = (c: OAuthClient) => postForm(context, url, parameters, { client: c, basic: Boolean(c.clientSecret) && state.basic.has(url), signal })
    try { return await send(client) } catch (e) {
      if (!isRejectedClient(e)) throw e
      if (client.clientSecret && !state.basic.has(url)) {
        state.basic.add(url)
        try { return await send(client) } catch (second) { state.basic.delete(url); throw second }
      }
      if (client.clientSecret !== undefined || !(e instanceof BackendError) || e.status !== 'invalid_client') throw e
      // The profile or the preferences name a client without its secret.
      const { value, save } = await askSecret(account.descriptor.name, signal, true)
      if (!value) throw e
      state.clients.set(clientKey(account), { clientId: client.clientId, clientSecret: value, save })
      client.clientSecret = value
      return post(account, client, url, parameters, signal)
    }
  }
  async function finish(account: Account, answer: Record<string, unknown>, previous?: OAuthTokens): Promise<OAuthTokens> {
    const result = readTokens(answer, previous)
    await tokens.save(account.host, account.descriptor, result)
    await keepClient(account)
    return result
  }

  // ---- browser

  const open = async (url: string): Promise<void> => {
    if (!/^https?:$/.test(URL.parse(url)?.protocol ?? '')) throw new BackendError('invalid-argument', 'Only web pages can be opened in the browser')
    await o.platform.openExternal(url)
  }
  /** Opens the page and shows a prompt with a cancel button until `result` is there. */
  async function browse<T>(provider: string, url: string, result: Promise<T>): Promise<T> {
    const done = new AbortController()
    try {
      // Without a browser the user can still copy the address from the prompt.
      open(url).catch((e: unknown) => log.warn('Cannot open the browser', { error: e }))
      const canceled = prompts.ask({ kind: 'oauth', provider, url }, done.signal).then(() => { throw new BackendError('login-canceled') })
      return await Promise.race([result, canceled])
    } finally { done.abort() }
  }
  async function receive(provider: string, receiver: RedirectReceiver, url: string, signal?: AbortSignal): Promise<RedirectParameters> {
    const parameters = await browse(provider, url, receiver.wait(new URL(url).searchParams.get('state') ?? undefined, signal))
    if (parameters.error) throw oauthError(parameters.error, parameters.error_description)
    return parameters
  }

  // ---- logins

  /** Authorization code flow (RFC 6749, 4.1) with PKCE (RFC 7636). */
  const browserLogin: Login = async (account, signal) => {
    const { descriptor, config } = account
    const client = await resolveClient(account, signal)
    const receiver = await state.expect(config.redirectUri)
    try {
      const verifier = config.pkce === false ? undefined : randomBytes(32).toString('base64url')
      const url = URL.parse(config.authorizationUrl)
      if (!url) throw new BackendError('invalid-argument', 'The authorization URL of the connection profile is not valid')
      const query = {
        response_type: 'code', client_id: client.clientId, redirect_uri: receiver.redirectUri, state: randomBytes(24).toString('base64url'),
        ...(config.scopes.length && { scope: config.scopes.join(' ') }),
        ...(verifier && { code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }),
        ...config.authorizationParams,
      }
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
      const { code, hostname } = await receive(descriptor.name, receiver, url.href.replaceAll('+', '%20'), signal)
      if (!code) throw new BackendError('interoperability', 'The provider did not send an authorization code')
      // Only configured URLs count, so that a forged redirect cannot choose where the client secret is sent.
      const tokenUrl = config.regionalTokenUrls?.find(u => URL.parse(u)?.hostname === hostname) ?? config.tokenUrl
      return await finish(account, await post(account, client, tokenUrl, {
        grant_type: 'authorization_code', code, redirect_uri: receiver.redirectUri, ...(verifier && { code_verifier: verifier }),
      }, signal))
    } finally { receiver.close() }
  }

  const deviceLogin = (deviceAuthorizationUrl: string): Login => async (account, signal) => {
    const { descriptor, config } = account
    const client = await resolveClient(account, signal)
    const start = await post(account, client, deviceAuthorizationUrl, { ...(config.scopes.length && { scope: config.scopes.join(' ') }) }, signal)
    const { device_code: deviceCode, user_code: userCode } = start
    // `verification_url` was used by early drafts.
    const page = start.verification_uri ?? start.verification_url
    if (typeof deviceCode !== 'string' || typeof userCode !== 'string' || typeof page !== 'string') throw new BackendError('interoperability', 'The provider did not send a device code')
    const stop = new AbortController()
    const either = AbortSignal.any([signal, stop.signal])
    const poll = async (): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + (Number(start.expires_in) || 900) * 1000
      for (let interval = (Number(start.interval) || 5) * 1000; Date.now() < deadline;) {
        await sleep(interval, either)
        try {
          return await post(account, client, config.tokenUrl, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }, either)
        } catch (e) {
          if (!(e instanceof BackendError)) throw e
          if (e.status === 'slow_down') interval += 5000
          else if (e.retriable) interval *= 2
          else if (e.status !== 'authorization_pending') throw e
        }
      }
      throw oauthError('expired_token', undefined)
    }
    const polling = poll()
    polling.catch(() => undefined)
    try {
      const confirmed = prompts.ask({ kind: 'confirm', title: `Sign in to ${descriptor.name}`, message: `Open ${page} in a browser and enter the code ${userCode}.`, ok: 'Open Browser', cancel: 'Cancel' }, either)
      const answer = await Promise.race([polling, confirmed.then(({ ok }) => {
        if (!ok) throw new BackendError('login-canceled')
        return browse(`${descriptor.name} (${userCode})`, typeof start.verification_uri_complete === 'string' ? start.verification_uri_complete : page, polling)
      })])
      return await finish(account, answer)
    } finally { stop.abort() }
  }

  // ---- token cache

  /** Forgets a client id that did not lead to tokens, so that the user is asked again. */
  const interactive = async (login: Login, account: Account, signal: AbortSignal): Promise<OAuthTokens> => {
    try { return await login(account, signal) } catch (e) {
      if (entered(account)?.confirmed !== true) state.clients.delete(clientKey(account))
      throw e
    }
  }
  /** Undefined when the provider does not accept the refresh token any more. */
  async function renew(account: Account, old: OAuthTokens, signal: AbortSignal): Promise<OAuthTokens | undefined> {
    const use = async (t: OAuthTokens): Promise<OAuthTokens | undefined> => {
      if (!t.refreshToken) return undefined
      const client = await resolveClient(account, signal)
      try {
        return await finish(account, await post(account, client, account.config.tokenUrl, { grant_type: 'refresh_token', refresh_token: t.refreshToken }, signal), t)
      } catch (e) {
        if (e instanceof BackendError && e.code === 'login-failure') { log.info('Refresh token was rejected', { reason: e.status }); return undefined }
        throw e
      }
    }
    // The command line client and the desktop application share the credential store. Some providers revoke all tokens when
    // a refresh token is used twice, so what the other one has saved comes first.
    const saved = await tokens.newer(account.host, account.descriptor, old)
    if (saved && isFresh(saved) && saved.accessToken !== old.accessToken) return saved
    return (saved && await use(saved)) ?? use(old)
  }
  const obtain = (login: Login) => async (host: Host, descriptor: ProtocolDescriptor, config: OAuthConfig, options: { signal?: AbortSignal; force?: boolean } = {}): Promise<OAuthTokens> => {
    const account = { host, descriptor, config }
    return flight(accountKey(host), options.signal, async signal => {
      const known = options.force ? undefined : await tokens.load(host, descriptor)
      if (known && isFresh(known)) return known
      return (known && await renew(account, known, signal)) ?? interactive(login, account, signal)
    }, prompts)
  }

  const service: OAuthServiceHandle = {
    authorize: obtain(browserLogin),
    authorizeDevice: (host, descriptor, config, options) => obtain(deviceLogin(config.deviceAuthorizationUrl))(host, descriptor, config, options),
    async refresh(host, descriptor, config, rejected, signal) {
      const run = () => flight(accountKey(host), signal, async abort => {
        const current = await tokens.load(host, descriptor)
        // Another session has renewed them already.
        if (current && current.accessToken !== rejected.accessToken && isFresh(current)) return current
        const account = { host, descriptor, config }
        return await renew(account, current?.refreshToken ? current : rejected, abort) ?? interactive(browserLogin, account, abort)
      }, prompts)
      const result = await run()
      // A login that was already running may have found the cached token, which is the rejected one.
      return result.accessToken === rejected.accessToken ? run() : result
    },
    async redirect(redirectUri, url, signal) {
      const receiver = await state.expect(redirectUri)
      try {
        const page = url(receiver.redirectUri)
        return await receive(new URL(page).hostname, receiver, page, signal)
      } finally { receiver.close() }
    },
    open,
  }
  return service
}

function isFresh(t: OAuthTokens): boolean { return t.expiresAt === undefined || t.expiresAt - EXPIRY_MARGIN > Date.now() }
/** Servers answer a failed client authentication with this code, or with a bare 401. */
function isRejectedClient(e: unknown): boolean { return e instanceof BackendError && (e.status === 'invalid_client' || e.status === 401) }
