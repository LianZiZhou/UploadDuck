import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { protocol } from '../../../src/protocols/eue/index.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { conformance, file } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { missing, startServer } from '../freenet/server.ts'
import type { TestServer } from '../freenet/server.ts'

const login = { username: 'user@gmx.de', password: 'application-password' }

it('offers the addresses of the help pages', () => {
  expect(protocol.descriptors.map(d => [d.id, d.vendor, d.defaultHostname])).toEqual([
    ['eue', undefined, 'webdav.mc.gmx.net'],
    ['eue', 'gmx.com', 'storage-file-eu.gmx.com'],
    ['eue', 'web.de', 'webdav.smartdrive.web.de'],
    ['eue', 'mail.com', 'storage-file-us.mail.com'],
  ])
  expect(protocol.descriptors.every(d => d.secure && !d.hostnameConfigurable && d.context === undefined)).toBe(true)
})

describe.skipIf(missing)(`GMX, WEB.DE and mail.com${missing ? ` (${missing})` : ''}`, () => {
  let server: TestServer
  const create = (password = login.password, vendor?: string) => {
    const descriptor = protocol.descriptors.find(d => d.vendor === vendor)!
    const context = createTestContext({ credentials: { ...login, password } })
    return { context, session: protocol.createSession(testHost(descriptor, { port: server.port, ...(vendor && { vendor }) }), descriptor, context) }
  }
  beforeAll(async () => { server = await startServer({ mount: '/', user: login.username, password: login.password }) }, 60_000)
  afterAll(() => server?.stop())

  conformance('eue', { connect: async () => { const { session } = create(); await session.connect(); return session } })

  it('uploads without locks although the server offers them', async () => {
    const { session } = create(undefined, 'web.de')
    await session.connect()
    expect(session.features.lock).toBeUndefined()
    await session.features.write!(file('/unlocked.txt'), bufferStream('text'), { size: 4 })
    expect(server.requests.some(r => r.method === 'LOCK')).toBe(false)
    await session.close()
  })

  it('explains that an application-specific password is needed', async () => {
    const { session, context } = create('account password', 'mail.com')
    await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(context.prompts[0]!.reason).toMatch(/mail\.com requires an application-specific password/)
    expect(session.connected).toBe(false)
  })
})
