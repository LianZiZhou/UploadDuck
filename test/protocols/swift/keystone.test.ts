import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Host, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/swift/index.ts'
import { descriptors } from '../../../src/protocols/swift/descriptor.ts'
import { file } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { keystonePython, keystoneToken, startKeystone } from './real.ts'
import { SwiftMock } from './server.ts'
import { collect, volume } from './support.ts'

describe.skipIf(!keystonePython)('OpenStack Keystone', () => {
  let keystone: Awaited<ReturnType<typeof startKeystone>>, storage: SwiftMock
  const ids: Record<string, string> = {}
  const containers = async (s: Session) => (await collect(s.features.list({ path: '/', type: 'directory' }))).map(i => [i.name, i.region])
  beforeAll(async () => {
    keystone = await startKeystone()
    storage = await SwiftMock.start(['RegionOne', 'RegionTwo'], true)
    storage.acceptToken = token => token.startsWith('gAAAA')
    storage.addContainer('one'); storage.addContainer('two', 'RegionTwo')
    const { api } = keystone
    const role = await api('POST', '/roles', { role: { name: 'uploader' } }), corp = await api('POST', '/domains', { domain: { name: 'Corp Ltd' } })
    const project = async (name: string, domain_id: string) => { ids[name] = (await api('POST', '/projects', { project: { name, domain_id } })).id }
    await project('demo', 'default'); await project('other', 'default'); await project('web', corp.id)
    const user = async (name: string, password: string, domain_id: string, projects: string[], extra = {}) => {
      ids[name] = (await api('POST', '/users', { user: { name, password, domain_id, ...extra } })).id
      for (const p of projects) await api('PUT', `/projects/${ids[p]}/users/${ids[name]}/roles/${role.id}`)
    }
    await user('alice', 'secret', 'default', ['demo', 'other']); await user('bob', 'pässwörd', 'default', ['demo'])
    await user('carol', 'secret', corp.id, ['web']); await user('dave', 'secret', 'default', ['demo', 'other'], { default_project_id: ids.other }); await user('eve', 'secret', 'default', [])
    const service = await api('POST', '/services', { service: { type: 'object-store', name: 'swift' } })
    for (const region of storage.regions.values()) {
      if (region.name !== 'RegionOne') await api('POST', '/regions', { region: { id: region.name } })
      for (const kind of ['internal', 'admin', 'public']) await api('POST', '/endpoints', { endpoint: { service_id: service.id, region_id: region.name, interface: kind, url: kind === 'public' ? region.url : `http://${kind}.invalid/v1` } })
    }
  }, 60_000)
  afterAll(async () => { await storage?.stop(); await keystone?.stop() })

  async function open(username: string, password: string, o: TestContextOptions & { host?: Partial<Host>; context?: string } = {}) {
    const address = new URL(keystone.url), descriptor = { ...descriptors[0]!, secure: false, ...(o.context && { context: o.context }) }
    const context = createTestContext({ credentials: { username, password }, ...o })
    const session = protocol.createSession(testHost(descriptor, { hostname: address.hostname, port: Number(address.port), ...o.host }), descriptor, context)
    await session.connect()
    return { session, context }
  }

  it('is discovered and gives access to the storage of all regions', async () => {
    const { session, context } = await open('demo:alice', 'secret')
    expect(await containers(session)).toEqual([['one', 'RegionOne'], ['two', 'RegionTwo']])
    await session.features.write!(file('/two/a'), bufferStream('x'), { size: 1 })
    expect((await readAll(await session.features.read(file('/two/a')))).toString()).toBe('x')
    expect(context.prompts).toEqual([])
    expect(JSON.stringify(context.lines)).not.toMatch(/gAAAA|secret/)
    await session.close()
    const single = await open('demo:alice', 'secret', { host: { region: 'RegionTwo' }, context: '/v3/tokens' })
    expect(await containers(single.session)).toEqual([['two', 'RegionTwo']])
    await single.session.close()
  })
  it('accepts every documented form of user name', async () => {
    const forms: [string, string][] = [['demo:bob', 'pässwörd'], ['demo:Default:alice', 'secret'], ['web:Corp Ltd:carol', 'secret'], [`${ids.demo}:alice`, 'secret'], [`${ids.demo}:${ids.alice}`, 'secret'], [`${ids.web}:Corp Ltd:carol`, 'secret'], ['bob', 'pässwörd'], ['dave', 'secret']]
    for (const [username, password] of forms) {
      const { session, context } = await open(username, password)
      expect(context.prompts, username).toEqual([])
      await session.close()
    }
  })
  it('asks which project is meant and goes on with it when the token is rejected', async () => {
    const { session, context } = await open('alice', 'secret', { answers: [{ username: ids.other! }] })
    expect(context.prompts).toMatchObject([{ title: 'Provide additional login credentials' }])
    expect(context.saved).toMatchObject([{ username: 'other:alice' }])
    const seen = new Set<string>()
    let old = ''
    storage.acceptToken = token => { old ||= token; seen.add(token); return token !== old }
    await session.features.stat(volume('/one'))
    expect(seen.size).toBe(2)
    storage.acceptToken = token => token.startsWith('gAAAA')
    await session.close()
  })
  it('accepts application credentials', async () => {
    const token = await keystoneToken(keystone.url, 'alice', 'secret', 'demo')
    const response = await fetch(`${keystone.url}/v3/users/${ids.alice}/application_credentials`, { method: 'POST', headers: { 'x-auth-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ application_credential: { name: 'ci', secret: 's3cr3t' } }) })
    const { application_credential: { id } } = await response.json() as { application_credential: { id: string } }
    for (const username of [id, `application_credential:${id}`, 'application_credential:ci:Default:alice', 'application_credential:ci::alice']) {
      const { session, context } = await open(username, 's3cr3t')
      expect(context.prompts, username).toEqual([])
      expect(await containers(session)).toHaveLength(2)
      await session.close()
    }
  })
  it('explains what is wrong', async () => {
    const { session, context } = await open('demo:alice', 'wrong', { answers: [{ username: 'demo:alice', password: 'secret' }] })
    expect(context.prompts[0]!.reason).toBe('The request you have made requires authentication.')
    await session.close()
    await expect(open('eve', 'secret')).rejects.toMatchObject({ code: 'access-denied', message: 'This user is not a member of any project' })
    await expect(open('demo:eve', 'secret')).rejects.toMatchObject({ code: 'login-canceled' })
    await expect(open('demo:alice', 'secret', { host: { region: 'Mars' } })).rejects.toMatchObject({ code: 'invalid-argument' })
  })
})
