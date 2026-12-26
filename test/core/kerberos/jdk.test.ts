import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SUPPORTED } from '../../../src/core/kerberos/enctypes.ts'
import { createInitiator } from '../../../src/core/kerberos/index.ts'
import { createTestContext } from '../../support/context.ts'
import { cacheFile, issueTicket, keytabFile, newKey } from './kdc.ts'
import { peerInstalled, startPeer, temporaryFolder, testEnvironment } from './peer.ts'
import type { Peer } from './peer.ts'

/** Tickets in the cache for services of the JDK; no KDC is involved. */
describe.skipIf(!peerInstalled)('GSS-API of the JDK', { timeout: 60_000 }, () => {
  const folder = temporaryFolder()
  const { log } = createTestContext()
  const client = { type: 1, realm: 'QUACK.TEST', name: ['duck'] }
  const endTime = Math.floor(Date.now() / 1000) + 3600
  const services = SUPPORTED.map(type => ({ type, host: `type${type}.quack.test`, key: newKey(type) }))
  const environment = testEnvironment(folder, ['[libdefaults]', 'default_realm = QUACK.TEST', 'dns_lookup_kdc = false', 'permitted_enctypes = aes256-cts-hmac-sha1-96 aes128-cts-hmac-sha1-96 aes256-cts-hmac-sha384-192 aes128-cts-hmac-sha256-128'])
  const keytab = join(folder, 'keytab')
  const peers: Record<string, Peer> = {}

  beforeAll(async () => {
    const principal = (host: string) => ({ type: 1, realm: 'QUACK.TEST', name: ['host', host] })
    writeFileSync(keytab, keytabFile(services.map(s => ({ principal: principal(s.host), key: s.key }))))
    writeFileSync(join(folder, 'cache'), cacheFile(client, services.map(s => {
      const key = newKey(s.type)
      return { client, server: principal(s.host), key, endTime, ticket: issueTicket(s.key, principal(s.host), client, key, endTime) }
    })))
    // The second one signs with a key of its own.
    for (const [name, properties] of [['ticket key', []], ['own key', ['-Dsun.security.krb5.acceptor.subkey=true']]] as const) {
      const peer = peers[name] = await startPeer(folder, properties)
      await peer.run('configure', environment.variables!.KRB5_CONFIG!)
      await peer.run('service', keytab)
    }
  }, 60_000)
  afterAll(async () => {
    await Promise.all(Object.values(peers).map(p => p.close()))
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  })

  for (const { type, host } of services) for (const mode of ['ticket key', 'own key']) for (const spnego of [false, true]) {
    it(`logs in with encryption type ${type}, ${mode}${spnego ? ', SPNEGO' : ''}`, async () => {
      const peer = peers[mode]!
      const initiator = await createInitiator(`host@${host}`, { log, environment, spnego })
      const context = `c${type}${spnego}`
      const [reply, established] = await peer.run('accept', context, keytab, initiator.step()!.toString('base64'))
      expect(established).toBe('true')
      expect(initiator.established).toBe(false)
      expect(initiator.step(Buffer.from(reply!, 'base64'))).toBeUndefined()
      expect(initiator.established).toBe(true)
      for (let i = 0; i < 3; i++) {
        const data = randomBytes(100 + i)
        await peer.run('verify', context, initiator.mic(data).toString('base64'), data.toString('base64'))
      }
    })
  }

  it('reports the reason of the service', async () => {
    const key = newKey(18), server = { type: 1, realm: 'QUACK.TEST', name: ['host', 'type18.quack.test'] }
    const cache = join(folder, 'wrong-key')
    writeFileSync(cache, cacheFile(client, [{ client, server, key, endTime, ticket: issueTicket(newKey(18), server, client, key, endTime) }]))
    const initiator = await createInitiator('host@type18.quack.test', { log, environment: { ...environment, variables: { ...environment.variables, KRB5CCNAME: cache } } })
    await expect(peers['ticket key']!.run('accept', 'wrong', keytab, initiator.step()!.toString('base64'))).rejects.toThrow(/checksum|integrity/i)
  })
})
