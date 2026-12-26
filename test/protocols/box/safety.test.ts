import { createHash, randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/box/descriptor.ts'
import { protocol } from '../../../src/protocols/box/index.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { BoxMock } from './mock.ts'

const descriptor = descriptors[0]!
const sha1 = (data: Buffer) => createHash('sha1').update(data).digest('hex')
/** Time that remembered folders are compared with. */
const clock = { now: Date.now() }
let mock: BoxMock
let sessions: Session[]
let f: Session['features']
async function open(options: TestContextOptions = {}): Promise<Session> {
  const session = protocol.createSession(testHost(descriptor, { hostname: descriptor.defaultHostname! }), descriptor, createTestContext({ connector: mock.internet.connector, ...options }))
  await session.connect()
  sessions.push(session)
  return session
}
const put = (path: string, data: string, features = f) => features.write!(file(path), bufferStream(data), { size: data.length })
const text = async (path: string) => (await readAll(await f.read(file(path)))).toString()
const inRoot = () => [...mock.nodes.values()].filter(n => n.parent === '0' && !n.trashed).map(n => n.name).sort()

beforeEach(async () => { clock.now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => clock.now); mock = new BoxMock(); sessions = []; await mock.internet.start(); f = (await open()).features })
afterEach(async () => { vi.restoreAllMocks(); for (const s of sessions) await s.close(); await mock.internet.stop(); expect(mock.violations).toEqual([]) })

describe('replacing', () => {
  it.each(['move', 'copy'] as const)('keeps the old file when the %s fails, even without a trash', async how => {
    mock.finalDelete = true
    mock.file('/a.txt', 'new'); const old = mock.file('/b.txt', 'old')
    const request = how === 'move' ? /^PUT \/2.0\/files\/1000$/ : /copy$/
    // The first attempt finds the old file, the second one is refused.
    mock.refuse = { match: request, after: 1, status: 403, code: 'access_denied_insufficient_permissions' }
    await expect(f[how]!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
    expect([mock.nodes.get(old.id)?.name, mock.nodes.get(old.id)?.trashed]).toEqual(['b.txt', undefined])
    expect(inRoot()).toEqual(['a.txt', 'b.txt'])
  })
  it('deletes the old file only after the new one is in place', async () => {
    mock.finalDelete = true
    mock.file('/a.txt', 'new'); mock.file('/b.txt', 'old')
    await f.move!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })
    expect(await text('/b.txt')).toBe('new')
    expect(inRoot()).toEqual(['b.txt'])
  })
  it('touches nothing when the old file cannot be renamed', async () => {
    mock.file('/a.txt', 'new'); const old = mock.file('/b.txt', 'old')
    old.lock = { id: '1', other: true, expired_at: null }
    await expect(f.move!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'locked' })
    expect(inRoot()).toEqual(['a.txt', 'b.txt'])
  })
})

describe('folders renamed in another session', () => {
  it('do not receive uploads for the new folder with their old name', async () => {
    mock.folder('/a')
    const transfers = await open()
    await put('/a/1.txt', 'x', transfers.features)
    await f.move!.run(folder('/a'), folder('/b'))
    await f.mkdir!(folder('/a'))
    await put('/a/2.txt', 'x', transfers.features)
    expect([mock.at('/a/2.txt') !== undefined, mock.at('/b/2.txt')]).toEqual([true, undefined])
  })
  it('are noticed when somebody else has renamed them', async () => {
    const node = mock.folder('/a')
    await put('/a/1.txt', 'x')
    node.name = 'b'
    mock.folder('/a')
    clock.now += 61_000
    await put('/a/2.txt', 'x')
    expect([mock.at('/a/2.txt') !== undefined, mock.at('/b/2.txt')]).toEqual([true, undefined])
  })
})

describe('requests for folders', () => {
  it('say only what changes', async () => {
    mock.largeFolder = 1
    mock.file('/a/x.txt', 'x'); mock.folder('/t')
    await f.move!.run(folder('/a'), folder('/t/a'))
    expect(mock.at('/t/a/x.txt')).toBeDefined()
    await f.move!.run(folder('/t/a'), folder('/t/b'))
    // Large folders cannot be moved and renamed at once.
    await f.move!.run(folder('/t/b'), folder('/c'))
    expect(mock.at('/c/x.txt')).toBeDefined()
  })
})

describe('lost answers', () => {
  const lose = (match: RegExp) => { mock.injected.push({ match, status: 0, after: true }) }
  it('do not turn a success into a failure', async () => {
    const session = await open({ options: { 'connection.retry': '1' } })
    const { mkdir, move, copy, delete: remove } = session.features
    lose(/POST \/2.0\/folders$/)
    expect((await mkdir!(folder('/d'))).fileId).toBe(mock.at('/d')!.id)
    mock.file('/a.txt', 'a')
    lose(/copy$/)
    expect((await copy!.run(file('/a.txt'), file('/b.txt'))).fileId).toBe(mock.at('/b.txt')!.id)
    lose(/PUT .*files/)
    expect((await move!.run(file('/a.txt'), file('/c.txt'))).path).toBe('/c.txt')
    for (const [path, how] of [['/b.txt', 'trash'], ['/c.txt', 'run']] as const) { lose(/DELETE .*files\/\d+$/); await remove![how]!([file(path)]) }
    expect(inRoot()).toEqual(['d'])
  }, 20_000)
  it('do not make saving metadata fail', async () => {
    const session = await open({ options: { 'connection.retry': '1' } })
    mock.file('/a.txt', 'a')
    lose(/POST .*metadata/)
    await session.features.metadata!.set(file('/a.txt'), { key: 'value' })
    expect(mock.at('/a.txt')!.metadata).toEqual({ key: 'value' })
  }, 20_000)
  it('do not hide that something was there before', async () => {
    const session = await open({ options: { 'connection.retry': '1' } })
    mock.file('/d/x.txt', 'x')
    mock.injected.push({ match: /POST \/2.0\/folders$/, status: 503 })
    await expect(session.features.mkdir!(folder('/d'))).rejects.toMatchObject({ code: 'conflict' })
    mock.file('/a.txt', 'a'); mock.file('/b.txt', 'other')
    mock.injected.push({ match: /copy$/, status: 503 })
    await expect(session.features.copy!.run(file('/a.txt'), file('/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
  }, 20_000)
})

it('repeats a commit that the server could not carry out', async () => {
  const data = randomBytes(20_500_000)
  const mp = f.multipart!
  const upload = await mp.create(file('/large.bin'), { size: data.length, checksum: { algorithm: 'sha1', hash: sha1(data) } })
  const size = upload.partSize!
  const parts = await Promise.all([0, 1, 2].map(i => mp.uploadPart(upload, i + 1, bufferStream(data.subarray(i * size, (i + 1) * size)), { offset: i * size, size: Math.min(size, data.length - i * size) })))
  mock.injected.push({ match: /commit/, status: 503, headers: { 'retry-after': '0.05' } }, { match: /commit/, status: 429, headers: { 'retry-after': '0.05' } })
  await mp.complete(upload, parts)
  expect(sha1(mock.at('/large.bin')!.versions[0]!.data)).toBe(sha1(data))
})

it('discards a session that was opened while the upload was canceled', async () => {
  // Too large for a single request. The content is not read before there is a session.
  const size = 60_000_000
  mock.file('/old.bin', 'old')
  for (const [i, start] of [
    (signal: AbortSignal) => f.multipart!.create(file('/new.bin'), { size, signal }),
    (signal: AbortSignal) => f.write!(file('/old.bin'), bufferStream('x'), { size, signal }),
  ].entries()) {
    const abort = new AbortController()
    // The server carries out the request, but nobody waits for the id of the session anymore.
    mock.onRequest = line => { if (/^POST .*upload_sessions$/.test(line)) abort.abort() }
    await expect(start(abort.signal)).rejects.toMatchObject({ code: 'canceled' })
    await expect.poll(() => mock.count(/^DELETE .*upload_sessions/)).toBe(i + 1)
    expect([mock.count(/^POST .*upload_sessions$/), mock.sessions.size]).toEqual([i + 1, 0])
  }
})

it('stops waiting for a login in the browser when it is canceled', async () => {
  const session = await open({ oauth: { refresh: () => new Promise<never>(() => {}) } })
  mock.token = 'other'
  await expect(session.features.stat(file('/a.txt'), { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: 'canceled' })
}, 3000)

it('ends a pending login when it is closed', async () => {
  let ended: AbortSignal | undefined
  const session = await open({ oauth: { refresh: (_h, _d, _c, _t, signal) => { ended = signal; return new Promise<never>(() => {}) } } })
  mock.token = 'other'
  void listAll(session, folder('/')).catch(() => {})
  await expect.poll(() => ended).toBeDefined()
  await session.close()
  expect(ended!.aborted).toBe(true)
})
it('does not need the id of the folder, and is not led astray by it', async () => {
  mock.folder('/a'); const other = mock.folder('/b')
  const at = (path: string, type: 'file' | 'directory' = 'file') => ({ path, type, parentId: other.id })
  await f.write!(at('/a/x.txt'), bufferStream('x'), { size: 1 })
  await f.mkdir!(at('/a/new', 'directory'))
  await f.copy!.run(at('/a/x.txt'), at('/a/y.txt'))
  await f.move!.run(at('/a/y.txt'), at('/a/z.txt'))
  expect(['/a/x.txt', '/a/new', '/a/z.txt'].map(p => mock.at(p) !== undefined)).toEqual([true, true, true])
  await f.delete!.run([at('/a/x.txt')])
  expect(await text('/a/z.txt')).toBe('x')
  expect([mock.at('/a/x.txt'), [...mock.nodes.values()].filter(n => n.parent === other.id)]).toEqual([undefined, []])
})
