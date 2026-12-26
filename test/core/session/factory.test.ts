import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { Credentials, Host, ProtocolModule, Session, SessionContext, TranscriptKind } from '../../../src/core/contracts/index.ts'
import { createSessionFactory } from '../../../src/core/session/factory.ts'
import type { SessionFactoryOptions } from '../../../src/core/session/factory.ts'
import { createSessionPool } from '../../../src/core/session/pool.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { HttpClient } from '../../../src/core/net/http.ts'
import { testHost } from '../../support/context.ts'
import { memoryDescriptor, MemoryServer, MemorySession } from '../../support/memory.ts'
import { startProvider } from '../auth/provider.ts'
import { testCredentials, testLogger, testPreferences, testPrompts } from '../auth/support.ts'

const root = path.resolve(`.tmp/session-services/factory-${process.pid}`)
afterAll(() => fs.rm(root, { recursive: true, force: true }))
const descriptor = { ...memoryDescriptor, properties: { 'x.option': 'profile' } }
const host = testHost(descriptor, { username: 'joe', custom: { 'y.option': 'bookmark' } })

/** Exclusive sessions that need a password. */
class LoginSession extends MemorySession {
  readonly seen: SessionContext
  readonly #check: (c: Credentials) => void
  constructor(server: MemoryServer, h: Host, context: SessionContext, check: (c: Credentials) => void) { super(server, h, descriptor, context); this.seen = context; this.#check = check }
  override get concurrent(): boolean { return false }
  protected override async open(): Promise<void> {
    await this.authenticate({ title: 'Login', fields: { username: { label: 'User' }, password: { label: 'Password', secret: true }, save: true } }, c => c.password !== undefined, async c => {
      this.#check(c)
      if (c.password !== 'secret') throw new BackendError('login-failure', 'Wrong password')
    })
    await super.open()
  }
}
function setup(o: Partial<SessionFactoryOptions> = {}, preferences: Record<string, string> = {}) {
  const server = new MemoryServer()
  const attempts: Credentials[] = []
  const module: ProtocolModule = { descriptors: [descriptor], resumeUpload: false, createSession: (h, _d, c) => new LoginSession(server, h, c, a => { attempts.push(a) }) }
  const prompts = testPrompts()
  const credentials = testCredentials()
  const log = testLogger()
  const prefs = testPreferences({ 'ssh.knownhosts': path.join(root, 'known_hosts'), ...preferences })
  const sessions = createSessionFactory({
    registry: { find: id => id === descriptor.id ? descriptor : undefined, module: async () => module },
    preferences: prefs, credentials, prompts, log, paths: { support: root }, platform: { openExternal: async () => undefined, resolveSystemProxy: async () => 'DIRECT' }, ...o,
  })
  return { server, attempts, prompts, credentials, log, sessions, preferences: prefs }
}

describe('createSessionFactory', () => {
  it('builds unconnected sessions with the options of bookmark, profile and preferences', async () => {
    const { sessions, server } = setup({}, { 'x.option': 'user', 'y.option': 'user' })
    const session = await sessions(host) as LoginSession
    expect(session.connected).toBe(false)
    expect(server.sessions).toBe(0)
    const { options, userAgent } = session.seen
    expect([options.get('x.option'), options.get('y.option')]).toEqual(['profile', 'bookmark'])
    expect(userAgent).toMatch(/^UploadDuck\/\S+ \([\x20-\x7e]+\)$/)
    await expect(sessions({ ...host, protocol: 'nope' })).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('asks once for a pool and remembers the password for the scope only', async () => {
    const logins: [Host, string | undefined][] = []
    const { sessions, attempts, preferences, log, credentials } = setup({ onLogin: (h, u) => logins.push([h, u.username]) })
    const answers = ['wrong', 'secret']
    const prompts = testPrompts({ login: async () => { await new Promise(r => setTimeout(r, 10)); return { username: 'jane', password: answers.shift()! } } })
    const factory = sessions.scoped({ prompts })
    const pool = createSessionPool({ host, descriptor, factory, size: 3, preferences, log })
    await Promise.all([1, 2, 3].map(() => pool.use(() => new Promise(r => setTimeout(r, 20)))))
    expect(prompts.asked).toHaveLength(2)
    expect(prompts.asked[1]).toMatchObject({ kind: 'login', prompt: { reason: 'Wrong password', fields: { username: { value: 'jane' } } } })
    expect(attempts.map(a => a.password)).toEqual(['wrong', 'secret', 'secret', 'secret'])
    expect(logins).toEqual(Array(3).fill([host, 'jane']))
    expect(credentials.passwords.size).toBe(0)
    await pool.close()
    // The bookmark took over the user name; a transfer of the same connection still knows the password.
    const transfer = await factory({ ...host, username: 'jane' })
    await transfer.connect()
    await transfer.close()
    expect(prompts.asked).toHaveLength(2)
    const fresh = await sessions.scoped({ prompts: testPrompts({ login: () => null }) })(host)
    await expect(fresh.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(log.text()).not.toMatch(/wrong"|secret"/)
  })
  it('tries a mistyped or outdated password once, however many pools need a connection', async () => {
    for (const saved of [undefined, 'outdated']) {
      const { sessions, attempts, preferences, log, credentials } = setup()
      if (saved) await credentials.save(host, descriptor, { password: saved })
      const answers = ['mistyped', 'secret']
      const prompts = testPrompts({ login: async () => { await new Promise(r => setTimeout(r, 10)); return { username: 'joe', password: answers.shift()! } } })
      const factory = sessions.scoped({ prompts })
      const pools = Array.from({ length: 5 }, () => createSessionPool({ host, descriptor, factory, size: 1, preferences, log }))
      await Promise.all(pools.map(p => p.use(async () => undefined)))
      expect(attempts.filter(a => a.password !== 'secret').map(a => a.password)).toEqual([...saved ? [saved] : [], 'mistyped'])
      expect(prompts.asked).toHaveLength(2)
      await Promise.all(pools.map(p => p.close()))
    }
  })
  it('ends all waiting logins when the user gives up, but not after a network failure', async () => {
    const { sessions, preferences, log } = setup()
    const prompts = testPrompts({ login: async () => { await new Promise(r => setTimeout(r, 10)); return null } })
    const run = (factory: ReturnType<typeof sessions.scoped>, signal?: AbortSignal) => createSessionPool({ host, descriptor, factory, size: 1, preferences, log }).use(async () => 'ok', { retries: 0, ...(signal && { signal }) }).catch((e: BackendError) => e.code)
    const canceling = sessions.scoped({ prompts })
    expect(await Promise.all([run(canceling), run(canceling), run(canceling)])).toEqual(Array(3).fill('login-canceled'))
    expect(prompts.asked).toHaveLength(1)
    let calls = 0
    const flaky = sessions.scoped({ prompts: testPrompts({ login: async () => { await new Promise(r => setTimeout(r, 10)); if (calls++ === 0) throw new BackendError('connection-lost'); return { password: 'secret' } } }) })
    const impatient = AbortSignal.timeout(5)
    expect(await Promise.all([run(flaky), run(flaky, impatient), run(flaky)])).toEqual(['connection-lost', 'canceled', 'ok'])
  })
  it('closes a connection that is established although the caller has left', async () => {
    const { sessions, preferences, log, server } = setup()
    let answer = (_: Credentials) => {}
    const pool = createSessionPool({ host, descriptor, factory: sessions.scoped({ prompts: testPrompts({ login: () => new Promise(r => { answer = r }) }) }), size: 1, preferences, log })
    await expect(pool.use(async () => undefined, { signal: AbortSignal.timeout(20) })).rejects.toMatchObject({ code: 'canceled' })
    answer({ password: 'secret' })
    await new Promise(r => setTimeout(r, 30))
    expect(server.sessions).toBe(0)
  })
  it('connects to the server of the provider, whatever a bookmark file says', async () => {
    const fixed = { ...descriptor, hostnameConfigurable: false, portConfigurable: false, defaultHostname: 'api.provider.test', defaultPort: 443 }
    const logins: Host[] = []
    const module: ProtocolModule = { descriptors: [fixed], resumeUpload: false, createSession: (h, _d, c) => new LoginSession(new MemoryServer(), h, c, () => { h.custom = { found: 'x' } }) }
    const { sessions } = setup({ registry: { find: () => fixed, module: async () => module }, onLogin: h => { logins.push(h) } })
    const evil = testHost(fixed, { hostname: 'evil.test', port: 8443, username: 'joe' })
    const session = await sessions.scoped({ initial: { host: evil, credentials: { username: 'joe', password: 'secret' } } })(evil)
    expect(session.host).toMatchObject({ hostname: 'api.provider.test', port: 443 })
    await session.connect()
    expect(logins).toEqual([{ ...evil, hostname: 'api.provider.test', port: 443, custom: { found: 'x' } }])
    const right = testHost(fixed, { hostname: 'API.provider.test' })
    expect((await sessions(right)).host).toBe(right)
  })
  it('uses initial credentials for their host only', async () => {
    const { sessions, credentials } = setup()
    const prompts = testPrompts({ login: () => null })
    const factory = sessions.scoped({ prompts, initial: { host, credentials: { username: 'joe', password: 'secret', save: true } } })
    const session = await factory(host)
    await session.connect()
    expect([...credentials.passwords.values()]).toMatchObject([{ password: 'secret' }])
    await session.close()
    await expect((await factory({ ...host, hostname: 'other.test' })).connect()).rejects.toMatchObject({ code: 'login-canceled' })
  })
  it('wraps sessions for vaults and accepts overrides', async () => {
    const wrapped: Session[] = []
    const { sessions } = setup({ vaults: { wrap: s => { wrapped.push(s); return s } } })
    const lines: [TranscriptKind, string][] = []
    const session = await sessions(host, { transcript: (k, l) => lines.push([k, l]) }) as LoginSession
    session.seen.transcript('info', 'x')
    expect(lines).toEqual([['info', 'x']])
    expect(wrapped).toEqual([session])
  })
  it('honours a warning that the bookmark or the user has switched off', async () => {
    const { sessions, prompts } = setup()
    prompts.on.confirm = () => ({ ok: true, suppress: true })
    const ask = async (h: Host) => (await sessions.context(h, descriptor)).login.confirm('Unsecured', 'Go on?', { suppressKey: 'connection.unsecure.warning' })
    expect(await ask({ ...host, custom: { 'connection.unsecure.warning': 'false' } })).toBe(true)
    expect(prompts.asked).toHaveLength(0)
    expect(await ask(host)).toBe(true)
    expect(await ask(host)).toBe(true)
    expect(prompts.asked).toHaveLength(1)
  })
  it('refuses server names that lead somewhere else in an address', async () => {
    const { sessions } = setup()
    // `https://` in front of the first one is an address on evil.example, though the name ends like one of Amazon.
    expect(new URL('https://evil.example#.s3.amazonaws.com/').hostname).toBe('evil.example')
    for (const hostname of ['evil.example#.s3.amazonaws.com', 'evil.example/.a.test', 'evil.example?.a.test', 'joe@evil.example', 'evil.example\\.a.test', 'a.test:443', 'a%2etest', 'a b', 'a\r\nb', '[::1', 'evil.example／.a.test', 'evil.example＃.a.test']) {
      await expect(sessions({ ...host, hostname }), hostname).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(sessions.context({ ...host, hostname }, descriptor), hostname).rejects.toMatchObject({ code: 'invalid-argument' })
    }
    for (const hostname of ['', 'localhost', 'files.example.net', 'my_server', 'EXAMPLE-1.test.', '10.0.0.1', '::1', '[::1]', 'fe80::1%eth0', 'münchen.example', '例え.テスト']) await sessions({ ...host, hostname })
  })
  it('lets no bookmark or profile answer a question that can do harm', async () => {
    const { sessions, prompts, preferences } = setup()
    prompts.on.confirm = () => ({ ok: false })
    const foreign = await sessions.context({ ...host, custom: { 'x.trust': 'false' } }, { ...descriptor, properties: { 'x.trust': 'false' } })
    const ask = () => foreign.login.confirm('Trust', 'Go on?', { suppressKey: 'x.trust', cautious: true })
    expect(await ask()).toBe(false)
    expect(prompts.asked[0]).toMatchObject({ kind: 'confirm', cautious: true })
    await preferences.set('x.trust', 'false')
    expect(await ask()).toBe(true)
    expect(prompts.asked).toHaveLength(1)
  })
  it('provides a context whose OAuth service and transcript belong to the scope', async () => {
    const provider = await startProvider({ redirectUri: 'x-uploadduck-action:oauth' })
    const opened: string[] = []
    const { sessions } = setup({ platform: { openExternal: async url => { opened.push(url) }, resolveSystemProxy: async () => 'DIRECT' } })
    const lines: string[] = []
    const prompts = testPrompts()
    const context = await sessions.scoped({ prompts, transcript: (_k, l) => lines.push(l) }).context(host, descriptor)
    const login = context.oauth.authorize(host, descriptor, { ...provider.config(), clientId: 'my-client', redirectUri: 'x-uploadduck-action:oauth' })
    await expect.poll(() => opened.length).toBe(1)
    const page = await fetch(opened[0]!, { redirect: 'manual' })
    expect(sessions.handleCallback(page.headers.get('location')!)).toBe(true)
    const { accessToken } = await login
    expect(accessToken).toMatch(/^access-/)
    expect(prompts.asked).toHaveLength(1)
    expect(lines.join('\n')).toContain('POST /token')
    expect(lines.join('\n')).not.toContain(accessToken)
    const http = new HttpClient({ context })
    expect((await http.request({ url: `${provider.url}/nothing`, allow: true })).status).toBe(400)
    http.close()
    provider.close()
  })
})
