import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { descriptors } from '../../../src/protocols/swift/descriptor.ts'
import { SwiftMock } from './server.ts'
import { collect, create, DEMO, open, volume } from './support.ts'

let mock: SwiftMock
beforeEach(async () => { mock = await SwiftMock.start(['RegionOne', 'RegionTwo']) })
afterEach(async () => { expect(mock.violations).toEqual([]); await mock.stop() })
const auth = () => mock.identityLog.at(-1)!.body?.auth

describe('Keystone v3', () => {
  it('scopes to a project of the default domain', async () => {
    const { session } = await open(mock)
    expect(auth()).toEqual({
      identity: { methods: ['password'], password: { user: { name: 'alice', domain: { id: 'default' }, password: 'secret' } } },
      scope: { project: { name: 'demo', domain: { id: 'default' } } },
    })
    await session.close()
  })
  it('understands project:domain:user, project ids and the documented context paths', async () => {
    for (const [context, username, password] of [['/v3/tokens', 'web:corp:carol', 'pässword'], ['v3', 'b0b00000000000000000000000000002:alice', 'secret'], ['/v3/auth/tokens', 'web:d0100000000000000000000000000001:carol', 'pässword']] as const) {
      const { session } = await open(mock, { context, credentials: { username, password } })
      expect(session.connected).toBe(true)
      await session.close()
    }
    expect(auth().scope).toEqual({ project: { name: 'web', domain: { id: 'd0100000000000000000000000000001' } } })
  })
  it('accepts application credentials by id and by name', async () => {
    for (const username of ['c4ed0000000000000000000000000001', 'application_credential:c4ed0000000000000000000000000001', 'application_credential:ci:default:alice']) {
      const { session, context } = await open(mock, { credentials: { username, password: 's3cr3t' } })
      expect(auth()).toMatchObject({ identity: { methods: ['application_credential'], application_credential: { secret: 's3cr3t' } } })
      expect(auth().scope).toBeUndefined()
      expect(context.prompts).toEqual([])
      await session.close()
    }
  })
  it('asks for the project and saves it with the user name', async () => {
    const { session, context } = await open(mock, { credentials: { username: 'alice', password: 'secret' }, answers: [{ username: 'b0b00000000000000000000000000002' }] })
    expect(context.prompts).toMatchObject([{ title: 'Provide additional login credentials', fields: { username: { choices: [{ label: 'demo' }, { label: 'other' }] } } }])
    expect(auth()).toEqual({ identity: { methods: ['token'], token: { id: expect.any(String) } }, scope: { project: { id: 'b0b00000000000000000000000000002' } } })
    expect(context.saved).toMatchObject([{ username: 'other:alice', password: 'secret' }])
    await session.close()
  })
  it('does not ask when there is only one project or a default one', async () => {
    mock.users[0]!.projects.pop()
    const single = await open(mock, { credentials: { username: 'alice', password: 'secret' } })
    expect(single.context.prompts).toEqual([])
    mock.users[0]!.projects.push({ id: 'b0b00000000000000000000000000002', name: 'other', domain: 'default' })
    mock.users[0]!.defaultProject = 'b0b00000000000000000000000000002'
    const preset = await open(mock, { credentials: { username: 'alice', password: 'secret' } })
    expect(preset.context.prompts).toEqual([])
    await single.session.close(); await preset.session.close()
  })
  it('prompts again after a rejected password and reports the reason', async () => {
    const { session, context } = await open(mock, { credentials: { username: 'demo:alice', password: 'wrong' }, answers: [DEMO] })
    expect(context.prompts).toMatchObject([{ reason: 'The request you have made requires authentication.', fields: { username: { value: 'demo:alice' }, password: { secret: true } } }])
    await session.close()
    await expect(open(mock, { credentials: { username: 'demo:alice', password: 'wrong' } })).rejects.toMatchObject({ code: 'login-canceled' })
  })
})

describe('other identity services', () => {
  it('logs in with Keystone v2.0 by tenant name, tenant id and with a prompt', async () => {
    const names = await open(mock, { context: '/v2.0/tokens' })
    expect(auth()).toEqual({ passwordCredentials: { username: 'alice', password: 'secret' }, tenantName: 'demo' })
    const ids = await open(mock, { context: '/v2.0/tokens', credentials: { username: 'b0b00000000000000000000000000001:alice', password: 'secret' } })
    expect(auth()).toMatchObject({ tenantId: 'b0b00000000000000000000000000001' })
    const asked = await open(mock, { context: '/v2.0/tokens', credentials: { username: 'alice', password: 'secret' }, answers: [{ username: 'b0b00000000000000000000000000001' }] })
    expect(asked.context.saved).toMatchObject([{ username: 'demo:alice' }])
    for (const { session } of [names, ids, asked]) await session.close()
  })
  it('logs in with version 1 authentication', async () => {
    const { session, context } = await open(mock, { context: '/auth/v1.0', credentials: { username: 'test:tester', password: 'testing' } })
    expect(session.features.location).toBeUndefined()
    expect(JSON.stringify(context.lines)).not.toContain('testing')
    await session.close()
    await expect(open(mock, { context: '/auth/v1.0', credentials: { username: 'test:tester', password: 'x' }, answers: [] })).rejects.toMatchObject({ code: 'login-canceled' })
  })
  it('sends an API key to Rackspace', async () => {
    const { session } = await open(mock, { vendor: 'rackspace', credentials: { username: 'racker', password: 'a00f6f6e4b1c4b0f8a7f0c1d2e3f4a5b' } })
    expect(auth()).toEqual({ 'RAX-KSKEY:apiKeyCredentials': { username: 'racker', apiKey: 'a00f6f6e4b1c4b0f8a7f0c1d2e3f4a5b' } })
    expect(session.features.cdn?.name).toBe('Akamai')
    await session.close()
    const failed = create(mock, { vendor: 'rackspaceuk', credentials: { username: 'racker', password: 'nope' } })
    await expect(failed.session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(failed.context.prompts[0]!.reason).toBe('Unable to authenticate user with credentials provided.')
  })
  it('sends an API key to Rackspace from a plain bookmark, too', async () => {
    const { session, context } = await open(mock, { context: undefined, host: { hostname: 'lon.auth.api.rackspacecloud.com' }, credentials: { username: 'racker', password: 'a00f6f6e4b1c4b0f8a7f0c1d2e3f4a5b' } })
    expect(auth()).toEqual({ 'RAX-KSKEY:apiKeyCredentials': { username: 'racker', apiKey: 'a00f6f6e4b1c4b0f8a7f0c1d2e3f4a5b' } })
    expect(context.prompts).toEqual([])
    await session.close()
  })
  it('creates containers in the default region of a Rackspace account', async () => {
    mock.defaultRegion = 'RegionTwo'
    const { session } = await open(mock, { vendor: 'rackspace', credentials: { username: 'racker', password: 'a00f6f6e4b1c4b0f8a7f0c1d2e3f4a5b' } })
    expect(session.features.location!.defaultRegion).toBe('RegionTwo')
    await session.features.mkdir!(volume('/new'))
    expect(mock.region('RegionTwo').containers.has('new')).toBe(true)
    await session.close()
  })
  it('offers the documented regions of Rackspace', () => {
    expect(descriptors.map(d => [d.vendor, d.regions])).toEqual([[undefined, undefined], ['rackspace', ['DFW', 'ORD', 'IAD', 'HKG', 'SYD']], ['rackspaceuk', ['LON']]])
  })
  it('discovers the service without a context and without sending credentials', async () => {
    const v3 = await open(mock, { context: undefined })
    expect(mock.identityLog.map(l => l.path)).toEqual(['GET /v3', 'POST /v3/auth/tokens'])
    mock.identityVersions = ['v2.0']
    const v2 = await open(mock, { context: undefined })
    expect(mock.identityLog.at(-1)!.path).toBe('POST /v2.0/tokens')
    mock.identityVersions = []
    const v1 = await open(mock, { context: undefined, credentials: { username: 'test:tester', password: 'testing' } })
    expect(mock.identityLog.at(-1)!.path).toBe('GET /auth/v1.0')
    for (const { session } of [v3, v2, v1]) await session.close()
  })
  // The example of https://docs.openstack.org/api-ref/identity/v3/#show-v3-api-details has the media types before the id.
  it('recognises the version document whatever the order of its fields', async () => {
    mock.versionDocument = id => ({ version: { status: 'stable', updated: '2013-03-06T00:00:00Z', 'media-types': [{ base: 'application/json', type: 'application/vnd.openstack.identity-v3+json' }], id, links: [] } })
    const { session } = await open(mock, { context: undefined })
    expect(mock.identityLog.at(-1)!.path).toBe('POST /v3/auth/tokens')
    await session.close()
  })
})

describe('passwords over plain HTTP', () => {
  const question = () => `The password for ${new URL(mock.identityUrl).host} will be sent without encryption. Do you want to continue?`
  const secrets = () => mock.identityLog.filter(l => l.path !== 'GET /v3')

  it('are only sent when the user agrees', async () => {
    const refused = create(mock, { context: undefined, confirm: false })
    await expect(refused.session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(refused.context.confirms).toEqual([question()])
    expect(secrets()).toEqual([])
    // The refusal is not remembered.
    const { session, context } = await open(mock)
    expect(context.confirms).toEqual([question()])
    await session.close()
  })
  it('are asked about once for all connections, and not again for a new token or a second password', async () => {
    const sessions = [1, 2, 3].map(() => create(mock, { credentials: { username: 'demo:alice', password: 'wrong' }, answers: [DEMO] }))
    const asked: Parameters<typeof sessions[0]['context']['login']['confirm']>[] = []
    for (const { context } of sessions) context.login.confirm = async (...question) => { asked.push(question); await new Promise(r => setTimeout(r, 20)); return true }
    await Promise.all(sessions.map(s => s.session.connect()))
    mock.addContainer('c'); mock.expireTokens()
    await sessions[0]!.session.features.stat(volume('/c'))
    const later = await open(mock)
    expect(later.context.confirms).toEqual([])
    expect(asked).toEqual([['Unsecured connection', question(), { ok: 'Continue Unencrypted', cancel: 'Disconnect', suppressKey: 'connection.unsecure.127.0.0.1' }]])
    for (const { session } of [...sessions, later]) await session.close()
  })
  it('are sent without a question when the warning is off or the connection is secure', async () => {
    for (const o of [{ options: { 'connection.unsecure.warning': 'false' } }, { secure: true }]) {
      const { session, context } = await open(mock, { ...o, confirm: false })
      expect(context.confirms).toEqual([])
      await session.close()
    }
  })
  it('do not wait for an answer after a cancellation, and a late refusal does not count for the next connection', async () => {
    const { session, context } = create(mock), abort = new AbortController()
    let answer = (_: boolean) => {}
    const shown = new Promise<void>(open => { context.login.confirm = () => new Promise(resolve => { answer = resolve; open() }) })
    const connecting = session.connect(abort.signal)
    await shown
    abort.abort()
    await expect(connecting).rejects.toMatchObject({ code: 'canceled' })
    answer(false)
    await new Promise(r => setTimeout(r))
    const next = await open(mock)
    expect(next.context.confirms).toEqual([question()])
    await next.session.close()
  })
})

describe('regions', () => {
  it('merges the containers of all regions and creates new ones in the chosen region', async () => {
    mock.addContainer('one'); mock.addContainer('two', 'RegionTwo'); mock.addContainer('both'); mock.addContainer('both', 'RegionTwo')
    mock.addObject('both', 'here.txt', 'first'); mock.addObject('both', 'there.txt', 'second', {}, 'RegionTwo')
    const { session } = await open(mock)
    const f = session.features
    const items = await collect(f.list({ path: '/', type: 'directory' }))
    expect(items.map(i => [i.name, i.region, i.type])).toEqual([['both', 'RegionOne', 'volume'], ['one', 'RegionOne', 'volume'], ['both', 'RegionTwo', 'volume'], ['two', 'RegionTwo', 'volume']])
    // Containers with the same name stay apart, because their items carry the region.
    const [there] = await collect(f.list(items[2]!))
    expect(there).toMatchObject({ name: 'there.txt', region: 'RegionTwo' })
    expect((await readAll(await f.read(there!))).toString()).toBe('second')
    expect(f.location!.options()).toEqual([{ id: 'RegionOne', label: 'RegionOne' }, { id: 'RegionTwo', label: 'RegionTwo' }])
    await f.mkdir!(volume('/three'), { region: 'RegionTwo' })
    expect(mock.region('RegionTwo').containers.has('three')).toBe(true)
    expect(await f.location!.get(volume('/three'))).toBe('RegionTwo')
    await expect(f.mkdir!(volume('/four'), { region: 'Nowhere' })).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(f.copy!.supported(file('/one/a'), file('/two/a'))).toBe(false)
    expect(f.copy!.supported(file('/one/a'), file('/both/a'))).toBe(true)
    await session.close()
  })
  it('never guesses which of several containers with the same name is to be changed', async () => {
    for (const region of ['RegionOne', 'RegionTwo']) { mock.addContainer('both', region); mock.addObject('both', 'a.txt', region, {}, region) }
    for (const listed of [false, true]) {
      const { session } = await open(mock)
      const f = session.features, second = { region: 'RegionTwo' }, [a, b] = [file('/both/a.txt'), file('/both/b.txt')]
      if (listed) await collect(f.list({ path: '/', type: 'directory' }))
      const refused = { code: 'invalid-argument', message: expect.stringContaining('RegionOne, RegionTwo') }
      await expect(f.write!(a, bufferStream('x'), { size: 1 })).rejects.toMatchObject(refused)
      await expect(f.delete!.run([a])).rejects.toMatchObject(refused)
      await expect(f.delete!.run([volume('/both')])).rejects.toMatchObject(refused)
      await expect(f.mkdir!({ path: '/both/dir', type: 'directory' })).rejects.toMatchObject(refused)
      await expect(f.metadata!.set(a, {})).rejects.toMatchObject(refused)
      await expect(f.acl!.set(volume('/both'), { entries: [] })).rejects.toMatchObject(refused)
      // The region of the source also holds for a new name in the same container.
      expect(f.move!.supported({ ...a, ...second }, b)).toBe(true)
      expect(await f.move!.run({ ...a, ...second }, b)).toMatchObject(second)
      await f.move!.run({ ...b, ...second }, a)
      for (const region of ['RegionOne', 'RegionTwo']) expect([mock.keys('both', region), (await readAll(await f.read({ ...a, region }))).toString()]).toEqual([['a.txt'], region])
      await session.close()
    }
  })
  it('finds the region of a container that was not listed before', async () => {
    mock.addContainer('two', 'RegionTwo'); mock.addObject('two', 'a.txt', 'found', {}, 'RegionTwo')
    const { session } = await open(mock)
    expect((await readAll(await session.features.read(file('/two/a.txt')))).toString()).toBe('found')
    await expect(session.features.stat(file('/nowhere/a.txt'))).rejects.toMatchObject({ code: 'not-found', path: '/nowhere/a.txt' })
    await session.close()
  })
  it('is limited to the region of the bookmark', async () => {
    mock.addContainer('one'); mock.addContainer('two', 'RegionTwo')
    const { session } = await open(mock, { host: { region: 'regiontwo' } })
    expect((await collect(session.features.list({ path: '/', type: 'directory' }))).map(i => i.name)).toEqual(['two'])
    await session.close()
    await expect(open(mock, { host: { region: 'mars' } })).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('RegionOne, RegionTwo') })
  })
  it('skips regions that refuse the account, but not those that are down', async () => {
    mock.addContainer('one')
    const { session } = await open(mock)
    mock.fail = (_, region) => region.name === 'RegionTwo' ? 403 : undefined
    expect((await collect(session.features.list({ path: '/', type: 'directory' }))).map(i => i.name)).toEqual(['one'])
    mock.fail = (_, region) => region.name === 'RegionTwo' ? 503 : undefined
    await expect(collect(session.features.list({ path: '/', type: 'directory' }))).rejects.toMatchObject({ code: 'retriable' })
    await session.close()
  })
})

describe('tokens', () => {
  it('are renewed once for parallel requests after a rejection', async () => {
    mock.addContainer('c'); mock.addObject('c', 'a.txt', 'a')
    const { session, context } = await open(mock)
    mock.expireTokens()
    const logins = mock.identityLog.length
    const items = await Promise.all(Array.from({ length: 6 }, () => session.features.stat(file('/c/a.txt'))))
    expect(items).toHaveLength(6)
    expect(mock.identityLog.length).toBe(logins + 1)
    expect(context.prompts).toEqual([])
    for (const token of mock.tokens.keys()) expect(JSON.stringify(context.lines)).not.toContain(token)
    await session.close()
  })
  it('are renewed before the content of a large upload is sent', async () => {
    mock.addContainer('c')
    const { session } = await open(mock)
    mock.expireTokens()
    const data = Buffer.alloc(2 * 1024 ** 2, 7)
    await session.features.write!(file('/c/big.bin'), bufferStream(data), { size: data.length })
    expect(mock.container('c').objects.get('big.bin')!.data.equals(data)).toBe(true)
    // Small uploads are not held back; the caller repeats them with the new token.
    mock.expireTokens()
    await expect(session.features.write!(file('/c/small.txt'), bufferStream('small'), { size: 5 })).rejects.toMatchObject({ code: 'expired-token', retriable: true })
    await session.features.write!(file('/c/small.txt'), bufferStream('small'), { size: 5 })
    await session.close()
  })
  it('lead to an access error when the server keeps rejecting them', async () => {
    mock.addContainer('c')
    const { session } = await open(mock)
    const issue = mock.identityLog.length
    mock.tokenLifetime = -1000
    mock.expireTokens()
    await expect(session.features.stat(file('/c/a.txt'))).rejects.toMatchObject({ code: 'access-denied', status: 401 })
    expect(mock.identityLog.length).toBeLessThanOrEqual(issue + 2)
    await session.close()
  })
  it('are not sent over an unencrypted connection without consent', async () => {
    mock.storageAddress = url => url.replace('127.0.0.1', 'localhost')
    const refused = create(mock, { secure: true, confirm: false })
    await expect(refused.session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(refused.context.confirms).toEqual([expect.stringContaining('localhost')])
    expect(mock.log).toEqual([])
    // Not to be asked about files again must not silence the question about the password.
    const { session, context } = create(mock, { secure: true })
    const keys: unknown[] = []
    context.login.confirm = async (_title, _message, options) => { keys.push(options?.suppressKey); return false }
    await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(keys).toEqual(['connection.unsecure.127.0.0.1/storage'])
    const accepted = await open(mock, { secure: true, confirm: true })
    expect(accepted.context.confirms).toHaveLength(1)
    await accepted.session.close()
  })
  it('use TLS for storage behind the same proxy as the identity service', async () => {
    const { session, context } = await open(mock, { secure: true })
    expect(context.confirms).toEqual([])
    const [url] = await session.features.urls!({ path: '/c/a b.txt', type: 'file', name: 'a b.txt', region: 'RegionOne', attributes: {} })
    expect(url).toMatchObject({ kind: 'provider', label: 'HTTPS URL', url: `${mock.identityUrl.replace('http:', 'https:')}/v1/AUTH_test/c/a%20b.txt` })
    await session.close()
  })
  it('are not sent to other servers after a redirect', async () => {
    mock.addContainer('c')
    const { session } = await open(mock)
    let leaked: unknown = 'not asked'
    mock.redirect = await mock.listen(async (req, res) => { leaked = req.headers['x-auth-token']; res.writeHead(404).end() }) + '/'
    await expect(session.features.stat({ ...file('/c/a.txt'), region: 'RegionOne' })).rejects.toMatchObject({ code: 'not-found' })
    expect(leaked).toBeUndefined()
    await session.close()
  })
})
