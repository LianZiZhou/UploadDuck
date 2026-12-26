import { rm } from 'node:fs/promises'
import net from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as environments from '../../../src/core/kerberos/environment.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { readAll } from '../../../src/core/util/streams.ts'
import { freePort, peerInstalled, startPeer, temporaryFolder, testEnvironment } from './peer.ts'
import type { Peer } from './peer.ts'

/** A proxy that verifies tickets with the GSS-API of the JDK, and Apache Kerby as KDC. */
describe.skipIf(!peerInstalled)('proxy login with Kerberos', { timeout: 60_000 }, () => {
  const folder = temporaryFolder()
  const file = (name: string) => join(folder, name)
  let peer: Peer
  let config: string[]
  let kdc: number, kerberosOnly: number, withBasic: number
  let target: net.Server

  function use(cache: string, lines = config): void {
    const environment = { ...environments.systemEnvironment(), ...testEnvironment(folder, lines, { KRB5CCNAME: file(cache) }) }
    vi.spyOn(environments, 'systemEnvironment').mockReturnValue(environment)
  }
  function relay(socket: net.Socket, port: number): void {
    const remote = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
    socket.on('error', () => remote.destroy()).pipe(remote).on('error', () => socket.destroy()).pipe(socket)
  }
  async function echo(proxyPort: number, login: { username?: string; password?: string } = {}): Promise<string> {
    const connector = createConnector({ trust: { verify: async () => false }, timeout: 10_000, proxy: async () => ({ kind: 'http', host: 'localhost', port: proxyPort, ...login }) })
    const socket = await connector.connect({ host: 'files.quack.test', port: (target.address() as net.AddressInfo).port })
    socket.end('quack')
    return (await readAll(socket)).toString()
  }

  beforeAll(async () => {
    peer = await startPeer(folder)
    kdc = await freePort()
    config = ['[libdefaults]', 'default_realm = QUACK.TEST', 'dns_lookup_kdc = false', '[realms]', 'QUACK.TEST = {', `kdc = 127.0.0.1:${kdc}`, '}']
    await peer.run('kdc', 'QUACK.TEST', String(kdc), file('kdc'), 'both')
    await peer.run('principal', 'QUACK.TEST', 'duck@QUACK.TEST', 'invented-quack')
    await peer.run('kinit', 'QUACK.TEST', 'duck@QUACK.TEST', 'invented-quack', file('duck'))
    await peer.run('principal', 'QUACK.TEST', 'HTTP/localhost@QUACK.TEST', 'key')
    await peer.run('keytab', 'QUACK.TEST', 'HTTP/localhost@QUACK.TEST', file('keytab'))
    use('duck')
    await peer.run('configure', environments.systemEnvironment().variables.KRB5_CONFIG!)
    await peer.run('service', file('keytab'))
    kerberosOnly = await freePort()
    withBasic = await freePort()
    await peer.run('proxy', String(kerberosOnly), file('keytab'), 'Negotiate')
    await peer.run('proxy', String(withBasic), file('keytab'), 'Negotiate,Basic')
    target = net.createServer({ allowHalfOpen: true }, socket => socket.pipe(socket)).listen(0, '127.0.0.1')
    await new Promise(done => target.once('listening', done))
  }, 60_000)
  afterAll(async () => {
    await peer?.close()
    if (target) await new Promise(done => target.close(done))
    vi.restoreAllMocks()
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  })

  it('uses the ticket', async () => {
    use('duck')
    expect(await echo(kerberosOnly)).toBe('quack')
    expect(await echo(withBasic)).toBe('quack')
    // All at the same time.
    expect(await Promise.all(Array.from({ length: 5 }, () => echo(kerberosOnly)))).toEqual(Array(5).fill('quack'))
  })
  it('asks for a login without a ticket', async () => {
    use('missing')
    await expect(echo(withBasic)).rejects.toMatchObject({ code: 'proxy-failure', message: expect.stringContaining('Proxy authentication required') as string })
    await expect(echo(withBasic, { username: 'duck', password: 'wrong' })).rejects.toThrow(/Proxy authentication failed/)
  })
  it('prefers entered credentials', async () => {
    use('duck')
    await expect(echo(withBasic, { username: 'duck', password: 'wrong' })).rejects.toThrow(/Proxy authentication failed/)
  })
  it.each(['resetAndDestroy', 'end'] as const)('survives a proxy that hangs up while the KDC is asked (%s)', async method => {
    const slow = net.createServer({ allowHalfOpen: true }, socket => setTimeout(() => relay(socket, kdc), 300)).listen(0, '127.0.0.1')
    await new Promise(done => slow.once('listening', done))
    // A new ticket, so that nothing is known yet.
    await peer.run('kinit', 'QUACK.TEST', 'duck@QUACK.TEST', 'invented-quack', file(method))
    use(method, config.map(l => l.startsWith('kdc') ? `kdc = tcp/127.0.0.1:${(slow.address() as net.AddressInfo).port}` : l))
    let connections = 0
    const front = net.createServer({ allowHalfOpen: true }, socket => {
      if (connections++) return relay(socket, kerberosOnly)
      socket.on('error', () => {}).once('data', () => {
        socket.write('HTTP/1.1 407 Login\r\nProxy-Authenticate: Negotiate\r\nContent-Length: 0\r\n\r\n')
        setTimeout(() => socket[method](), 100)
      })
    })
    await new Promise<void>(done => front.listen(0, 'localhost', done))
    const before = Date.now()
    expect(await echo((front.address() as net.AddressInfo).port)).toBe('quack')
    expect(Date.now() - before).toBeLessThan(3000)
    expect(connections).toBe(2)
    await Promise.all([front, slow].map(s => new Promise(done => s.close(done))))
  })
  it('refuses a proxy that cannot prove its identity', async () => {
    use('duck')
    // Says that the login is complete, but has nothing that only the owner of the key can know.
    const token = 'oRQwEqADCgEAoQsGCSqGSIb3EgECAg=='
    const imposter = net.createServer(socket => socket.on('error', () => {}).on('data', data => {
      socket.write(/negotiate/i.test(String(data)) ? `HTTP/1.1 200 OK\r\nProxy-Authenticate: Negotiate ${token}\r\n\r\n` : 'HTTP/1.1 407 Login\r\nProxy-Authenticate: Negotiate\r\nContent-Length: 0\r\n\r\n')
    }))
    await new Promise<void>(done => imposter.listen(0, 'localhost', done))
    await expect(echo((imposter.address() as net.AddressInfo).port)).rejects.toMatchObject({ code: 'proxy-failure', message: expect.stringContaining('did not complete the Kerberos login') as string })
    await new Promise(done => imposter.close(done))
  })
})
