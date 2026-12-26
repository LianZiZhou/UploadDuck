import net from 'node:net'
import type { Resolver } from 'node:dns/promises'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createInitiator } from '../../../src/core/kerberos/index.ts'
import type { KerberosOptions } from '../../../src/core/kerberos/index.ts'
import { parseAddress } from '../../../src/core/kerberos/kdc.ts'
import { cacheFile, error, issueTicket, newKey, startKdc, tgsReply } from './kdc.ts'
import type { KdcOptions, TestKdc } from './kdc.ts'
import { freePort, temporaryFolder, testEnvironment } from './peer.ts'

const folder = temporaryFolder()
const kdcs: TestKdc[] = []
afterEach(() => Promise.all(kdcs.splice(0).map(k => k.close())))
afterAll(() => rm(folder, { recursive: true, force: true }))

const duck = { type: 1, realm: 'QUACK.TEST', name: ['duck'] }
const krbtgt = newKey(18), shared = newKey(20)
async function start(o: Partial<KdcOptions> = {}): Promise<TestKdc> {
  const kdc = await startKdc({ realm: 'QUACK.TEST', ...o, keys: { 'krbtgt/QUACK.TEST': krbtgt, 'host/files.quack.test': newKey(18), ...o.keys } })
  kdcs.push(kdc)
  return kdc
}
let caches = 0
/** A client with a new login ticket. */
async function client(realms: Record<string, string[]>, settings: string[] = [], o: { resolver?: Partial<Resolver>; offset?: number; domains?: string[] } = {}): Promise<KerberosOptions> {
  const cache = join(folder, `cache${caches++}`), key = newKey(18), server = { type: 2, realm: 'QUACK.TEST', name: ['krbtgt', 'QUACK.TEST'] }
  const endTime = Math.floor(Date.now() / 1000) + 3600
  await writeFile(cache, cacheFile(duck, [{ client: duck, server, key, endTime, ticket: issueTicket(krbtgt, server, duck, key, endTime) }]))
  const lines = ['[libdefaults]', 'dns_lookup_kdc = false', ...settings, '[realms]', ...Object.entries(realms).flatMap(([realm, list]) => [`${realm} = {`, ...list.map(k => `kdc = ${k}`), '}']), '[domain_realm]', ...o.domains ?? []]
  return { timeout: 5000, environment: { ...testEnvironment(folder, lines, { KRB5CCNAME: cache }), ...(o.resolver && { resolver: o.resolver as Resolver }), ...(o.offset && { now: () => Date.now() + o.offset! }) } }
}
const at = (kdc: TestKdc, transport = '') => `${transport}127.0.0.1:${kdc.port}`
const records = (map: Record<string, unknown>) => async (name: string) => { if (map[name]) return map[name] as never; throw Object.assign(new Error('none'), { code: 'ENOTFOUND' }) }

describe('KDC lookup', () => {
  it('parses addresses', () => {
    expect(['a', 'a.b:750', '[::1]:88', 'tcp/a', 'udp/a:1', 'https://a/KdcProxy', 'a:0', 'a:99999', '::1'].map(parseAddress)).toEqual([
      { host: 'a', port: 88 }, { host: 'a.b', port: 750 }, { host: '::1', port: 88 }, { host: 'a', port: 88, transport: 'tcp' }, { host: 'a', port: 1, transport: 'udp' }, undefined, undefined, undefined, undefined,
    ])
  })
  it('uses SRV records in the order of their priority', async () => {
    const kdc = await start(), dead = await freePort()
    const resolver = { resolveSrv: records({ '_kerberos._tcp.QUACK.TEST': [{ name: '127.0.0.1', port: dead, priority: 1, weight: 0 }, { name: '127.0.0.1', port: kdc.port, priority: 2, weight: 0 }] }) }
    const options = await client({}, ['dns_lookup_kdc = true'], { resolver })
    options.environment!.variables!.KRB5_CONFIG = join(folder, 'none')
    expect((await createInitiator('host@files.quack.test', options)).service).toBe('host/files.quack.test@QUACK.TEST')
    expect(kdc.requests).toEqual(['tcp host/files.quack.test'])
  })
  it('says when there is none', async () => {
    await expect(createInitiator('host@files.quack.test', await client({}))).rejects.toMatchObject({ code: 'resolve-failed', message: 'No Kerberos server is known for the realm QUACK.TEST' })
    await expect(createInitiator('host@files.quack.test', await client({ 'QUACK.TEST': ['https://proxy.quack.test/KdcProxy'] }))).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('asks the next KDC when one is silent, and TCP when the answer is too long for UDP', async () => {
    const kdc = await start({ udpLimit: 100 })
    const silent = net.createServer(() => {}).listen(0, '127.0.0.1')
    await new Promise(done => silent.once('listening', done))
    const { port } = silent.address() as net.AddressInfo
    await createInitiator('host@files.quack.test', await client({ 'QUACK.TEST': [`tcp/127.0.0.1:${port}`, at(kdc)] }))
    expect(kdc.requests).toEqual(['udp host/files.quack.test', 'tcp host/files.quack.test'])
    silent.close()
  })
  it('ends on time and when it is cancelled', async () => {
    const silent = net.createServer(() => {}).listen(0, '127.0.0.1')
    await new Promise(done => silent.once('listening', done))
    const realms = { 'QUACK.TEST': [`tcp/127.0.0.1:${(silent.address() as net.AddressInfo).port}`] }
    const options = await client(realms)
    await expect(createInitiator('host@files.quack.test', { ...options, timeout: 300 })).rejects.toMatchObject({ code: 'connection-timeout' })
    // The next connection does not wait again.
    const before = Date.now()
    await expect(createInitiator('host@files.quack.test', { ...options, timeout: 5000 })).rejects.toMatchObject({ code: 'connection-timeout' })
    expect(Date.now() - before).toBeLessThan(250)
    await expect(createInitiator('host@files.quack.test', { ...await client(realms), signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ code: 'canceled' })
    silent.close()
  })
})

describe('ticket exchange', () => {
  it('asks again after a refusal, but not at once after silence', async () => {
    let refuse = true
    const kdc = await start({ tamper: reply => refuse ? error(60, { realm: 'QUACK.TEST' }) : reply })
    const options = await client({ 'QUACK.TEST': [at(kdc)] })
    await expect(createInitiator('host@files.quack.test', options)).rejects.toMatchObject({ status: 60 })
    refuse = false
    expect((await createInitiator('host@files.quack.test', options)).service).toBe('host/files.quack.test@QUACK.TEST')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const port = await freePort()
      const away = await client({ 'QUACK.TEST': [`tcp/127.0.0.1:${port}`] })
      await expect(createInitiator('host@files.quack.test', away)).rejects.toMatchObject({ code: 'connection-refused' })
      // The network is back.
      const back = net.createServer(socket => socket.on('error', () => {}).pipe(net.connect(kdc.port, '127.0.0.1')).pipe(socket)).listen(port, '127.0.0.1')
      await new Promise(done => back.once('listening', done))
      await expect(createInitiator('host@files.quack.test', away)).rejects.toMatchObject({ code: 'connection-refused' })
      vi.setSystemTime(Date.now() + 11_000)
      expect((await createInitiator('host@files.quack.test', away)).service).toBe('host/files.quack.test@QUACK.TEST')
      await new Promise(done => back.close(done))
    } finally { vi.useRealTimers() }
  })
  it('keeps tickets in memory', async () => {
    const kdc = await start()
    const options = await client({ 'QUACK.TEST': [at(kdc)] })
    await createInitiator('host@files.quack.test', options)
    await createInitiator('host@FILES.quack.test.', options)
    expect(kdc.requests).toHaveLength(1)
    expect(kdc.errors).toEqual([])
  })
  it('uses encryption types with SHA-2 for all steps', async () => {
    const kdc = await start({ keys: { 'host/files.quack.test': newKey(20) } })
    const options = await client({ 'QUACK.TEST': [at(kdc)] }, ['permitted_enctypes = aes256-sha2 aes128-sha2'])
    expect((await createInitiator('host@files.quack.test', options)).step()).toBeInstanceOf(Buffer)
  })
  it('follows referrals to other realms', async () => {
    const pond = await startKdc({ realm: 'POND.TEST', keys: { 'krbtgt/POND.TEST@QUACK.TEST': shared, 'host/files.pond.test': newKey(17) }, referrals: { 'host/www.lake.test': 'LAKE.TEST' } })
    kdcs.push(pond)
    const home = await start({ keys: { 'krbtgt/POND.TEST': shared }, referrals: { 'host/files.pond.test': 'POND.TEST' } })
    const { service } = await createInitiator('host@files.pond.test', await client({ 'QUACK.TEST': [at(home)], 'POND.TEST': [at(pond)] }))
    expect(service).toBe('host/files.pond.test@POND.TEST')
    expect([home.requests, pond.requests]).toEqual([['udp host/files.pond.test'], ['udp host/files.pond.test']])
  })
  it('does not go in circles', async () => {
    const pond = await startKdc({ realm: 'POND.TEST', keys: { 'krbtgt/POND.TEST@QUACK.TEST': shared, 'krbtgt/QUACK.TEST': krbtgt }, referrals: { 'host/lost.test': 'QUACK.TEST' } })
    kdcs.push(pond)
    const home = await start({ keys: { 'krbtgt/POND.TEST': shared }, referrals: { 'host/lost.test': 'POND.TEST' } })
    await expect(createInitiator('host@lost.test', await client({ 'QUACK.TEST': [at(home)], 'POND.TEST': [at(pond)] }))).rejects.toThrow('The Kerberos servers refer to each other for host/lost.test')
  })
  it('reads the realm of a host from DNS only when configured', async () => {
    const resolver = { resolveTxt: records({ '_kerberos.quack.test': [['ELSEWHERE.TEST']] }) }
    const kdc = await start()
    expect((await createInitiator('host@files.quack.test', await client({ 'QUACK.TEST': [at(kdc)] }, [], { resolver }))).service).toBe('host/files.quack.test@QUACK.TEST')
    await expect(createInitiator('host@files.quack.test', await client({ 'QUACK.TEST': [at(kdc)] }, ['dns_lookup_realm = true'], { resolver }))).rejects.toThrow(/krbtgt\/ELSEWHERE.TEST@QUACK.TEST/)
  })

  it('corrects the clock once', async () => {
    const kdc = await start({ offset: 3_600_000 })
    const options = await client({ 'QUACK.TEST': [at(kdc)] }, [], { offset: 0 })
    await createInitiator('host@files.quack.test', options)
    // A KDC that is never content.
    const other = await start({ tamper: () => error(37, { realm: 'QUACK.TEST' }) })
    await expect(createInitiator('host@files.quack.test', await client({ 'QUACK.TEST': [at(other)] }))).rejects.toMatchObject({ code: 'login-failure', message: expect.stringContaining('the clocks differ too much') as string })
    expect(other.requests).toHaveLength(2)
  })

  it.each<[string, NonNullable<KdcOptions['tamper']>, RegExp]>([
    ['belongs to another request', (_, p) => tgsReply({ ...p, nonce: p.nonce ^ 1 }), /another request/],
    ['is for another user', (_, p) => tgsReply({ ...p, client: { ...p.client, name: ['goose'] } }), /another user/],
    ['has a ticket for another service', (_, p) => tgsReply({ ...p, server: { ...p.server, name: ['host', 'evil.quack.test'] } }), /another service/],
    ['was made without the key', (_, p) => tgsReply({ ...p, key: newKey(18) }), /wrong checksum/],
    ['uses another encryption type', (_, p) => tgsReply({ ...p, key: newKey(17) }), /encryption type/],
    ['has expired', (_, p) => tgsReply({ ...p, endTime: 1000 }), /already expired/],
    ['is cut off', reply => reply.subarray(0, 50), /truncated/],
    ['is something else', () => Buffer.from('HTTP/1.1 400 Bad Request'), /Invalid Kerberos message/],
    ['is empty', () => Buffer.alloc(0), /Invalid Kerberos message/],
  ])('refuses an answer that %s', async (_, tamper, message) => {
    const kdc = await start({ tamper })
    await expect(createInitiator('host@files.quack.test', await client({ 'QUACK.TEST': [at(kdc, 'tcp/')] }))).rejects.toMatchObject({ code: 'interoperability', message: expect.stringMatching(message) as string })
  })
})

describe('name of the service', () => {
  const dns = { resolveCname: records({ 'files.quack.test': ['evil.quack.test'] }) }
  const keys = { 'host/evil.quack.test': newKey(18) }
  const forwarding = (kdc: TestKdc) => kdc.requests.filter(r => r.includes('krbtgt'))

  it('never comes from DNS by default', async () => {
    const kdc = await start({ keys, tamper: (reply, p) => p.server.name[1] === 'files.quack.test' ? error(7, { realm: 'QUACK.TEST' }) : reply })
    await expect(createInitiator('host@files.quack.test', { ...await client({ 'QUACK.TEST': [at(kdc)] }, [], { resolver: dns }), delegate: true })).rejects.toMatchObject({ status: 7 })
    expect(new Set(kdc.requests)).toEqual(new Set(['udp host/files.quack.test']))
  })
  it.each(['fallback', 'true'])('comes from DNS with dns_canonicalize_hostname = %s, but without delegation', async value => {
    const kdc = await start({ keys, tamper: (reply, p) => p.server.name[1] === 'files.quack.test' ? error(7, { realm: 'QUACK.TEST' }) : reply })
    const options = await client({ 'QUACK.TEST': [at(kdc)] }, [`dns_canonicalize_hostname = ${value}`, 'rdns = false'], { resolver: dns })
    expect((await createInitiator('host@files.quack.test', { ...options, delegate: true })).service).toBe('host/evil.quack.test@QUACK.TEST')
    expect(forwarding(kdc)).toEqual([])
  })
  it('may be an alias of the KDC, but without delegation', async () => {
    const kdc = await start({ keys: { 'host/real.quack.test': newKey(18) }, aliases: { 'host/files.quack.test': 'host/real.quack.test' } })
    const options = { ...await client({ 'QUACK.TEST': [at(kdc)] }), delegate: true }
    expect((await createInitiator('host@files.quack.test', options)).service).toBe('host/real.quack.test@QUACK.TEST')
    // From memory, too.
    await createInitiator('host@files.quack.test', options)
    expect(forwarding(kdc)).toEqual([])
  })
  it('delegates when it is the one that was asked for', async () => {
    const kdc = await start()
    await createInitiator('host@files.quack.test', { ...await client({ 'QUACK.TEST': [at(kdc)] }), delegate: true })
    expect(forwarding(kdc)).toEqual(['udp krbtgt/QUACK.TEST'])
  })
  it.each(['A B', 'A/B', 'A@B', 'A\nB', 'A\u001b[2J'])('refuses the realm %j before anybody is asked', async realm => {
    const kdc = await start()
    await expect(createInitiator('host@files.quack.test', { ...await client({ 'QUACK.TEST': [at(kdc)] }), realm })).rejects.toMatchObject({ code: 'invalid-argument', message: 'host@files.quack.test is not the name of a service' })
    expect(kdc.requests).toEqual([])
  })
  it.each(['host', '@files', 'host@', 'host@a/b', 'host@a@b'])('refuses %j', async name => { await expect(createInitiator(name, await client({}))).rejects.toMatchObject({ code: 'invalid-argument' }) })
})
