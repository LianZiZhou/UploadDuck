import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Connector, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/filescom/descriptor.ts'
import { protocol } from '../../../src/protocols/filescom/index.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { FilesMock, SITE } from './mock.ts'

const descriptor = descriptors[0]!
let mock: FilesMock
let sessions: Session[]
let f: Session['features']
async function open(options: TestContextOptions = {}) {
  const context = createTestContext({ connector: mock.internet.connector, credentials: { username: 'motor', password: 'vroom' }, ...options })
  const session = protocol.createSession(testHost(descriptor, { hostname: SITE }), descriptor, context)
  await session.connect()
  sessions.push(session)
  return { session, context, features: session.features }
}
const put = (path: string, data: string, options = {}) => f.write!(file(path), bufferStream(data), { size: data.length, ...options })
/** The request is carried out, but its answer gets lost. */
const lose = (match: RegExp) => { mock.injected.push({ match, status: 0, after: true }) }

beforeEach(async () => { mock = new FilesMock(); sessions = []; await mock.internet.start(); f = (await open()).features })
afterEach(async () => { for (const s of sessions) await s.close(); await mock.internet.stop(); expect(mock.violations).toEqual([]) })

describe('deletions in the background', () => {
  it('are reported when they are done', async () => {
    mock.background = 'completed'
    mock.add('dir/x.txt', 'x')
    const deleted: string[] = []
    await f.delete!.run([folder('/dir')], { onDeleted: i => { deleted.push(i.path); expect(mock.at('dir')).toBeUndefined() } })
    expect(deleted).toEqual(['/dir'])
  })
  it('are failures when they fail later', async () => {
    mock.background = 'failed'
    mock.add('dir/x.txt', 'x')
    const deleted: string[] = []
    await expect(f.delete!.run([folder('/dir')], { onDeleted: i => deleted.push(i.path) })).rejects.toMatchObject({ message: 'The disk is on fire.', path: '/dir' })
    expect(deleted).toEqual([])
  })
})

describe('completion of an upload', () => {
  it('is recognised when its answer got lost', async () => {
    lose(/POST .*\/files\/a/)
    const modified = Date.UTC(2020, 0, 1)
    expect(await put('/a.txt', 'hello', { modified })).toMatchObject({ ref: { path: '/a.txt' }, attributes: { size: 5, modified } })
    expect(mock.count(/begin_upload/)).toBe(1)
  })
  it('is repeated when it was not carried out', async () => {
    mock.add('a.txt', 'other').provided = '2020-01-01T00:00:00Z'
    mock.injected.push({ match: /POST .*\/files\/a/, status: 503, headers: { 'retry-after': '0.05' } })
    await put('/a.txt', 'hello', { modified: Date.UTC(2020, 0, 1) })
    expect(mock.text('a.txt')).toBe('hello')
  })
  it('is not taken for granted when another file is there', async () => {
    lose(/POST .*\/files\/a/)
    const writing = put('/a.txt', 'hello')
    await expect.poll(() => mock.text('a.txt')).toBe('hello')
    mock.add('a.txt', 'somebody else')
    await expect(writing).rejects.toMatchObject({ code: 'connection-lost' })
  })
})

it('asks for a new address when the old one has expired before a part is repeated', async () => {
  const { features } = await open({ options: { 'connection.retry': '1' } })
  mock.injected.push({ match: /PUT/, status: 503, headers: { 'retry-after': '0.05' } }, { match: /PUT/, status: 403, type: 'AccessDenied' })
  await features.write!(file('/a.txt'), bufferStream('hello'), { size: 5 })
  expect(mock.text('a.txt')).toBe('hello')
  expect(mock.count(/begin_upload/)).toBe(2)
  // Another refusal has other reasons.
  mock.injected.push({ match: /PUT/, status: 403, type: 'AccessDenied' }, { match: /PUT/, status: 403, type: 'AccessDenied' })
  await expect(features.write!(file('/a.txt'), bufferStream('again'), { size: 5 })).rejects.toMatchObject({ code: 'access-denied' })
  expect(mock.text('a.txt')).toBe('hello')
})

describe('lost answers', () => {
  it('do not turn a success into a failure', async () => {
    const { features } = await open({ options: { 'connection.retry': '1' } })
    mock.add('a.txt', 'a')
    lose(/POST .*\/folders\/d/)
    expect((await features.mkdir!(folder('/d'))).path).toBe('/d')
    lose(/POST .*\/copy/)
    expect((await features.copy!.run(file('/a.txt'), file('/b.txt'))).path).toBe('/b.txt')
    lose(/POST .*\/move/)
    expect((await features.move!.run(file('/a.txt'), file('/c.txt'))).path).toBe('/c.txt')
    lose(/POST .*\/file_actions\/delete/)
    await features.delete!.run([file('/c.txt')])
    expect([...mock.entries.values()].map(e => e.path).sort()).toEqual(['b.txt', 'd'])
  })
  it('do not hide that something was there before', async () => {
    const { features } = await open({ options: { 'connection.retry': '1' } })
    mock.add('d/x.txt', 'x'); mock.add('a.txt', 'a'); mock.add('b.txt', 'b')
    mock.injected.push({ match: /POST .*\/folders\/d/, status: 503 }, { match: /POST .*\/copy/, status: 503 })
    await expect(features.mkdir!(folder('/d'))).rejects.toMatchObject({ code: 'conflict' })
    await expect(features.copy!.run(file('/a.txt'), file('/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
  }, 20_000)
  it('do not create a second share link', async () => {
    const { features } = await open({ options: { 'connection.retry': '1' } })
    mock.add('a.txt', 'a')
    lose(/POST .*\/bundles/)
    await expect(features.share!.download!.create(file('/a.txt'))).rejects.toMatchObject({ code: 'connection-lost' })
    expect(mock.bundles).toHaveLength(1)
  })
})

describe('login with an API key', () => {
  const key = { username: '@api-backup', password: 'secret-api-key' }
  it('checks the key in the region of the site', async () => {
    mock.region = 'demo-eu.files.com'
    mock.add('a.txt', 'a')
    const { session, context } = await open({ credentials: { ...key, password: 'wrong' }, answers: [key] })
    expect(context.prompts).toHaveLength(1)
    expect(context.saved).toEqual([key])
    expect(await listAll(session, folder('/'))).toHaveLength(1)
  })
  it('follows a region that only the header names', async () => {
    mock.add('a.txt', 'a')
    const { session } = await open({ credentials: key })
    for (const [host, code] of [['files.com.example.net', 'access-denied'], ['demo-eu.files.com', undefined]] as const) {
      mock.injected.push({ match: /folders/, status: 403, type: 'not-authenticated/lockout-region-mismatch', headers: { 'x-files-host': host } })
      if (code) await expect(listAll(session, folder('/'))).rejects.toMatchObject({ code })
      else { mock.region = host; expect(await listAll(session, folder('/'))).toHaveLength(1) }
    }
    expect(mock.count(/example\.net/)).toBe(0)
  })
  it('does not send the key to a foreign host', async () => {
    mock.region = 'files.com.example.net'
    await expect(open({ credentials: key })).rejects.toMatchObject({ code: 'access-denied' })
    expect(mock.count(/example\.net/)).toBe(0)
    mock.region = undefined
  })
  it('accepts a key that is restricted to a folder, but not a refused login', async () => {
    mock.injected.push({ match: /folders/, status: 403, type: 'not-authorized/read-permission-required' })
    const { context } = await open({ credentials: key })
    expect(context.saved).toEqual([key])
    mock.injected.push({ match: /folders/, status: 403, type: 'not-authenticated/locked-out' })
    await expect(open({ credentials: key })).rejects.toMatchObject({ code: 'access-denied' })
  })
})

it('refuses a stream of unknown size where the storage wants the whole file', async () => {
  mock.whole = true
  mock.add('a.bin', 'old')
  await expect(f.write!(file('/a.bin'), bufferStream(randomBytes(6_000_000)), {})).rejects.toMatchObject({ code: 'unsupported' })
  expect(mock.count(/PUT/)).toBe(0)
  await f.write!(file('/a.bin'), Readable.from([Buffer.from('small')], { objectMode: false }), {})
  expect(mock.text('a.bin')).toBe('small')
})

it('stops waiting for a one-time password when it is canceled', async () => {
  const { session, context } = await open()
  mock.otp = '123456'
  mock.sessions.clear()
  context.login.prompt = () => new Promise<never>(() => {})
  await expect(session.features.stat(file('/a.txt'), { signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ code: 'canceled' })
}, 3000)

it('closes soon when the server cannot be reached any more', async () => {
  let gone = false
  const connector: Connector = { ...mock.internet.connector, connect: o => gone ? new Promise(() => {}) : mock.internet.connector.connect(o) }
  const { session } = await open({ connector })
  gone = true
  await mock.internet.disconnect()
  const started = Date.now()
  await session.close()
  expect(Date.now() - started).toBeLessThan(6000)
}, 9000)
it('does not need the id of the folder, and is not led astray by it', async () => {
  mock.add('a/old.txt', 'o'); mock.add('b/old.txt', 'o')
  const at = (path: string, type: 'file' | 'directory' = 'file') => ({ path, type, parentId: 'b' })
  await f.write!(at('/a/x.txt'), bufferStream('x'), { size: 1 })
  await f.mkdir!(at('/a/new', 'directory'))
  await f.copy!.run(at('/a/x.txt'), at('/a/y.txt'))
  await f.move!.run(at('/a/y.txt'), at('/a/z.txt'))
  await f.delete!.run([at('/a/old.txt')])
  expect([...mock.entries.values()].map(e => e.path).filter(p => p.includes('/')).sort()).toEqual(['a/new', 'a/x.txt', 'a/z.txt', 'b/old.txt'])
})
