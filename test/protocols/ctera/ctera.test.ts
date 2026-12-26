import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TestContextOptions } from '../../support/context.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/ctera/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { missing, startServer } from '../freenet/server.ts'
import type { TestServer } from '../freenet/server.ts'

const [descriptor] = protocol.descriptors
const login = { username: 'user', password: 'pass & word=1' }

it('uses the documented WebDAV address', () => {
  expect(descriptor).toMatchObject({ id: 'ctera', secure: true, defaultPort: 443, context: '/ServicesPortal/webdav' })
})

it.skipIf(missing)('names the host when the portal redirects the login', async () => {
  const server = await startServer({ mount: '/ServicesPortal/webdav', user: login.username, password: login.password, ctera: true, loginRedirect: 'https://idp.example/saml?RelayState=secret' })
  try {
    const context = createTestContext({ credentials: login })
    const session = protocol.createSession(testHost(descriptor!, { port: server.port }), descriptor!, context)
    await expect(session.connect()).rejects.toMatchObject({ code: 'unsupported', message: expect.stringMatching(/redirects the login to idp\.example\. .*Single sign-on is not supported/) as string })
    expect(context.prompts).toHaveLength(0)
  } finally { await server.stop() }
}, 60_000)

describe.skipIf(missing).each([[false], [true]])(`CTERA Portal${missing ? ` (${missing})` : ''}, listSnapshots only: %s`, snapshotsOnly => {
  let server: TestServer
  const open = async (options: TestContextOptions = { credentials: login }, readOnly = false) => {
    const context = createTestContext(options)
    const session = protocol.createSession(testHost(descriptor!, { port: server.port, readOnly }), descriptor!, context)
    await session.connect()
    return { session, context }
  }
  const text = async (stream: Promise<AsyncIterable<Uint8Array>>) => (await readAll(await stream)).toString()
  /** Ends all sessions of the portal, as after 30 idle minutes. */
  const expire = async () => {
    const { session } = await open()
    // The helper address of the test server needs no login.
    await (session as unknown as { send(r: object): Promise<unknown> }).send({ method: 'POST', url: '/test/expire' })
  }
  beforeAll(async () => { server = await startServer({ mount: '/ServicesPortal/webdav', user: login.username, password: login.password, ctera: true, snapshotsOnly }) }, 60_000)
  afterAll(() => server?.stop())
  afterEach(() => { vi.useRealTimers() })

  if (!snapshotsOnly) conformance('ctera', { connect: async () => (await open()).session })

  it('logs in with the form, asks again after a failure and logs out', async () => {
    const { session, context } = await open({ credentials: { ...login, password: 'wrong' }, answers: [login] })
    expect(context.prompts).toHaveLength(1)
    expect(context.prompts[0]!.reason).toMatch(/single sign-on/)
    expect(server.requests.every(r => r.headers.HTTP_AUTHORIZATION === undefined)).toBe(true)
    await session.close()
    expect(server.requests.at(-1)).toMatchObject({ method: 'POST', path: '/ServicesPortal/api/logout' })
    const transcript = context.lines.map(l => l.line).join('\n')
    expect(transcript).not.toMatch(/JSESSIONID=|word%3D1|pass & word/)
    expect(transcript).toMatch(/x-ctera-token: \*+/)
  })

  it('prompts when no password is stored', async () => {
    const { session, context } = await open({ credentials: { username: 'user' }, answers: [login] })
    expect(context.prompts[0]!.fields.username?.value).toBe('user')
    expect(context.saved).toEqual([login])
    await session.close()
  })

  it('logs in again when the portal ended the session', async () => {
    const { session, context } = await open()
    await session.features.write!(file('/expiry.txt'), bufferStream('one'), { size: 3 })
    await expire()
    const logins = () => server.requests.filter(r => r.path.endsWith('/api/login')).length
    const before = logins()
    const items = await Promise.all([listAll(session, folder('/')), listAll(session, folder('/')), session.features.stat(file('/expiry.txt'))])
    expect(items[0].map(i => i.name)).toContain('expiry.txt')
    expect(logins()).toBe(before + 1)
    expect(context.prompts).toHaveLength(0)
    await session.close()
  })

  it('repeats small uploads to an expired session and has large ones started again', async () => {
    const { session } = await open()
    await expire()
    await session.features.write!(file('/small.txt'), bufferStream('small'), { size: 5 })
    expect(await text(session.features.read(file('/small.txt')))).toBe('small')
    await expire()
    const content = 'large'.repeat(1_000_000)
    const write = () => session.features.write!(file('/large.txt'), bufferStream(content), { size: content.length })
    await expect(write()).rejects.toMatchObject({ name: 'BackendError', code: 'retriable' })
    await write()
    expect(await text(session.features.read(file('/large.txt'))) === content).toBe(true)
    await session.close()
  })

  it('renews the login before the portal ends an idle session', async () => {
    const { session } = await open()
    await expire()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 26 * 60_000 })
    await session.features.write!(file('/idle.txt'), bufferStream('idle'), { size: 4 })
    expect(await text(session.features.read(file('/idle.txt')))).toBe('idle')
    await session.close()
  })

  it('stops waiting for a renewal when canceled', async () => {
    const { session } = await open()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 26 * 60_000 })
    const controller = new AbortController()
    const stat = session.features.stat(folder('/'), { signal: controller.signal })
    controller.abort()
    await expect(stat).rejects.toMatchObject({ code: 'canceled' })
    expect(await session.features.stat(folder('/'))).toMatchObject({ type: 'directory' })
    await session.close()
  })

  it('lists, reads and restores versions', async () => {
    const { session } = await open()
    const versioning = session.features.versioning!
    await session.features.mkdir!(folder('/Ordner ü'))
    const path = '/Ordner ü/a & b.txt'
    for (const content of ['first', 'second one', 'third']) await session.features.write!(file(path), bufferStream(content), { size: content.length })
    const versions = await versioning.versions(file(path))
    expect(versions).toHaveLength(2)
    expect(versions.every(v => v.path === path && v.attributes.previousVersion && v.versionId)).toBe(true)
    if (!snapshotsOnly) expect(versions.map(v => v.attributes.size).sort()).toEqual([10, 5])
    const contents = await Promise.all(versions.map(v => text(session.features.read(v))))
    expect(contents.sort()).toEqual(['first', 'second one'])
    const second = (await Promise.all(versions.map(async v => ({ v, content: await text(session.features.read(v)) })))).find(x => x.content === 'second one')!.v
    expect(await text(session.features.read(second, { offset: 7 }))).toBe('one')
    expect(await session.features.stat(second)).toMatchObject({ path, versionId: second.versionId, attributes: { size: 10, previousVersion: true } })
    await versioning.revert!(second)
    expect(await text(session.features.read(file(path)))).toBe('second one')
    expect(await versioning.versions(file(path))).toHaveLength(3)
    // The session holds the lock itself, for instance while the file is open in an editor.
    const token = await session.features.lock?.lock(file(path))
    await versioning.revert!(versions.at(-1)!)
    expect(await text(session.features.read(file(path)))).toBe('first')
    if (token) await session.features.lock!.unlock(file(path), token)
    await versioning.revert!(second)
    await expect(session.features.delete!.run([second])).rejects.toMatchObject({ code: 'unsupported' })
    expect(await text(session.features.read(file(path)))).toBe('second one')
    await session.close()
  })

  it('creates public links', async () => {
    const { session } = await open()
    const share = session.features.share!
    await session.features.mkdir!(folder('/Shared & more'))
    await session.features.write!(file('/Shared & more/x.txt'), bufferStream('x'), { size: 1 })
    const expires = Date.UTC(2030, 4, 6)
    expect(await share.download!.create(file('/Shared & more/x.txt'), { expires })).toMatchObject({ kind: 'share', expires, url: 'https://user.example/filelink/ReadOnly/2030-05-06/Shared%20%26%20more/x.txt' })
    expect((await share.upload!.create(folder('/Shared & more'))).url).toBe('https://user.example/filelink/UploadOnly/None/Shared%20%26%20more')
    expect([share.download!.supported(folder('/')), share.upload!.supported(file('/x'))]).toEqual([false, false])
    await expect(share.download!.create(file('/Shared & more/x.txt'), { password: 'p' })).rejects.toMatchObject({ code: 'unsupported' })
    await expect(share.download!.create(file('/missing.txt'))).rejects.toMatchObject({ code: 'not-found', message: 'Resource does not exist' })
    await session.close()
  })

  it('changes nothing on read-only connections', async () => {
    const { session } = await open(undefined, true)
    expect(session.features.write ?? session.features.share ?? session.features.versioning!.revert).toBeUndefined()
    expect(session.features.versioning!.versions).toBeTypeOf('function')
    await session.close()
  })
})
