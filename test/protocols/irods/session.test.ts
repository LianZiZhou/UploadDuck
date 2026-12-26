import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AclEntry, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, drain, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/irods/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { MockOptions } from './mock/server.ts'
import { MockIrods } from './mock/server.ts'
import { ACCESS } from './mock/store.ts'

const tls = { cert: readFileSync('test/protocols/irods/fixtures/cert.pem', 'utf8'), key: readFileSync('test/protocols/irods/fixtures/key.pem', 'utf8') }
const PAM_PASSWORD = 'p;a=s\\s word'
const HOME = '/tempZone/home/alice'
const descriptor = protocol.descriptors[0]!

interface Setup { server?: MockOptions; host?: Parameters<typeof testHost>[1]; context?: TestContextOptions }
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function start(options: MockOptions = {}): Promise<MockIrods> {
  const server = await new MockIrods(options).start()
  cleanup.push(async () => {
    // Closing the connection may trail the end of a test by a moment.
    await vi.waitFor(() => expect(server.descriptors).toEqual([]))
    expect(server.statements).toBe(0)
    expect(server.violations).toEqual([])
    await server.stop()
  })
  return server
}
function sessionFor(server: { port: number }, setup: Setup = {}): { session: Session; context: TestContext } {
  const context = createTestContext({ credentials: { username: 'alice', password: 'secret' }, ...setup.context })
  const session = protocol.createSession(testHost(descriptor, { port: server.port, region: 'tempZone', ...setup.host }), descriptor, context)
  cleanup.push(() => session.close())
  return { session, context }
}
async function connect(setup: Setup = {}): Promise<{ server: MockIrods; session: Session; context: TestContext }> {
  const server = await start(setup.server)
  const { session, context } = sessionFor(server, setup)
  await session.connect()
  return { server, session, context }
}
const put = (s: Session, path: string, data: string | Buffer, options = {}) => s.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data), ...options })
const text = async (s: Session, path: string, options = {}) => (await readAll(await s.features.read(file(path), options))).toString()
const seconds = Date.UTC(2020, 1, 29, 12, 34, 56) / 1000

for (const [version, options] of Object.entries<MockOptions>({ '4.3.2': {}, '5.0.2': { strictAccess: true }, '4.2.8': {}, '4.3.4 with TLS': { version: '4.3.4', tls, policy: 'CS_NEG_REQUIRE' } })) {
  let server: MockIrods
  conformance(`iRODS ${version}`, {
    connect: async () => {
      server = await new MockIrods({ version, ...options }).start()
      const session = protocol.createSession(testHost(descriptor, { port: server.port, region: 'tempZone' }), descriptor, createTestContext({ credentials: { username: 'alice', password: 'secret' } }))
      await session.connect()
      return session
    },
    root: HOME,
    teardown: async () => {
      await vi.waitFor(() => expect(server.descriptors).toEqual([]))
      await server.stop()
      expect(server.violations).toEqual([])
    },
  })
}

describe('iRODS connection', () => {
  it('sends zone and user, and starts in the home collection', async () => {
    const { server, session, context } = await connect()
    expect(server.logins[0]).toMatchObject({ irodsProt: 1, proxyUser: 'alice', proxyRcatZone: 'tempZone', clientUser: 'alice', clientRcatZone: 'tempZone', option: 'request_server_negotiation' })
    expect(await session.features.home()).toEqual({ path: HOME, type: 'directory' })
    expect(context.saved).toHaveLength(1)
  })
  it('supports users of other zones', async () => {
    const { server, session } = await connect({ context: { credentials: { username: 'carol#otherZone', password: 'carol' } } })
    expect(server.logins[0]).toMatchObject({ proxyUser: 'carol', proxyRcatZone: 'otherZone' })
    expect((await session.features.home()).path).toBe('/tempZone/home/carol#otherZone')
  })
  it('takes the zone from the user name, from the path, or asks the server', async () => {
    const server = await start()
    for (const [host, username] of [[{}, 'alice#tempZone'], [{ defaultPath: HOME }, 'alice'], [{}, 'alice']] as const) {
      const context = createTestContext({ credentials: { username, password: 'secret' } })
      const session = protocol.createSession(testHost(descriptor, { port: server.port, ...host }), descriptor, context)
      await session.connect()
      expect((await session.features.home()).path).toBe(HOME)
      await session.close()
    }
    expect(server.calls.filter(c => c === 'GET_MISC_SVR_INFO')).toHaveLength(1)
  })
  it('logs in anonymously', async () => {
    const { server, session } = await connect({ context: { credentials: { anonymous: true } } })
    expect(server.logins[0]!.proxyUser).toBe('anonymous')
    expect((await session.features.home()).path).toBe('/tempZone/home/public')
  })
  it('prompts again after a wrong password and keeps secrets out of the transcript', async () => {
    const { context } = await connect({ context: { credentials: { username: 'alice', password: 'wrong-password' }, answers: [{ username: 'alice', password: 'secret' }] } })
    expect(context.prompts).toHaveLength(1)
    expect(context.prompts[0]!.reason).toContain('not correct')
    expect(JSON.stringify(context.lines)).not.toMatch(/wrong-password|secret|sha2:|[0-9a-f]{32}/)
  })
  it('reports unknown users and passwords that are too long as login failures', async () => {
    const server = await start()
    for (const credentials of [{ username: 'nobody', password: 'x' }, { username: 'alice', password: 'x'.repeat(51) }]) {
      const { session, context } = sessionFor(server, { context: { credentials } })
      await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(context.prompts).toHaveLength(1)
    }
  })
  it('fails cleanly on servers that speak something else or nothing', async () => {
    const server = net.createServer(s => { s.on('error', () => undefined); s.write('220 ftp.example.com ready\r\n') }).listen(0, '127.0.0.1')
    const silent = net.createServer(s => { s.on('error', () => undefined) }).listen(0, '127.0.0.1')
    cleanup.push(async () => { server.close(); silent.close() })
    await vi.waitFor(() => expect(server.listening && silent.listening).toBe(true))
    await expect(sessionFor(server.address() as net.AddressInfo).session.connect()).rejects.toMatchObject({ code: 'interoperability' })
    await expect(sessionFor(silent.address() as net.AddressInfo, { context: { credentials: { username: 'alice', password: 'secret' }, options: { 'connection.timeout.seconds': '1' } } }).session.connect()).rejects.toMatchObject({ code: 'connection-timeout' })
  })
  it('notices a lost connection', async () => {
    const { server, session } = await connect()
    await session.ping!()
    for (const p of server.peers) p.destroy()
    await vi.waitFor(() => expect(session.connected).toBe(false))
    await expect(session.features.stat(folder(HOME))).rejects.toMatchObject({ code: 'connection-lost' })
  })
})

describe('iRODS negotiation', () => {
  const policy = (value?: string): Setup['context'] => ({ credentials: { username: 'alice', password: 'secret' }, options: value ? { 'Client Server Negotiation': value } : {} })
  it.each([
    ['CS_NEG_REQUIRE', 'CS_NEG_REQUIRE', true], ['CS_NEG_REQUIRE', 'CS_NEG_DONT_CARE', true], ['CS_NEG_DONT_CARE', 'CS_NEG_DONT_CARE', true], ['CS_NEG_DONT_CARE', 'CS_NEG_REFUSE', false],
    ['CS_NEG_REFUSE', 'CS_NEG_DONT_CARE', false], [undefined, 'CS_NEG_DONT_CARE', false], [undefined, 'CS_NEG_REQUIRE', true], [undefined, 'CS_NEG_REFUSE', false],
  ] as const)('client %s and server %s use TLS: %s', async (client, server, secure) => {
    const { server: mock, session } = await connect({ server: { policy: server, tls }, context: policy(client) })
    expect([...mock.peers][0]!.secure).toBe(secure)
    expect((await listAll(session, folder('/tempZone/home'))).length).toBeGreaterThan(1)
  })
  it.each([['CS_NEG_REQUIRE', 'CS_NEG_REFUSE'], ['CS_NEG_REFUSE', 'CS_NEG_REQUIRE']] as const)('client %s and server %s cannot agree', async (client, server) => {
    const mock = await start({ policy: server, tls })
    await expect(sessionFor(mock, { context: policy(client) }).session.connect()).rejects.toMatchObject({ code: 'ssl-failure' })
  })
  it('rejects untrusted certificates', async () => {
    const mock = await start({ policy: 'CS_NEG_REQUIRE', tls })
    await expect(sessionFor(mock, { context: { credentials: { username: 'alice', password: 'secret' }, trust: false } }).session.connect()).rejects.toMatchObject({ code: 'certificate-rejected' })
  })
})

describe('iRODS authentication with PAM', () => {
  const pam = (password: string, options: Record<string, string> = {}): TestContextOptions => ({ credentials: { username: 'alice', password }, options: { Authorization: 'pam_password', ...options } })
  it.each(['4.3.2', '4.2.11'])('exchanges the password for a token on version %s and reuses it', async version => {
    const server = await start({ version, tls })
    const first = sessionFor(server, { context: pam(PAM_PASSWORD, { 'PAM Time To Live': '2' }) })
    await first.session.connect()
    expect([...server.tokens.values()][0]!.expires - Date.now() / 1000).toBeGreaterThan(7000)
    const second = sessionFor(server, { context: pam(PAM_PASSWORD) })
    await second.session.connect()
    expect(server.tokens.size).toBe(1)
    for (const t of server.tokens.values()) t.expires = 0
    await sessionFor(server, { context: pam(PAM_PASSWORD) }).session.connect()
    expect(server.tokens.size).toBe(2)
    expect(JSON.stringify(first.context.lines)).not.toMatch(/word|[0-9a-f]{32}/)
  })
  it('uses the interface without length limit for long passwords on 4.2', async () => {
    const server = await start({ version: '4.2.11', tls })
    server.store.users.find(u => u.name === 'alice')!.pam = 'x'.repeat(2000)
    await sessionFor(server, { context: pam('x'.repeat(2000)) }).session.connect()
    expect(server.calls).toContain('PAM_AUTH_REQUEST')
  })
  it('never sends the password without encryption', async () => {
    const server = await start({ policy: 'CS_NEG_REFUSE' })
    await expect(sessionFor(server, { context: pam(PAM_PASSWORD) }).session.connect()).rejects.toMatchObject({ code: 'ssl-failure' })
    await expect(sessionFor(server, { context: pam(PAM_PASSWORD, { 'Client Server Negotiation': 'CS_NEG_DONT_CARE' }) }).session.connect()).rejects.toMatchObject({ code: 'ssl-failure' })
    expect(server.calls).toEqual([])
  })
  it('prompts again after a wrong password', async () => {
    const { context } = await connect({ server: { tls }, context: { ...pam('nonsense'), answers: [{ username: 'alice', password: PAM_PASSWORD }] } })
    expect(context.prompts).toHaveLength(1)
  })
  it('walks through an interactive dialog', async () => {
    const dialog = [
      { operation: 'next', message: { prompt: 'Welcome', patch: [{ op: 'add', path: '/greeted', value: true }] } },
      { operation: 'waiting_pw', message: { prompt: 'Password: ' }, expect: 'first', state: { greeted: true } },
      { operation: 'waiting', message: { prompt: 'Code: ', patch: [{ op: 'add', path: '/code' }] }, expect: '123456' },
      { operation: 'waiting', message: { prompt: 'Department', default_path: '/code' }, expect: '123456', state: { greeted: true, code: '123456' } },
      { operation: 'waiting', message: { retrieve: '/code', patch: [{ op: 'remove', path: '/greeted' }] }, expect: '123456' },
      { operation: 'running', state: { code: '123456' } },
    ]
    const { session, context } = await connect({
      server: { tls, dialog },
      context: { credentials: { username: 'alice', password: 'first' }, options: { Authorization: 'pam_interactive' }, answers: [{ password: '123456' }, { password: '' }] },
    })
    expect(context.prompts.map(p => [p.reason, p.fields.password?.secret])).toEqual([['Code:', false], ['Department', false]])
    expect((await session.features.home()).path).toBe(HOME)
  })
  it('reports a failed dialog', async () => {
    const server = await start({ tls, dialog: [{ operation: 'waiting_pw', expect: 'right' }] })
    const { session, context } = sessionFor(server, { context: { credentials: { username: 'alice', password: 'wrong' }, options: { Authorization: 'pam_interactive' } } })
    await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(context.prompts).toHaveLength(1)
  })
})

describe('iRODS catalog', () => {
  it('pages through large collections and shows one item for all replicas', async () => {
    const { server, session } = await connect()
    const alice = server.store.users.find(u => u.name === 'alice')!
    for (let i = 0; i < 300; i++) {
      const o = server.store.addObject(`${HOME}/f${String(i).padStart(3, '0')}`, alice)
      const replica = { resource: 'demoResc', checksum: '', created: seconds, content: Buffer.alloc(0) }
      o.replicas = [
        { ...replica, number: 0, status: 0, size: 1, modified: seconds + 100 },
        { ...replica, number: 1, status: 1, size: 2, modified: seconds, resource: 'replResc', checksum: `sha2:${createHash('sha256').update('x').digest('base64')}` },
      ]
    }
    const items = await listAll(session, folder(HOME))
    expect(items.map(i => i.name)).toEqual(Array.from({ length: 300 }, (_, i) => `f${String(i).padStart(3, '0')}`))
    expect(items[7]!.attributes).toEqual({
      size: 2, modified: seconds * 1000, created: seconds * 1000, owner: 'alice', checksum: { algorithm: 'sha256', hash: createHash('sha256').update('x').digest('hex') },
      custom: { 'irods.replicas': '2', 'irods.status': 'good', 'irods.resource': 'replResc' },
    })
    expect(await session.features.stat(file(`${HOME}/f007`))).toEqual(items[7])
  })
  it('closes the query when a listing is abandoned', async () => {
    const { server, session } = await connect()
    const alice = server.store.users.find(u => u.name === 'alice')!
    for (let i = 0; i < 600; i++) server.store.addCollection(`${HOME}/d${i}`, alice)
    for await (const page of session.features.list(folder(HOME))) { expect(page).toHaveLength(256); break }
    expect(server.statements).toBe(0)
  })
  it('shows the way home when the server hides collections', async () => {
    const { server, session } = await connect({ server: { strictAccess: true } })
    for (const path of ['/', '/tempZone', '/tempZone/home']) server.store.collections.get(path)!.acl.clear()
    expect((await listAll(session, folder('/'))).map(i => i.path)).toEqual(['/tempZone'])
    expect((await session.features.stat(folder('/tempZone/home'))).type).toBe('directory')
    expect((await listAll(session, folder('/tempZone/home'))).map(i => i.path)).toContain(HOME)
  })
  it.each(['4.3.2', '4.2.8'])('keeps names intact that need special treatment on version %s', async version => {
    const { server, session } = await connect({ server: { version } })
    const names = [`it's a \`test\``, `don't && do || die`, 'a && b', ' leading', 'trailing ', 'line\nbreak', '100%_\\', '<tag>&amp;"', 'tab\there']
    for (const n of names) await put(session, `${HOME}/${n}`, n)
    expect([...server.store.objects.keys()].sort()).toEqual(names.map(n => `${HOME}/${n}`).sort())
    expect((await listAll(session, folder(HOME))).map(i => i.name).sort()).toEqual([...names].sort())
    for (const n of names) {
      expect((await session.features.stat(file(`${HOME}/${n}`))).name).toBe(n)
      expect(await text(session, `${HOME}/${n}`)).toBe(n)
    }
    await expect(session.features.stat(file(`${HOME}/don't && do || dye`))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('rejects paths that exceed the limit of the protocol', async () => {
    const { session } = await connect()
    await expect(session.features.mkdir!(folder(`${HOME}/${'x'.repeat(1100)}`))).rejects.toMatchObject({ code: 'invalid-filename' })
  })
})

describe('iRODS transfers', () => {
  it('has the server verify checksums', async () => {
    const { server, session } = await connect()
    expect(session.features.checksumAlgorithm).toBe('sha256')
    const sha256 = { algorithm: 'sha256' as const, hash: createHash('sha256').update('data').digest('hex') }
    const md5 = { algorithm: 'md5' as const, hash: createHash('md5').update('data').digest('hex') }
    expect((await put(session, `${HOME}/a`, 'data', { checksum: sha256 })).attributes.checksum).toEqual(sha256)
    expect((await put(session, `${HOME}/b`, 'data', { checksum: md5 })).attributes.checksum).toEqual(md5)
    await expect(put(session, `${HOME}/c`, 'date', { checksum: sha256 })).rejects.toMatchObject({ code: 'checksum-mismatch', status: -314000 })
    await put(session, `${HOME}/d`, 'data')
    expect(server.store.objects.get(`${HOME}/d`)!.replicas[0]!.checksum).toBe('')
    expect(await session.features.checksum!(file(`${HOME}/d`))).toEqual(sha256)
    expect(await session.features.checksum!(file(`${HOME}/b`), 'sha256')).toBeUndefined()
  })
  it('uploads to the configured resource, and overwrites files where they are', async () => {
    for (const [region, options, resource] of [['tempZone:otherResc', {}, 'otherResc'], ['tempZone:otherResc', { 'Destination Resource': 'replResc' }, 'replResc']] as const) {
      const { server, session } = await connect({ host: { region }, context: { credentials: { username: 'alice', password: 'secret' }, options } })
      await put(session, `${HOME}/new`, 'x')
      expect(server.store.objects.get(`${HOME}/new`)!.replicas.map(r => r.resource)).toEqual([resource])
      server.store.objects.get(`${HOME}/new`)!.replicas[0]!.resource = 'demoResc'
      await put(session, `${HOME}/new`, 'yy', { exists: true })
      expect(server.store.objects.get(`${HOME}/new`)!.replicas.map(r => [r.resource, r.size])).toEqual([['demoResc', 2]])
      await put(session, `${HOME}/vanished`, 'z', { exists: true })
      expect(server.file(`${HOME}/vanished`)!.toString()).toBe('z')
    }
    const { session } = await connect({ host: { region: 'tempZone:missingResc' } })
    await expect(put(session, `${HOME}/new`, 'x')).rejects.toMatchObject({ code: 'invalid-argument' })
  })
  it('appends to interrupted uploads', async () => {
    const { server, session } = await connect()
    const checksum = { algorithm: 'sha256' as const, hash: createHash('sha256').update('0123456789').digest('hex') }
    await put(session, `${HOME}/part`, '01234567xx')
    const { attributes } = await put(session, `${HOME}/part`, '89', { append: true, offset: 8, checksum })
    expect(attributes).toMatchObject({ size: 10, checksum })
    expect(server.file(`${HOME}/part`)!.toString()).toBe('0123456789')
  })
  it.each([['4.3.2', 3], ['4.2.8', 1]])('uploads large files over several connections on version %s', async (version, connections) => {
    const { server, session } = await connect({ server: { version }, context: { credentials: { username: 'alice', password: 'secret' }, options: { 'Parallel Transfer Threshold': '1000000', 'Parallel Transfer Buffer Size': '100000' } } })
    const data = randomBytes(3_456_789)
    let most = 0
    server.before = api => { if (api === 'DATA_OBJ_WRITE') most = Math.max(most, server.descriptors.length) }
    const checksum = { algorithm: 'sha256' as const, hash: createHash('sha256').update(data).digest('hex') }
    await put(session, `${HOME}/large`, data, { checksum })
    expect(server.file(`${HOME}/large`)!.equals(data)).toBe(true)
    expect(most).toBe(connections)
    expect(server.logins).toHaveLength(connections)
    await vi.waitFor(() => expect(server.peers.size).toBe(1))
    expect(session.connected).toBe(true)
  })
  it('uploads over one connection when the others reach a different server', async () => {
    const { server, session } = await connect({ server: { unknownTokens: true }, context: { credentials: { username: 'alice', password: 'secret' }, options: { 'Parallel Transfer Threshold': '1000', 'Parallel Transfer Buffer Size': '1000' } } })
    const data = randomBytes(5000)
    await put(session, `${HOME}/large`, data)
    expect(server.file(`${HOME}/large`)!.equals(data)).toBe(true)
    await vi.waitFor(() => expect(server.peers.size).toBe(1))
  })
  it('releases the file when the source or a connection fails', async () => {
    const { server, session } = await connect({ context: { credentials: { username: 'alice', password: 'secret' }, options: { 'Parallel Transfer Threshold': '1000', 'Parallel Transfer Buffer Size': '1000' } } })
    const failing = Readable.from((async function* () { yield randomBytes(3000); throw Object.assign(new Error('read error'), { code: 'EIO' }) })(), { objectMode: false })
    await expect(session.features.write!(file(`${HOME}/x`), failing, { size: 9000 })).rejects.toMatchObject({ code: 'local-io' })
    expect(server.descriptors).toEqual([])
    let writes = 0
    server.before = api => { if (api === 'DATA_OBJ_WRITE' && ++writes === 4) [...server.peers].at(-1)!.destroy() }
    await expect(put(session, `${HOME}/y`, randomBytes(9000))).rejects.toMatchObject({ code: 'connection-lost' })
    server.before = undefined
    await put(session, `${HOME}/y`, 'fine')
    expect(session.connected).toBe(true)
  })
  it('cancels transfers and keeps the connection', async () => {
    const { server, session } = await connect({ context: { credentials: { username: 'alice', password: 'secret' }, options: { 'Parallel Transfer Buffer Size': '1000' } } })
    await put(session, `${HOME}/x`, randomBytes(100_000))
    const download = new AbortController()
    const stream = await session.features.read(file(`${HOME}/x`), { signal: download.signal })
    stream.once('data', () => download.abort())
    await expect(drain(stream)).rejects.toMatchObject({ code: 'canceled' })
    const upload = new AbortController()
    let writes = 0
    server.before = api => { if (api === 'DATA_OBJ_WRITE' && ++writes === 3) upload.abort() }
    await expect(put(session, `${HOME}/y`, randomBytes(100_000), { signal: upload.signal })).rejects.toMatchObject({ code: 'canceled' })
    server.before = undefined
    expect(session.connected).toBe(true)
    expect((await session.features.stat(file(`${HOME}/x`))).attributes.size).toBe(100_000)
    expect(server.logins).toHaveLength(1)
  })
  it('closes all connections of a cancelled parallel upload', async () => {
    const { server, session } = await connect({ context: { credentials: { username: 'alice', password: 'secret' }, options: { 'Parallel Transfer Threshold': '1000', 'Parallel Transfer Buffer Size': '1000' } } })
    const upload = new AbortController()
    let writes = 0
    server.before = api => { if (api === 'DATA_OBJ_WRITE' && ++writes === 5) upload.abort() }
    // A source that never ends must not keep the upload alive.
    const source = new Readable({ read() { if (writes < 5) this.push(randomBytes(500)) } })
    await expect(session.features.write!(file(`${HOME}/x`), source, { size: 1_000_000, signal: upload.signal })).rejects.toMatchObject({ code: 'canceled' })
    expect(source.destroyed).toBe(true)
    await vi.waitFor(() => expect(server.peers.size).toBe(1))
    expect(session.connected).toBe(true)
  })
  it('interleaves other requests with a download', async () => {
    const { session } = await connect({ context: { credentials: { username: 'alice', password: 'secret' }, options: { 'Parallel Transfer Buffer Size': '1000' } } })
    const data = randomBytes(20_000)
    await put(session, `${HOME}/x`, data)
    const parts: Buffer[] = []
    for await (const part of await session.features.read(file(`${HOME}/x`))) { parts.push(part as Buffer); await session.features.stat(file(`${HOME}/x`)) }
    expect(Buffer.concat(parts).equals(data)).toBe(true)
  })
  it('stores attributes together with the file', async () => {
    const { server, session } = await connect()
    const { attributes } = await put(session, `${HOME}/x`, 'x', { modified: seconds * 1000 + 789, metadata: { kind: 'test' }, acl: { entries: [{ kind: 'user', identifier: 'alice', role: 'own' }, { kind: 'group', identifier: 'public', role: 'read' }] } })
    expect(attributes.modified).toBe(seconds * 1000)
    const o = server.store.objects.get(`${HOME}/x`)!
    expect(o.avus).toMatchObject([{ attribute: 'kind', value: 'test', units: '' }])
    await put(session, `${HOME}/x`, 'y', { metadata: { author: 'Ann' } })
    expect(o.avus.map(a => a.attribute)).toEqual(['kind', 'author'])
    expect([...o.acl.values()].sort()).toEqual([ACCESS.read_object, ACCESS.own])
  })
})

describe('iRODS file management', () => {
  it('moves deleted items to the trash unless configured otherwise', async () => {
    const { server, session } = await connect()
    await session.features.mkdir!(folder(`${HOME}/dir`))
    for (const path of ['a', 'dir/b']) await put(session, `${HOME}/${path}`, 'x')
    await session.features.delete!.run([file(`${HOME}/a`), folder(`${HOME}/dir`)])
    const trash = '/tempZone/trash/home/alice'
    expect([...server.store.objects.keys()].sort()).toEqual([`${trash}/a`, `${trash}/dir/b`])
    await session.features.delete!.run([file(`${trash}/a`), folder(`${trash}/dir`)])
    expect(server.store.objects.size).toBe(0)
  })
  it('deletes permanently and acknowledges the progress of large removals', async () => {
    const { server, session } = await connect({ context: { credentials: { username: 'alice', password: 'secret' }, options: { 'Delete Objects Permanently': 'yes' } } })
    const alice = server.store.users.find(u => u.name === 'alice')!
    server.store.addCollection(`${HOME}/dir`, alice)
    for (let i = 0; i < 35; i++) server.store.addObject(`${HOME}/dir/${i}`, alice)
    await session.features.delete!.run([folder(`${HOME}/dir`)])
    expect(server.store.objects.size).toBe(0)
    await put(session, `${HOME}/x`, 'x')
    await session.features.delete!.trash!([file(`${HOME}/x`)])
    expect([...server.store.objects.keys()]).toEqual(['/tempZone/trash/home/alice/x'])
  })
  it.each(['4.3.2', '4.2.8'])('only replaces rename and copy targets on request, version %s', async version => {
    const { server, session } = await connect({ server: { version } })
    const { move, copy } = session.features
    for (const n of ['a', 'b']) await put(session, `${HOME}/${n}`, n)
    await expect(move!.run(file(`${HOME}/a`), file(`${HOME}/b`))).rejects.toMatchObject({ code: 'conflict' })
    await expect(copy!.run(file(`${HOME}/a`), file(`${HOME}/b`))).rejects.toMatchObject({ code: 'conflict' })
    await copy!.run(file(`${HOME}/a`), file(`${HOME}/b`), { overwrite: true })
    expect(await text(session, `${HOME}/b`)).toBe('a')
    await move!.run(file(`${HOME}/a`), file(`${HOME}/b`), { overwrite: true })
    expect(server.store.objects.has(`${HOME}/a`)).toBe(false)
    for (const n of ['d', 'e', 'd/inner']) await session.features.mkdir!(folder(`${HOME}/${n}`))
    await move!.run(folder(`${HOME}/d`), folder(`${HOME}/e`), { overwrite: true })
    expect((await listAll(session, folder(`${HOME}/e`))).map(i => i.name)).toEqual(['inner'])
    // Replacing a parent or the item itself would destroy the source.
    await expect(move!.run(folder(`${HOME}/e/inner`), folder(`${HOME}/e`), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    await expect(move!.run(file(`${HOME}/b`), file(`${HOME}/b`), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(server.store.objects.has(`${HOME}/b`)).toBe(true)
    expect(copy!.supported(folder(`${HOME}/e`), folder(`${HOME}/f`))).toBe(false)
    expect(move!.supported(file(`${HOME}/b`), file('/otherZone/home/alice/b'))).toBe(false)
  })
  it('dates all intact replicas and collections', async () => {
    const { server, session } = await connect()
    await put(session, `${HOME}/x`, 'x')
    const { replicas } = server.store.objects.get(`${HOME}/x`)!
    replicas.push({ ...replicas[0]!, number: 1 }, { ...replicas[0]!, number: 2, status: 0 })
    await session.features.timestamps!.set(file(`${HOME}/x`), { modified: seconds * 1000 })
    expect(replicas.map(r => r.modified === seconds)).toEqual([true, true, false])
    await session.features.timestamps!.set(folder(HOME), { modified: seconds * 1000 })
    expect((await session.features.stat(folder(HOME))).attributes.modified).toBe(seconds * 1000)
    await expect(session.features.timestamps!.set(file(`${HOME}/missing`), { modified: 0 })).rejects.toMatchObject({ code: 'not-found' })
  })
  it('gives up the connection when a long operation is cancelled', async () => {
    const { server, session } = await connect()
    await session.features.mkdir!(folder(`${HOME}/dir`))
    const cancel = new AbortController()
    let finish = (): void => undefined
    server.before = api => api === 'RM_COLL' ? new Promise(resolve => { finish = resolve; cancel.abort() }) : undefined
    await expect(session.features.delete!.run([folder(`${HOME}/dir`)], { signal: cancel.signal })).rejects.toMatchObject({ code: 'canceled' })
    finish()
    expect(session.connected).toBe(false)
  })
  it('maps server errors', async () => {
    const { session } = await connect()
    const { features } = session
    await put(session, `${HOME}/x`, 'x')
    await expect(put(session, '/tempZone/home/bob/x', 'x')).rejects.toMatchObject({ code: 'access-denied', status: -818000, path: '/tempZone/home/bob/x' })
    await expect(features.mkdir!(folder(HOME))).rejects.toMatchObject({ code: 'conflict' })
    await expect(features.mkdir!(folder(`${HOME}/a/b`))).rejects.toMatchObject({ code: 'not-found' })
    await expect(features.delete!.run([folder(HOME)])).rejects.toMatchObject({ code: 'access-denied' })
  })
  it('reports files that are being written as locked', async () => {
    const { server, session } = await connect()
    await put(session, `${HOME}/x`, 'x')
    server.store.objects.get(`${HOME}/x`)!.replicas[0]!.status = 4
    await expect(text(session, `${HOME}/x`)).rejects.toMatchObject({ code: 'locked' })
  })
})

describe('iRODS access rights and metadata', () => {
  it.each([['4.3.2', true], ['4.2.8', false]])('reads and changes access rights on version %s', async (version, detailed) => {
    const { server, session } = await connect({ server: { version } })
    const acl = session.features.acl!
    await session.features.mkdir!(folder(`${HOME}/dir`))
    await put(session, `${HOME}/dir/x`, 'x')
    const item = file(`${HOME}/dir/x`)
    const own: AclEntry = { kind: 'user', identifier: 'alice', role: 'own' }
    expect(await acl.get(item)).toEqual({ entries: [own] })
    const entries: AclEntry[] = [own, { kind: 'user', identifier: 'bob', role: 'write' }, { kind: 'user', identifier: 'carol#otherZone', role: 'read' }, { kind: 'group', identifier: 'public', role: 'read' }]
    await acl.set(item, { entries })
    expect((await acl.get(item)).entries).toEqual(expect.arrayContaining(entries))
    const before = server.calls.length
    await acl.set(item, { entries: [entries[1]!, { ...entries[2]!, role: 'own' }, own] })
    expect(server.calls.slice(before).filter(c => c === 'MOD_ACCESS_CONTROL')).toHaveLength(2)
    expect((await acl.get(item)).entries).toHaveLength(3)
    const inherit: AclEntry = { kind: 'other', identifier: 'inherit', displayName: 'Inheritance', role: 'inherit' }
    const dir = folder(`${HOME}/dir`)
    await acl.set(dir, { entries: [own, inherit] })
    expect(await acl.get(dir)).toEqual({ entries: [own, inherit] })
    await acl.set(dir, { entries: [own] })
    expect(server.store.collections.get(dir.path)!.inherit).toBe(false)
    expect(acl.roles(item).includes('delete_object')).toBe(detailed)
    expect(acl.roles(dir)).toContain('inherit')
    await expect(acl.set(item, { entries: [own, { kind: 'user', identifier: 'nobody', role: 'read' }] })).rejects.toMatchObject({ code: 'invalid-argument' })
  })
  it('gives up its own access last', async () => {
    const { server, session } = await connect()
    await put(session, `${HOME}/x`, 'x')
    await session.features.acl!.set(file(`${HOME}/x`), { entries: [{ kind: 'user', identifier: 'bob', role: 'own' }] })
    expect(server.store.objects.get(`${HOME}/x`)!.acl.size).toBe(1)
  })
  it('edits attribute-value-unit triples without losing any', async () => {
    const { server, session } = await connect()
    const metadata = session.features.metadata!
    await put(session, `${HOME}/x`, 'x')
    const avus = server.store.objects.get(`${HOME}/x`)!.avus
    const triples = () => avus.map(a => [a.attribute, a.value, a.units])
    avus.push({ id: 1, attribute: 'length', value: '3', units: 'm' }, { id: 2, attribute: 'author', value: 'Ann', units: '' }, { id: 3, attribute: 'author', value: 'Bob', units: '' })
    const current = await metadata.get(file(`${HOME}/x`))
    expect(current).toEqual({ 'length [m]': '3', author: 'Ann', 'author (2)': 'Bob' })
    await metadata.set(file(`${HOME}/x`), current)
    expect(server.calls).not.toContain('MOD_AVU_METADATA')
    await metadata.set(file(`${HOME}/x`), { ...current, 'length [m]': '4', 'mass [kg]': '5', 'author (3)': 'Cid', 'note (1)': `<it's>` })
    expect(triples()).toEqual([['author', 'Ann', ''], ['author', 'Bob', ''], ['length', '4', 'm'], ['mass', '5', 'kg'], ['author', 'Cid', ''], ['note (1)', `<it's>`, '']])
    await metadata.set(file(`${HOME}/x`), { author: 'Ann' })
    expect(triples()).toEqual([['author', 'Ann', '']])
    await expect(metadata.set(file(`${HOME}/x`), { empty: '' })).rejects.toMatchObject({ code: 'invalid-argument' })
    await metadata.set(folder(HOME), { project: 'duck' })
    expect(await metadata.get(folder(HOME))).toEqual({ project: 'duck' })
  })
})
