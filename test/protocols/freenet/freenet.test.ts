import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/freenet/index.ts'
import { conformance, file, folder } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { missing, startServer } from './server.ts'
import type { TestServer } from './server.ts'

const [descriptor] = protocol.descriptors
const login = { username: 'user@freenet.de', password: 'geheim-ß' }

it('connects to the documented address', () => {
  expect(descriptor).toMatchObject({ id: 'freenet', secure: true, defaultHostname: 'webmail.freenet.de', defaultPort: 443, context: '/webdav', hostnameConfigurable: false })
})

describe.skipIf(missing)(`freenet Cloud${missing ? ` (${missing})` : ''}`, () => {
  let server: TestServer
  const open = async (credentials = login, answers = [] as typeof login[]) => {
    const context = createTestContext({ credentials, answers })
    const session = protocol.createSession(testHost(descriptor!, { port: server.port }), descriptor!, context)
    await session.connect()
    return { session, context }
  }
  beforeAll(async () => { server = await startServer({ mount: '/webdav', user: login.username, password: login.password, requireLength: true }) }, 60_000)
  afterAll(() => server?.stop())

  conformance('freenet', { connect: async () => (await open()).session })

  it('announces the length of uploads of unknown size', async () => {
    const { session } = await open()
    const content = Buffer.alloc(700_000, 'x')
    const result = await session.features.write!(file('/unknown.bin'), bufferStream(content), {})
    expect(result.ref.path).toBe('/unknown.bin')
    expect((await readAll(await session.features.read(file('/unknown.bin')))).equals(content)).toBe(true)
    const put = server.requests.findLast(r => r.method === 'PUT')!
    expect(put.headers).toMatchObject({ CONTENT_LENGTH: '700000' })
    expect(put.headers).not.toHaveProperty('HTTP_TRANSFER_ENCODING')
    await session.close()
  })

  it('reports a failing source without storing a file', async () => {
    const { session } = await open()
    const source = bufferStream('partial')
    source.destroy(new Error('disk failure'))
    await expect(session.features.write!(file('/failed.bin'), source, {})).rejects.toMatchObject({ name: 'BackendError', message: 'disk failure' })
    await expect(session.features.stat(file('/failed.bin'))).rejects.toMatchObject({ code: 'not-found' })
    await session.close()
  })

  it('does not wait for a source that was closed', async () => {
    const { session } = await open()
    for (const early of [true, false]) {
      const source = new Readable({ read() { /* never ends */ } })
      source.push('partial')
      if (early) source.destroy()
      else setTimeout(() => source.destroy(), 50)
      await expect(session.features.write!(file('/closed.bin'), source, {})).rejects.toMatchObject({ name: 'BackendError' })
    }
    await expect(session.features.stat(file('/closed.bin'))).rejects.toMatchObject({ code: 'not-found' })
    await session.close()
  }, 10_000)

  it('asks again after a wrong password and keeps passwords out of the transcript', async () => {
    const { session, context } = await open({ ...login, password: 'wrong' }, [login])
    expect(context.prompts).toHaveLength(1)
    expect(context.saved).toEqual([login])
    expect(await session.features.stat(folder('/'))).toMatchObject({ type: 'directory' })
    const transcript = context.lines.map(l => l.line).join('\n')
    for (const { username, password } of [login, { ...login, password: 'wrong' }]) expect(transcript).not.toContain(Buffer.from(`${username}:${password}`).toString('base64'))
    await session.close()
  })
})
