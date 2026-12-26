import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Credentials, Host, PreferenceStore } from '../../../src/core/contracts/index.ts'
import { fileBackend, keyringBackend, splitting } from '../../../src/core/credentials/backends.ts'
import { createCredentialStore } from '../../../src/core/credentials/index.ts'
import type { CredentialStoreOptions, SecretBackend } from '../../../src/core/credentials/index.ts'
import { createAppPaths, createPreferences } from '../../../src/core/preferences/index.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'

/** Refuses empty values, and long ones like Credential Manager. The real store is never used by tests. */
function memoryBackend(limit = process.platform === 'win32' ? 1280 : Infinity): SecretBackend & { entries: Map<string, string>; failing: boolean } {
  const entries = new Map<string, string>()
  const id = (service: string, account: string) => `${service} | ${account}`
  const backend = {
    entries, failing: false,
    async get(service: string, account: string) { check(); return entries.get(id(service, account)) },
    async set(service: string, account: string, secret: string) {
      check()
      if (!secret || secret.length > limit || /[\ud800-\udbff]$|^[\udc00-\udfff]/.test(secret)) throw new Error('Invalid password')
      entries.set(id(service, account), secret)
    },
    async delete(service: string, account: string) { check(); entries.delete(id(service, account)) },
  }
  const check = () => { if (backend.failing) throw new Error('The store is locked') }
  return backend
}

let dir: string
let preferences: PreferenceStore
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'uduck-credentials-')); preferences = createPreferences(createAppPaths({ support: dir }), { env: {} }) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const log = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
const file = () => join(dir, 'credentials.json')
const tick = () => new Promise<void>(r => setTimeout(r, 1))

const sftp = defineProtocol({ id: 'sftp', name: 'SFTP', description: 'SFTP', schemes: ['sftp'], category: 'server', secure: true, defaultPort: 22 })
const host: Host = { uuid: 'uuid-1', protocol: 'sftp', hostname: 'Example.net', port: 22, username: 'me' }
const store = (backend: SecretBackend, more: Partial<CredentialStoreOptions> = {}) => createCredentialStore({ paths: createAppPaths({ support: dir }), preferences, backend, ...more })

describe('splitting', () => {
  it('stores long, empty and ambiguous secrets', async () => {
    const memory = memoryBackend(1280)
    const backend = splitting(memory, 1280)
    const secrets = ['short', '', 'x'.repeat(1280), 'x'.repeat(1281), 'uploadduck:parts:a:1:2', 'a' + '\u{1f986}'.repeat(3000), JSON.stringify({ token: 'y'.repeat(9000) })]
    for (const secret of secrets) {
      await backend.set('s', 'a', secret)
      expect(await backend.get('s', 'a')).toBe(secret)
    }
    // Parts of replaced secrets are gone: header plus 8 parts of the last one.
    expect(memory.entries.size).toBe(1 + Math.ceil(secrets.at(-1)!.length / 1280))
    await backend.set('s', 'a', 'short')
    expect([...memory.entries.values()]).toEqual(['short'])
    await backend.set('s', 'a', 'x'.repeat(5000))
    await backend.delete('s', 'a')
    expect(memory.entries.size).toBe(0)
    expect(await backend.get('s', 'a')).toBeUndefined()
  })
  it('keeps the old secret when writing fails, and reports incomplete ones as missing', async () => {
    const memory = memoryBackend(1280)
    const backend = splitting(memory, 1280)
    await backend.set('s', 'a', 'old'.repeat(1000))
    const set = memory.set
    let calls = 0
    memory.set = async (...args) => { if (++calls === 2) throw new Error('disk full'); return set(...args) }
    await expect(backend.set('s', 'a', 'new'.repeat(1000))).rejects.toThrow('disk full')
    expect(await backend.get('s', 'a')).toBe('old'.repeat(1000))
    memory.entries.delete([...memory.entries.keys()].find(k => k.includes('#'))!)
    expect(await backend.get('s', 'a')).toBeUndefined()
  })
})

describe('keyringBackend', () => {
  it('names entries by target on Windows and by service and account elsewhere', async () => {
    const calls: unknown[][] = []
    const secrets = new Map<string, string>()
    class AsyncEntry {
      key: string
      constructor(...args: unknown[]) { calls.push(['new', ...args]); this.key = JSON.stringify(args.slice(0, 2)) }
      static withTarget(...args: unknown[]) { calls.push(['target', ...args]); return new AsyncEntry(...args) }
      async getPassword() { return secrets.get(this.key) ?? null }
      async setPassword(value: string) { secrets.set(this.key, value) }
      async deletePassword() { return secrets.delete(this.key) }
    }
    const load = () => ({ AsyncEntry }) as unknown as typeof import('@napi-rs/keyring')
    for (const platform of ['win32', 'linux'] as const) {
      calls.length = 0
      const backend = keyringBackend(platform, load)
      expect(await backend.get('UploadDuck: x', 'me')).toBeUndefined()
      await backend.set('UploadDuck: x', 'me', 'secret')
      expect(await backend.get('UploadDuck: x', 'me')).toBe('secret')
      await backend.delete('UploadDuck: x', 'me')
      expect(await backend.get('UploadDuck: x', 'me')).toBeUndefined()
      expect(calls[0]).toEqual(platform === 'win32' ? ['target', 'UploadDuck: x (me)', 'UploadDuck: x', 'me'] : ['new', 'UploadDuck: x', 'me', { linux: { store: 'secret-service' } }])
    }
  })
})

describe('createCredentialStore', () => {
  it('saves, loads and deletes everything of a login', async () => {
    const memory = memoryBackend()
    const s = store(memory)
    const secured: Host = { ...host, identityFile: '/k', clientCertificate: 'cert' }
    const credentials: Credentials = { username: 'me', password: 'pä ss', identityFile: '/k', identityPassphrase: 'key', clientCertificate: 'cert', clientCertificatePassphrase: '', oauth: { accessToken: 'a'.repeat(4000), refreshToken: 'r', idToken: 'i', expiresAt: 5 } }
    await s.save(secured, sftp, { ...credentials, save: true })
    expect(await s.load(secured, sftp)).toEqual(credentials)
    expect(await s.loadTokens(secured, sftp)).toEqual(credentials.oauth)
    expect([...memory.entries.keys()]).toContain('UploadDuck: sftp://example.net:22 | me')
    await s.delete(secured, sftp)
    expect(memory.entries.size).toBe(0)
    expect(await s.load(secured, sftp)).toEqual({ username: 'me', identityFile: '/k', clientCertificate: 'cert' })
  })
  it('shares passwords between bookmarks of one login only', async () => {
    const s = store(memoryBackend())
    await s.save(host, sftp, { password: 'x' })
    expect((await s.load({ ...host, uuid: 'uuid-2', hostname: 'example.NET' }, sftp)).password).toBe('x')
    for (const other of [{ username: 'you' }, { port: 23 }, { hostname: 'x.net' }, { protocol: 'ftp' }]) expect((await s.load({ ...host, ...other }, sftp)).password).toBeUndefined()
  })
  it('remembers the user name of bookmarks without one', async () => {
    const s = store(memoryBackend())
    const { username: _, ...nameless } = host
    await s.save(nameless, sftp, { username: 'typed', password: 'x' })
    expect(await s.load(nameless, sftp)).toEqual({ username: 'typed', password: 'x' })
    await s.delete(nameless, sftp)
    expect(await s.load(nameless, sftp)).toEqual({})
  })
  it('separates OAuth accounts', async () => {
    const s = store(memoryBackend())
    const [a, b]: Host[] = [{ uuid: 'a', protocol: 'dropbox', hostname: 'h', port: 443 }, { uuid: 'b', protocol: 'dropbox', hostname: 'h', port: 443 }]
    await s.saveTokens(a!, sftp, { accessToken: 'one' })
    expect(await s.loadTokens(b!, sftp)).toBeUndefined()
    // The user name becomes known after the first login.
    expect(await s.loadTokens({ ...a!, username: 'x' }, sftp)).toEqual({ accessToken: 'one' })
    await s.saveTokens({ ...a!, username: 'x' }, sftp, { accessToken: 'two' })
    expect(await s.loadTokens({ ...b!, username: 'x' }, sftp)).toEqual({ accessToken: 'two' })
    expect(await s.loadTokens({ ...a!, username: 'y' }, sftp)).toBeUndefined()
  })
  it('gives tokens only to the provider that has issued them', async () => {
    const s = store(memoryBackend())
    const oauth = { authorizationUrl: 'https://login.test/authorize', tokenUrl: 'https://login.test/token', scopes: [], redirectUri: 'x:y' }
    const cloud = defineProtocol({ ...sftp, id: 'cloud', oauth })
    const account: Host = { ...host, protocol: 'cloud' }
    await s.saveTokens(account, cloud, { accessToken: 'a', refreshToken: 'r' })
    expect(await s.loadTokens(account, cloud)).toMatchObject({ accessToken: 'a' })
    // A connection profile that somebody sent, for the same server and user.
    for (const changed of [{ tokenUrl: 'https://evil.test/token' }, { tokenUrl: 'http://login.test/token' }]) {
      const profile = { ...cloud, oauth: { ...oauth, ...changed } }
      expect(await s.loadTokens(account, profile)).toBeUndefined()
      expect((await s.load(account, profile)).oauth).toBeUndefined()
    }
    expect(await s.loadTokens({ ...account, vendor: 'acme' }, { ...cloud, vendor: 'acme' })).toBeUndefined()
    await s.delete(account, cloud)
    expect(await s.loadTokens(account, cloud)).toBeUndefined()
  })
  it('leaves no parts behind when a secret is saved twice at the same time', async () => {
    const memory = memoryBackend()
    const slow: SecretBackend = { get: async (...a) => { await tick(); return memory.get(...a) }, set: async (...a) => { await tick(); return memory.set(...a) }, delete: async (...a) => { await tick(); return memory.delete(...a) } }
    const s = store(slow)
    await s.saveTokens(host, sftp, { accessToken: '0'.repeat(3000) })
    const [, , seen] = await Promise.all([s.saveTokens(host, sftp, { accessToken: '1'.repeat(3000) }), s.saveTokens(host, sftp, { accessToken: '2'.repeat(3000) }), s.loadTokens(host, sftp)])
    expect(seen).toBeDefined()
    await s.delete(host, sftp)
    expect([...memory.entries.keys()]).toEqual([])
  })
  it('saves nothing for anonymous or declined logins, or with the preference off', async () => {
    const memory = memoryBackend()
    const s = store(memory)
    await s.save(host, sftp, { password: 'x', save: false })
    await s.save({ ...host, anonymous: true }, sftp, { password: 'x', anonymous: true })
    expect(memory.entries.size).toBe(0)
    await s.save(host, sftp, { password: 'x' })
    await preferences.set('connection.login.keychain', 'false')
    await s.save(host, sftp, { password: 'y' })
    await s.setSecret('vault', 'v', 'z')
    expect(await s.load(host, sftp)).toEqual({ username: 'me' })
    expect(await s.getSecret('vault', 'v')).toBeUndefined()
    expect([...memory.entries.values()]).toEqual(['x'])
  })
  it('keeps generic secrets', async () => {
    const s = store(memoryBackend())
    await s.setSecret('vault', '/path', 'passphrase')
    expect(await s.getSecret('vault', '/path')).toBe('passphrase')
    await s.setSecret('vault', '/path', undefined)
    expect(await s.getSecret('vault', '/path')).toBeUndefined()
  })
})

describe('without a credential store', () => {
  const broken = () => { const b = memoryBackend(); b.failing = true; return b }
  const platform = { encrypt: async (text: string) => Buffer.from(text).reverse().toString('base64'), decrypt: async (text: string) => Buffer.from(text, 'base64').reverse().toString() }

  it('uses a file encrypted by the platform', async () => {
    const [first, second] = [log(), log()]
    await store(broken(), { platform, log: first }).save(host, sftp, { password: 'top secret' })
    expect(readFileSync(file(), 'utf8')).not.toContain('top secret')
    expect(first.warn).toHaveBeenCalled()
    expect(JSON.stringify(first.warn.mock.calls)).not.toContain('top secret')
    const s = store(broken(), { platform, log: second })
    expect((await s.load(host, sftp)).password).toBe('top secret')
    await s.delete(host, sftp)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({})
  })
  it('moves a secret back to the credential store', async () => {
    const memory = broken()
    const s = store(memory, { platform })
    await s.save(host, sftp, { password: 'a' })
    memory.failing = false
    expect((await s.load(host, sftp)).password).toBe('a')
    await s.save(host, sftp, { password: 'b' })
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({})
    expect((await s.load(host, sftp)).password).toBe('b')
  })
  it('prefers a new password that the store did not take over the old one', async () => {
    const memory = memoryBackend()
    const s = store(memory, { platform })
    await s.save(host, sftp, { password: 'old' })
    const { set } = memory
    memory.set = async () => { throw new Error('denied') }
    await s.save(host, sftp, { password: 'new' })
    expect((await s.load(host, sftp)).password).toBe('new')
    memory.set = set
    await s.save(host, sftp, { password: 'newer' })
    expect((await s.load(host, sftp)).password).toBe('newer')
  })
  it('keeps secrets for the session and never writes them', async () => {
    const s = store(broken())
    await s.save(host, sftp, { password: 'x' })
    await s.setSecret('vault', 'v', 'y')
    expect((await s.load(host, sftp)).password).toBe('x')
    expect(await s.getSecret('vault', 'v')).toBe('y')
    expect(existsSync(file())).toBe(false)
    expect((await store(broken()).load(host, sftp)).password).toBeUndefined()
    await s.delete(host, sftp)
    expect((await s.load(host, sftp)).password).toBeUndefined()
  })
  it('writes plain text only when the user allows it, with one warning', async () => {
    await preferences.set('connection.login.plaintext', 'true')
    const l = log()
    const s = store(broken(), { log: l })
    await s.save(host, sftp, { password: 'x' })
    await s.save({ ...host, username: 'you' }, sftp, { password: 'y' })
    expect((await store(broken()).load(host, sftp)).password).toBe('x')
    expect(l.warn.mock.calls.filter(([message]) => /without encryption/.test(String(message)))).toHaveLength(1)
  })
  it('does not decrypt what it cannot', async () => {
    await store(broken(), { platform }).save(host, sftp, { password: 'x' })
    expect(await store(broken()).load(host, sftp)).toEqual({ username: 'me' })
    const failing = store(broken(), { platform: { ...platform, decrypt: async () => { throw new Error('other user') } } })
    expect(await failing.load(host, sftp)).toEqual({ username: 'me' })
  })
})

describe('fileBackend', () => {
  it('does not confuse services and accounts', async () => {
    const backend = fileBackend(file(), { plaintext: () => true })
    await backend.set('a', 'b c', '1')
    await backend.set('a b', 'c', '2')
    expect([await backend.get('a', 'b c'), await backend.get('a b', 'c'), await backend.get('__proto__', '')]).toEqual(['1', '2', undefined])
  })
})
