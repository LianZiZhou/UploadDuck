import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createInitiator, ticketStatus } from '../../../src/core/kerberos/index.ts'
import type { KerberosOptions } from '../../../src/core/kerberos/index.ts'
import { createTestContext } from '../../support/context.ts'
import { freePort, java, peerInstalled, startPeer, temporaryFolder, testEnvironment } from './peer.ts'
import type { Peer } from './peer.ts'

/** Apache Kerby as KDC of two realms that trust each other, the GSS-API of the JDK as service. */
describe.skipIf(!peerInstalled)('with Apache Kerby and the JDK', { timeout: 60_000 }, () => {
  const folder = temporaryFolder()
  const file = (name: string) => join(folder, name)
  const password = 'invented-quack'
  const { log } = createTestContext()
  /** The KDC of the first realm and all services. */
  let peer: Peer
  /** The KDC of the second realm; Kerby cannot run two of them in one process. */
  let pond: Peer
  let ports: number[]
  let options: KerberosOptions
  let contexts = 0

  const config = (extra: string[] = [], realms = ports) => [
    '[libdefaults]', 'default_realm = QUACK.TEST', 'dns_lookup_kdc = false', 'dns_lookup_realm = false', 'dns_canonicalize_hostname = false', ...extra,
    '[realms]', `QUACK.TEST = {`, ` kdc = 127.0.0.1:${realms[0]}`, '}', 'POND.TEST = {', ` kdc = 127.0.0.1:${realms[1]}`, '}',
    '[domain_realm]', '.quack.test = QUACK.TEST', '.pond.test = POND.TEST',
  ]
  /** Lets the JDK accept the tokens of an initiator until both sides are done. */
  async function logIn(service: string, o: KerberosOptions = options, keytab = 'quack.keytab') {
    const initiator = await createInitiator(service, o)
    const context = `c${contexts++}`
    let token = initiator.step()
    let done = 'false'
    for (let i = 0; token && i < 5; i++) {
      const [reply, established] = await peer.run('accept', context, file(keytab), token.toString('base64'))
      done = established!
      token = reply === '-' ? undefined : initiator.step(Buffer.from(reply!, 'base64'))
    }
    expect(done).toBe('true')
    expect(initiator.established).toBe(true)
    return { initiator, context }
  }

  beforeAll(async () => {
    [peer, pond] = await Promise.all([startPeer(folder), startPeer(folder)])
    ports = [await freePort(), await freePort()]
    for (const [kdc, realm, port, host] of [[peer, 'QUACK.TEST', ports[0], 'files.quack.test'], [pond, 'POND.TEST', ports[1], 'files.pond.test']] as const) {
      await kdc.run('kdc', realm, String(port), file(realm), 'both')
      await kdc.run('principal', realm, 'krbtgt/POND.TEST@QUACK.TEST', 'shared-by-both')
      for (const name of [`host/${host}`, `HTTP/${host}`, `HTTP/${realm === 'POND.TEST' ? 'pond' : 'quack'}.elsewhere.test`]) {
        await kdc.run('principal', realm, `${name}@${realm}`, `key-of-${name}`)
        await kdc.run('keytab', realm, `${name}@${realm}`, file(realm === 'QUACK.TEST' ? 'quack.keytab' : 'pond.keytab'))
      }
    }
    await peer.run('principal', 'QUACK.TEST', 'duck@QUACK.TEST', password)
    await peer.run('kinit', 'QUACK.TEST', 'duck@QUACK.TEST', password, file('cache'))
    const environment = testEnvironment(folder, config())
    options = { log, environment }
    await peer.run('configure', environment.variables!.KRB5_CONFIG!)
    await peer.run('service', file('quack.keytab'))
    await peer.run('service', file('pond.keytab'))
  }, 60_000)
  afterAll(async () => {
    await Promise.all([peer?.close(), pond?.close()])
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  })

  it('finds the ticket', async () => {
    expect(await ticketStatus('host@files.quack.test', options)).toEqual({ usable: true, user: 'duck@QUACK.TEST' })
  })

  it('logs in with mutual authentication and signs data', async () => {
    const { initiator, context } = await logIn('host@files.quack.test')
    expect(initiator.user).toBe('duck@QUACK.TEST')
    expect(initiator.service).toBe('host/files.quack.test@QUACK.TEST')
    expect(await peer.run('peer', context)).toEqual(['duck@QUACK.TEST', 'host/files.quack.test@QUACK.TEST', 'mutual,integrity'])
    for (const data of ['session and user', '', 'x'.repeat(100_000)].map(t => Buffer.from(t))) await peer.run('verify', context, initiator.mic(data).toString('base64'), data.toString('base64') || '-')
    await expect(peer.run('verify', context, initiator.mic(Buffer.from('a')).toString('base64'), Buffer.from('b').toString('base64'))).rejects.toThrow(/verify|checksum|MIC/i)
  })

  it('logs in with SPNEGO', async () => {
    const { initiator, context } = await logIn('HTTP@files.quack.test', { ...options, spnego: true })
    expect(initiator.service).toBe('HTTP/files.quack.test@QUACK.TEST')
    expect((await peer.run('peer', context))[0]).toBe('duck@QUACK.TEST')
  })

  it('logs in to a service of another realm', async () => {
    const { initiator, context } = await logIn('host@files.pond.test', options, 'pond.keytab')
    expect(initiator.service).toBe('host/files.pond.test@POND.TEST')
    expect((await peer.run('peer', context))[0]).toBe('duck@QUACK.TEST')
  })
  it('uses the realm of the bookmark', async () => {
    await expect(createInitiator('HTTP@pond.elsewhere.test', options)).rejects.toMatchObject({ code: 'login-failure', message: 'The Kerberos server does not know the service HTTP/pond.elsewhere.test@QUACK.TEST' })
    const { initiator } = await logIn('HTTP@pond.elsewhere.test', { ...options, realm: 'POND.TEST' }, 'pond.keytab')
    expect(initiator.service).toBe('HTTP/pond.elsewhere.test@POND.TEST')
  })
  it('guesses the realm from the domain', async () => {
    const environment = testEnvironment(folder, config().filter(l => !l.startsWith('.pond')))
    const { initiator } = await logIn('HTTP@files.pond.test', { log, environment }, 'pond.keytab')
    expect(initiator.service).toBe('HTTP/files.pond.test@POND.TEST')
  })

  it('delegates only when asked to', async () => {
    const { context } = await logIn('host@files.quack.test', { ...options, delegate: true })
    expect((await peer.run('peer', context))[2]).toBe('mutual,integrity,delegated')
    // The service gets a ticket for another service with the forwarded one.
    const [user, token] = await peer.run('delegate', context, 'HTTP@files.quack.test')
    expect(user).toBe('duck@QUACK.TEST')
    expect((await peer.run('accept', 'delegated', file('quack.keytab'), token!))[1]).toBe('true')
    expect((await peer.run('peer', 'delegated')).slice(0, 2)).toEqual(['duck@QUACK.TEST', 'HTTP/files.quack.test@QUACK.TEST'])
  })

  it.each([['udp', []], ['tcp', []], ['', ['udp_preference_limit = 1']]])('reaches the KDC over %s %j', async (transport, extra) => {
    const environment = testEnvironment(folder, config(extra).map(l => transport ? l.replace('kdc = 127', `kdc = ${transport}/127`) : l), { KRB5CCNAME: await kinit() })
    await logIn('host@files.quack.test', { log, environment })
  })
  it.each([['aes128-cts-hmac-sha1-96'], ['aes256-cts-hmac-sha1-96']])('logs in with %s', async type => {
    const environment = testEnvironment(folder, config([`permitted_enctypes = ${type}`]), { KRB5CCNAME: await kinit() })
    const { initiator, context } = await logIn('host@files.quack.test', { log, environment })
    await peer.run('verify', context, initiator.mic(Buffer.from('a')).toString('base64'), Buffer.from('a').toString('base64'))
  })

  it.runIf(existsSync(join(dirname(java ?? ''), 'kinit.exe')))('reads the cache of the kinit in the JDK', async () => {
    const cache = file('cache-of-java')
    execFileSync(join(dirname(java!), 'kinit.exe'), [`-J-Djava.security.krb5.conf=${options.environment!.variables!.KRB5_CONFIG}`, `-J-Duser.home=${folder}`, '-f', '-c', cache, 'duck@QUACK.TEST', password], { stdio: 'pipe', cwd: folder })
    const data = readFileSync(cache)
    expect(data.readUInt16BE(0)).toBe(0x0503)
    const environment = testEnvironment(folder, config(), { KRB5CCNAME: `FILE:${cache}` })
    expect(await ticketStatus('host@files.quack.test', { log, environment })).toEqual({ usable: true, user: 'duck@QUACK.TEST' })
    // Kerby compares the type of the user name, which is only a hint (RFC 4120, section 6.2), and the JDK stores another one than it
    // has sent. Its own client fails with this cache as well.
    await expect(createInitiator('host@files.quack.test', { log, environment })).rejects.toMatchObject({ status: 36 })
    const type = data.indexOf(Buffer.from([0, 0, 0, 1, 0, 0, 0, 1]))
    data.writeUInt32BE(0, type)
    writeFileSync(cache, data)
    await logIn('host@files.quack.test', { log, environment })
    expect(readFileSync(cache)).toEqual(data)
  })

  it('corrects a wrong clock with the time of the KDC', async () => {
    const environment = { ...testEnvironment(folder, config(), { KRB5CCNAME: await kinit() }), now: () => Date.now() - 3_600_000 }
    await logIn('host@files.quack.test', { log, environment })
  })
  it('never uses a request twice', async () => {
    const logins = await Promise.all(Array.from({ length: 20 }, () => createInitiator('host@files.quack.test', options)))
    const tokens = logins.map(i => i.step()!.toString('base64'))
    for (const [i, token] of tokens.entries()) expect((await peer.run('accept', `replay${i}`, file('quack.keytab'), token))[1]).toBe('true')
    await expect(peer.run('accept', 'replayed', file('quack.keytab'), tokens[0]!)).rejects.toThrow(/replay/i)
  })

  it('notices a service that cannot read the ticket', async () => {
    const initiator = await createInitiator('host@files.quack.test', options)
    const token = initiator.step()!
    // The JDK has no key for this service.
    await expect(peer.run('accept', 'foreign', file('pond.keytab'), token.toString('base64'))).rejects.toThrow()
    // An answer to somebody else is not accepted as proof.
    const other = await createInitiator('host@files.quack.test', options)
    const [reply] = await peer.run('accept', 'other', file('quack.keytab'), other.step()!.toString('base64'))
    expect(() => initiator.step(Buffer.from(reply!, 'base64'))).toThrow(/another request/)
    expect(initiator.established).toBe(false)
    expect(() => initiator.mic(Buffer.from('a'))).toThrow('The Kerberos login is not complete')
  })

  it('explains why the KDC does not issue a ticket', async () => {
    await expect(createInitiator('host@unknown.quack.test', options)).rejects.toMatchObject({ code: 'login-failure', message: 'The Kerberos server does not know the service host/unknown.quack.test@QUACK.TEST' })
    const environment = testEnvironment(folder, config([], [await freePort(), ports[1]!]), { KRB5CCNAME: await kinit() })
    await expect(createInitiator('host@files.quack.test', { log, environment })).rejects.toMatchObject({ code: 'connection-refused', message: expect.stringContaining('The Kerberos server of the realm QUACK.TEST does not answer') as string })
  })

  /** A new ticket, for which no service tickets are known yet. */
  async function kinit(): Promise<string> {
    const cache = file(`cache${contexts++}`)
    await peer.run('kinit', 'QUACK.TEST', 'duck@QUACK.TEST', password, cache)
    return cache
  }
})
