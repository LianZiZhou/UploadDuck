import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { Host, OAuthConfig } from '../../../src/core/contracts/index.ts'
import { createOAuthService, createOAuthState, parseIdToken } from '../../../src/core/auth/oauth.ts'
import type { PromptQuestion } from '../../../src/core/auth/prompts.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { memoryDescriptor } from '../../support/memory.ts'
import { startProvider } from './provider.ts'
import type { Provider, ProviderOptions } from './provider.ts'
import { testCredentials, testLogger, testPreferences, testPrompts } from './support.ts'
import type { TestCredentials } from './support.ts'

const descriptor = { ...memoryDescriptor, id: 'cloud', name: 'Cloud', hostnameConfigurable: false }
const host = testHost(descriptor)
let provider: Provider
afterEach(() => provider.close())

/** Follows redirects like a browser; custom schemes end in `external`. */
async function browse(url: string, external: (url: string) => void): Promise<{ status: number; body: string } | undefined> {
  for (;;) {
    if (!url.startsWith('http:')) { external(url); return undefined }
    const r = await new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
      http.get(url, { agent: false }, response => {
        let body = ''
        response.setEncoding('utf8').on('data', d => { body += d }).on('end', () => resolve({ status: response.statusCode!, body, ...(response.headers.location && { location: response.headers.location }) }))
      }).on('error', reject)
    })
    if (!r.location) return r
    url = r.location
  }
}

async function setup(o: { provider?: ProviderOptions; preferences?: Record<string, string>; credentials?: TestCredentials; browser?: boolean } = {}) {
  provider = await startProvider(o.provider)
  const preferences = testPreferences(o.preferences ?? { 'cloud.oauth.clientid': 'my-client' })
  const credentials = o.credentials ?? testCredentials()
  const log = testLogger()
  const prompts = testPrompts()
  const context = { ...createTestContext(), log }
  const opened: string[] = []
  const pages: Promise<{ status: number; body: string } | undefined>[] = []
  const make = () => {
    const state = createOAuthState({ credentials, preferences, log })
    const platform = { openExternal: async (url: string) => { opened.push(url); if (o.browser !== false) { const page = browse(url, u => { state.handleCallback(u) }); page.catch(() => undefined); pages.push(page) } } }
    return { state, service: createOAuthService({ context, prompts, platform, preferences, state }) }
  }
  return { ...make(), make, preferences, credentials, log, prompts, context, opened, pages, config: provider.config() as OAuthConfig & { deviceAuthorizationUrl: string } }
}
const portOf = (url: string) => Number(new URL(new URL(url).searchParams.get('redirect_uri')!).port)
const isListening = (port: number) => new Promise<boolean>(resolve => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true) }); s.once('error', () => resolve(false)) })

describe('authorization code flow', () => {
  it('signs in through the loopback listener with PKCE and caches the tokens', async () => {
    const { service, config, opened, pages, prompts, credentials, context, log } = await setup()
    const [a, b] = await Promise.all([service.authorize(host, descriptor, config), service.authorize(host, descriptor, config)])
    expect(a).toEqual(b)
    expect(a.accessToken).toMatch(/^access-/)
    expect(a.expiresAt).toBeGreaterThan(Date.now() + 3500_000)
    expect(parseIdToken(a.idToken!)).toMatchObject({ sub: '42', email: 'jörg@example.com' })
    expect(opened).toHaveLength(1)
    expect(prompts.asked).toMatchObject([{ kind: 'oauth', provider: 'Cloud', url: opened[0] }])
    expect(prompts.withdrawn).toBe(1)
    expect(await pages[0]).toMatchObject({ status: 200, body: expect.stringContaining('Sign-in complete') })
    expect(await isListening(portOf(opened[0]!))).toBe(false)
    expect(provider.requests[0]!.form).not.toHaveProperty('client_secret')
    expect(await credentials.loadTokens(host, descriptor)).toEqual(a)
    expect(await service.authorize(host, descriptor, config)).toEqual(a)
    expect(provider.requests).toHaveLength(1)
    const traces = log.text() + JSON.stringify(context.lines)
    for (const secret of [a.accessToken, a.refreshToken!, provider.requests[0]!.form.code!, provider.requests[0]!.form.code_verifier!]) expect(traces).not.toContain(secret)
    // A forced login asks again.
    expect((await service.authorize(host, descriptor, config, { force: true })).accessToken).not.toBe(a.accessToken)
  })
  it('ignores foreign redirects and other paths', async () => {
    const { service, config, opened, log } = await setup({ browser: false })
    const login = service.authorize(host, descriptor, config)
    await expect.poll(() => opened.length).toBe(1)
    const callback = new URL(opened[0]!).searchParams.get('redirect_uri')!
    expect(await browse(callback + '?code=evil&state=guess', () => undefined)).toMatchObject({ status: 400 })
    expect(await browse(callback + '?error=access_denied', () => undefined)).toMatchObject({ status: 400 })
    expect(await browse(new URL('/favicon.ico', callback).href, () => undefined)).toMatchObject({ status: 404 })
    expect(log.text()).not.toContain('evil')
    await browse(opened[0]!, () => undefined)
    expect((await login).accessToken).toMatch(/^access-/)
  })
  it.each(['http://localhost:0/callback', 'http://localhost/callback', 'x-uploadduck-action:oauth'])('supports the redirect URI %s', async redirectUri => {
    // The second form needs a fixed port: take a free one.
    const fixed = redirectUri === 'http://localhost/callback' ? `http://localhost:${await freePort()}/callback` : redirectUri
    const { service, config, opened, state } = await setup({ provider: { redirectUri: fixed } })
    expect((await service.authorize(host, descriptor, { ...config, redirectUri: fixed })).accessToken).toMatch(/^access-/)
    const sent = new URL(opened[0]!).searchParams.get('redirect_uri')!
    if (redirectUri === 'http://localhost:0/callback') expect(sent).toMatch(/^http:\/\/localhost:\d{2,}\/callback$/)
    else expect(sent).toBe(fixed)
    expect(provider.requests[0]!.form.redirect_uri).toBe(sent)
    expect(state.handleCallback('x-uploadduck-action:oauth?code=x&state=y')).toBe(false)
    expect(state.handleCallback('nonsense')).toBe(false)
  })
  it('reports provider errors and shows them safely in the browser', async () => {
    const { service, config, pages } = await setup({ provider: { deny: { error: 'access_denied', error_description: 'No <b>way</b>' } } })
    await expect(service.authorize(host, descriptor, config)).rejects.toMatchObject({ code: 'login-failure', status: 'access_denied', message: 'Access was denied: No <b>way</b>' })
    const page = await pages[0]
    expect(page!.body).toContain('Sign-in failed')
    expect(page!.body).not.toContain('<b>')
  })
  it('can be canceled by the caller or in the prompt, and frees the port', async () => {
    const { service, config, opened, prompts } = await setup({ browser: false })
    const controller = new AbortController()
    const patient = service.authorize(host, descriptor, config)
    const hasty = service.authorize(host, descriptor, config, { signal: controller.signal })
    await expect.poll(() => opened.length).toBe(1)
    controller.abort()
    await expect(hasty).rejects.toMatchObject({ code: 'canceled' })
    expect(await isListening(portOf(opened[0]!))).toBe(true)
    await browse(opened[0]!, () => undefined)
    await expect(patient).resolves.toBeDefined()

    const only = new AbortController()
    const alone = service.authorize(host, descriptor, config, { signal: only.signal, force: true })
    await expect.poll(() => opened.length).toBe(2)
    only.abort()
    await expect(alone).rejects.toMatchObject({ code: 'canceled' })
    await expect.poll(() => isListening(portOf(opened[1]!))).toBe(false)

    prompts.on.oauth = () => ({ cancel: true })
    await expect(service.authorize(host, descriptor, config, { force: true })).rejects.toMatchObject({ code: 'login-canceled' })
    await expect.poll(() => isListening(portOf(opened[2]!))).toBe(false)
  })
  it('exchanges the code in the region of the account, if that is a configured one', async () => {
    const { service, config } = await setup({ provider: { region: 'localhost' } })
    const unreachable = 'http://127.0.0.1:1/token'
    const regional = provider.url.replace('127.0.0.1', 'localhost') + '/token'
    expect((await service.authorize(host, descriptor, { ...config, tokenUrl: unreachable, regionalTokenUrls: ['http://eu.test/token', regional] })).accessToken).toMatch(/^access-/)
    await expect(service.authorize(host, descriptor, { ...config, tokenUrl: unreachable, regionalTokenUrls: ['http://eu.test/token'] }, { force: true })).rejects.toMatchObject({ code: 'connection-refused' })
  })
  it('starts over in another window when the one with the login is closed', async () => {
    const { service, config, opened, context, preferences, state, prompts } = await setup({ browser: false })
    let close = (_: Error) => {}
    prompts.ask = () => new Promise((_, reject) => { close = reject })
    const other = createOAuthService({ context, prompts: testPrompts(), platform: { openExternal: async url => { void browse(url, () => undefined) } }, preferences, state })
    const results = Promise.allSettled([service.authorize(host, descriptor, config), other.authorize(host, descriptor, config)])
    await expect.poll(() => opened.length).toBe(1)
    close(new BackendError('canceled'))
    const [first, second] = await results
    expect(first).toMatchObject({ status: 'rejected', reason: { code: 'canceled' } })
    expect(second).toMatchObject({ status: 'fulfilled' })
  })
  it('does not wait for years when the provider says so', async () => {
    const { service, config } = await setup()
    provider.fail = { status: 503, body: '', headers: { 'retry-after': '99999999' } }
    await expect(service.authorize(host, descriptor, config)).rejects.toMatchObject({ code: 'retriable', retryAfter: 120_000 })
  })
  it('says so when the port is taken', async () => {
    const { service, config } = await setup()
    const blocker = net.createServer()
    await new Promise<void>(r => blocker.listen(0, '127.0.0.1', r))
    const { port } = blocker.address() as AddressInfo
    await expect(service.authorize(host, descriptor, { ...config, redirectUri: `http://127.0.0.1:${port}/callback` })).rejects.toMatchObject({ code: 'local-io', message: expect.stringContaining(String(port)) })
    await new Promise(r => blocker.close(r))
  })
  it.each([[500, 'oops', 'retriable'], [200, 'oops', 'interoperability'], [200, '{"error":"invalid_grant"}', 'login-failure'], [200, '{"token_type":"x"}', 'interoperability'], [404, '', 'not-found']])('maps the token answer %i %s to %s', async (status, body, code) => {
    const { service, config } = await setup()
    provider.fail = { status, body }
    await expect(service.authorize(host, descriptor, config)).rejects.toMatchObject({ code })
    expect(provider.requests).toHaveLength(1)
  })
})

describe('client registration', () => {
  it('asks for a missing client id, explains why, and saves it after the login', async () => {
    const { service, config, prompts, preferences } = await setup({ preferences: {}, provider: { clientSecret: 's&cret' } })
    const answers = [{ value: 'wrong', save: true }, { value: '' }, { value: ' my-client ', save: true }, { value: 's&cret' }]
    prompts.on.text = () => answers.shift()!
    const canceled = new AbortController()
    const first = service.authorize(host, descriptor, config, { signal: canceled.signal })
    first.catch(() => undefined)
    // The provider shows an error page for the wrong id; the user gives up.
    await expect.poll(() => prompts.asked.some(q => q.kind === 'oauth')).toBe(true)
    canceled.abort()
    await expect(first).rejects.toMatchObject({ code: 'canceled' })
    expect(preferences.all()).toEqual({})
    await expect.poll(async () => (await service.authorize(host, descriptor, config)).accessToken).toMatch(/^access-/)
    const texts = prompts.asked.filter((q): q is PromptQuestion<'text'> => q.kind === 'text')
    expect(texts).toHaveLength(4)
    expect(texts[0]).toMatchObject({ title: 'Cloud Client ID', save: true })
    expect(texts[0]!.message).toContain('registered at 127.0.0.1.\nIts redirect URI must be http://127.0.0.1/callback (with any port).')
    expect(texts[1]).toMatchObject({ secret: true, optional: true })
    expect(preferences.all()).toEqual({ 'cloud.oauth.clientid': 'my-client', 'cloud.oauth.clientsecret': 's&cret' })
  })
  it('names the server of the bookmark while the authorization URL is unknown', async () => {
    const { service, config, prompts } = await setup({ preferences: {} })
    prompts.on.text = () => null
    await expect(service.authorize({ ...host, hostname: 'cloud.test' }, descriptor, { ...config, authorizationUrl: '', redirectUri: 'http://localhost:1234/cb' })).rejects.toMatchObject({ code: 'login-canceled' })
    expect(prompts.asked[0]).toMatchObject({ message: expect.stringContaining('registered at cloud.test.\nIts redirect URI must be http://localhost:1234/cb.') })
  })
  it('prefers the id of a profile, then the user, then the built-in one', async () => {
    const { service, config } = await setup({ preferences: { 'cloud.oauth.clientid': 'my-client' } })
    await service.authorize(host, descriptor, { ...config, clientId: 'built-in' })
    expect(provider.requests.at(-1)!.form.client_id).toBe('my-client')
    const profile = { ...descriptor, vendor: 'acme' }
    const other = await setup({ preferences: { 'cloud.oauth.clientid': 'user' } })
    await other.service.authorize({ ...host, vendor: 'acme' }, profile, { ...other.config, clientId: 'my-client', clientSecret: '' })
    expect(provider.requests.at(-1)!.form).toMatchObject({ client_id: 'my-client' })
    expect(provider.requests.at(-1)!.form).not.toHaveProperty('client_secret')
  })
  it('asks for a secret that turns out to be required', async () => {
    const { service, config, prompts, preferences } = await setup({ provider: { clientSecret: 'secret' } })
    prompts.on.text = () => ({ value: 'secret', save: true })
    // The code is still valid: the provider never looked at it.
    expect((await service.authorize(host, descriptor, config)).accessToken).toMatch(/^access-/)
    expect(prompts.asked.filter(q => q.kind === 'text')).toHaveLength(1)
    expect(preferences.get('cloud.oauth.clientsecret')).toBe('secret')
  })
  it('keeps the clients of servers apart that the user can choose', async () => {
    const { service, make, config, prompts, preferences, credentials } = await setup({ preferences: {}, provider: { clientSecret: 'for-a' } })
    const open = { ...descriptor, hostnameConfigurable: true }
    const answers = [{ value: 'my-client', save: true }, { value: 'for-a' }]
    prompts.on.text = () => answers.shift() ?? null
    await service.authorize(host, open, config)
    expect(preferences.all()).toEqual({})
    expect([...credentials.secrets.values()].join()).toContain('for-a')
    const a = provider
    try {
      // Known after a restart, but only for this server.
      await make().service.authorize({ ...host, uuid: 'again' }, open, config)
      expect(prompts.asked.filter(q => q.kind === 'text')).toHaveLength(2)
      provider = await startProvider()
      const theirs = { ...config, ...provider.config() }
      await expect(service.authorize({ ...host, uuid: 'b', hostname: 'b.test' }, open, theirs)).rejects.toMatchObject({ code: 'login-canceled' })
      expect(prompts.asked.filter(q => q.kind === 'text')).toHaveLength(3)
      expect(provider.requests).toEqual([])
    } finally { a.close() }
  })
  it('switches to Basic authentication when the provider insists', async () => {
    const { service, config } = await setup({ preferences: { 'cloud.oauth.clientid': 'my-client', 'cloud.oauth.clientsecret': 'a+b:c %' }, provider: { clientSecret: 'a+b:c %', basic: true } })
    const tokens = await service.authorize(host, descriptor, config)
    expect(provider.requests).toHaveLength(2)
    await service.refresh(host, descriptor, config, tokens)
    expect(provider.requests).toHaveLength(3)
  })
  it('names a rejected secret', async () => {
    const { service, config } = await setup({ preferences: { 'cloud.oauth.clientid': 'my-client', 'cloud.oauth.clientsecret': 'bad-secret' }, provider: { clientSecret: 'good' } })
    const error = await service.authorize(host, descriptor, config).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'login-failure', status: 'invalid_client' })
    expect(String(error)).not.toContain('bad-secret')
  })
})

describe('refresh', () => {
  const signedIn = async (o: Parameters<typeof setup>[0] = {}) => {
    const s = await setup(o)
    return { ...s, tokens: await s.service.authorize(host, descriptor, s.config) }
  }
  it('refreshes once for all sessions and stores the rotated token', async () => {
    const { service, config, tokens, opened, credentials } = await signedIn()
    provider.delay = 30
    const results = await Promise.all([1, 2, 3].map(() => service.refresh(host, descriptor, config, tokens)))
    expect(new Set(results.map(r => r.accessToken)).size).toBe(1)
    expect(provider.count('refresh_token')).toBe(1)
    // A session that reports the old token later gets the current one.
    expect(await service.refresh(host, descriptor, config, tokens)).toEqual(results[0])
    expect(await credentials.loadTokens(host, descriptor)).toEqual(results[0])
    expect(results[0]!.refreshToken).not.toBe(tokens.refreshToken)
    expect((await service.refresh(host, descriptor, config, results[0]!)).accessToken).not.toBe(results[0]!.accessToken)
    expect(opened).toHaveLength(1)
  })
  it('keeps the refresh and id token when the provider does not send new ones', async () => {
    const { service, config, tokens } = await signedIn({ provider: { rotate: false } })
    expect(await service.refresh(host, descriptor, config, tokens)).toMatchObject({ refreshToken: tokens.refreshToken, idToken: tokens.idToken })
  })
  it('refreshes expired tokens from the credential store without a browser', async () => {
    const { make, config, opened } = await signedIn({ provider: { expiresIn: 30 } })
    const restarted = make()
    await restarted.service.authorize(host, descriptor, config)
    expect(provider.count('refresh_token')).toBe(1)
    expect(opened).toHaveLength(1)
  })
  it('uses tokens another process has rotated in the meantime', async () => {
    const { service, make, config, tokens, opened } = await signedIn()
    const theirs = await make().service.refresh(host, descriptor, config, tokens)
    expect(await service.refresh(host, descriptor, config, tokens)).toEqual(theirs)
    expect(opened).toHaveLength(1)
    // The used refresh token is not sent again: providers with reuse detection would revoke everything.
    expect(provider.count('refresh_token')).toBe(1)
  })
  it('opens the browser again when access was revoked, but not when the network fails', async () => {
    const { service, config, tokens, opened } = await signedIn()
    provider.fail = { status: 503, body: '' }
    await expect(service.refresh(host, descriptor, config, tokens)).rejects.toMatchObject({ code: 'retriable' })
    expect(opened).toHaveLength(1)
    provider.refreshTokens.clear()
    expect((await service.refresh(host, descriptor, config, tokens)).accessToken).not.toBe(tokens.accessToken)
    expect(opened).toHaveLength(2)
  })
  it('keeps accounts apart', async () => {
    const { service, config, tokens } = await signedIn()
    const other: Host = { ...host, uuid: '1', username: 'other' }
    expect((await service.authorize(other, descriptor, config)).accessToken).not.toBe(tokens.accessToken)
  })
})

describe('device flow', () => {
  it('shows the code and polls until the user has approved', async () => {
    const { service, config, prompts, opened, credentials } = await setup({ browser: false })
    prompts.on.confirm = () => ({ ok: true })
    const login = service.authorizeDevice(host, descriptor, config)
    await expect.poll(() => [...provider.devices.values()][0]?.polls ?? 0).toBeGreaterThan(1)
    expect(prompts.asked[0]).toMatchObject({ kind: 'confirm', message: `Open ${provider.url}/activate in a browser and enter the code WDJB-MJHT.` })
    expect(opened).toEqual([`${provider.url}/activate?user_code=WDJB-MJHT`])
    for (const d of provider.devices.values()) d.approved = true
    const tokens = await login
    expect(tokens.accessToken).toMatch(/^access-/)
    expect(await credentials.loadTokens(host, descriptor)).toEqual(tokens)
    expect(prompts.withdrawn).toBe(1)
  })
  it('ends when the user refuses or cancels', async () => {
    const { service, config, prompts } = await setup({ browser: false })
    const login = service.authorizeDevice(host, descriptor, config)
    login.catch(() => undefined)
    await expect.poll(() => provider.devices.size).toBe(1)
    for (const d of provider.devices.values()) d.approved = false
    await expect(login).rejects.toMatchObject({ code: 'login-failure', status: 'access_denied' })
    prompts.on.confirm = () => ({ ok: false })
    await expect(service.authorizeDevice(host, descriptor, config)).rejects.toMatchObject({ code: 'login-canceled' })
    const { length } = provider.requests
    await new Promise(r => setTimeout(r, 80))
    expect(provider.requests.length).toBeLessThanOrEqual(length + 1)
  })
})

describe('redirect and open', () => {
  it('returns the parameters of a custom flow', async () => {
    const { service, opened, prompts } = await setup({ browser: false })
    const result = service.redirect('http://127.0.0.1:0/oauth/callback', uri => `${provider.url}/custom?back=${encodeURIComponent(uri)}`)
    await expect.poll(() => opened.length).toBe(1)
    await browse(new URL(opened[0]!).searchParams.get('back')! + '?code=1&extra=2', () => undefined)
    expect(await result).toEqual({ code: '1', extra: '2' })
    expect(prompts.asked[0]).toMatchObject({ kind: 'oauth', provider: '127.0.0.1' })
  })
  it('delivers custom scheme URLs without state by their address and maps errors', async () => {
    const { service, state, opened } = await setup({ browser: false })
    const result = service.redirect('x-uploadduck-action:oauth', () => `${provider.url}/custom`)
    result.catch(() => undefined)
    await expect.poll(() => opened.length).toBe(1)
    expect(state.handleCallback('x-other:oauth?code=1')).toBe(false)
    expect(state.handleCallback('x-uploadduck-action:oauth?error=server_error')).toBe(true)
    await expect(result).rejects.toMatchObject({ code: 'login-failure', status: 'server_error' })
  })
  it('opens web pages only', async () => {
    const { service, opened } = await setup({ browser: false })
    await service.open('https://example.com/device')
    for (const url of ['file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)', 'calc.exe', '']) await expect(service.open(url)).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(opened).toEqual(['https://example.com/device'])
  })
})

it('rejects malformed id tokens', () => { for (const bad of ['', 'a.b', 'a.!!.c', `a.${Buffer.from('[1]').toString('base64url')}.c`]) expect(() => parseIdToken(bad)).toThrow(/invalid id token/) })

async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  await new Promise(r => server.close(r))
  return port
}
