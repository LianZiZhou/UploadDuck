import { createHash, randomBytes } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { descriptors } from '../../../src/protocols/box/descriptor.ts'
import { protocol } from '../../../src/protocols/box/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { BoxMock } from './mock.ts'

const descriptor = descriptors[0]!
const sha1 = (data: Buffer | string) => createHash('sha1').update(data).digest('hex')

async function open(mock: BoxMock, options: TestContextOptions = {}) {
  const context = createTestContext({ connector: mock.internet.connector, ...options })
  const session = protocol.createSession(testHost(descriptor, { hostname: descriptor.defaultHostname! }), descriptor, context)
  await session.connect()
  return { session, context }
}

const shared = new BoxMock()
conformance('box', {
  async connect() {
    // Small pages, so that every listing has to follow markers; parts as large as the test sends them.
    shared.pageSize = 3
    shared.partSize = 10_000_000
    await shared.internet.start()
    return (await open(shared)).session
  },
  async teardown() {
    await shared.internet.stop()
    expect(shared.violations).toEqual([])
    expect(shared.internet.plain).toEqual([])
  },
})

describe('box', () => {
  let mock: BoxMock
  let s: Session
  let f: Session['features']
  const collect = async (items: AsyncIterable<RemoteItem[]>) => { const all: RemoteItem[] = []; for await (const page of items) all.push(...page); return all }
  const put = (path: string, data: string, options = {}) => f.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data), ...options })
  const text = async (path: string) => (await readAll(await f.read(file(path)))).toString()

  beforeEach(async () => { mock = new BoxMock(); await mock.internet.start(); s = (await open(mock)).session; f = s.features })
  afterEach(async () => { await s.close(); await mock.internet.stop(); expect(mock.violations).toEqual([]) })

  describe('login', () => {
    it('refreshes a rejected token once for parallel requests', async () => {
      let refreshed = 0
      const { session } = await open(mock, { oauth: { refresh: async () => { refreshed++; await new Promise(r => setTimeout(r, 30)); return { accessToken: 'second' } } } })
      mock.file('/a.txt', 'a'); mock.file('/b.txt', 'b')
      const [a, b] = await listAll(session, folder('/'))
      mock.token = 'second'
      const all = await Promise.all([a!, b!, a!, b!].map(async i => (await readAll(await session.features.read(i))).toString()))
      expect(all).toEqual(['a', 'b', 'a', 'b'])
      expect(refreshed).toBe(1)
      await session.close()
    })
    it('fails when the new token is rejected too', async () => {
      mock.token = 'other'
      await expect(open(mock)).rejects.toMatchObject({ code: 'login-failure' })
    })
    it('keeps tokens out of the transcript', async () => {
      const { session, context } = await open(mock)
      await session.ping!()
      expect(context.lines.map(l => l.line).join('\n')).not.toContain('test-token')
      await session.close()
    })
  })

  describe('paths', () => {
    it('lists only unknown ancestors', async () => {
      mock.file('/one/two/three/x.txt', 'x')
      await f.stat(file('/one/two/three/x.txt'))
      expect(mock.count(/\/items/)).toBe(4)
      await f.stat(file('/one/two/three/x.txt'))
      expect(mock.count(/\/items/)).toBe(4)
    })
    it('notices items that were moved or replaced by somebody else', async () => {
      const node = mock.file('/a/x.txt', 'old')
      await f.stat(file('/a/x.txt'))
      node.parent = mock.folder('/b').id
      await expect(f.stat(file('/a/x.txt'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(f.delete!.run([file('/a/x.txt')])).rejects.toMatchObject({ code: 'not-found' })
      expect(mock.at('/b/x.txt')).toBeDefined()
      mock.file('/a/x.txt', 'new')
      expect(await text('/a/x.txt')).toBe('new')
    })
    it('recovers when a remembered folder was replaced', async () => {
      mock.folder('/a/b')
      await listAll(s, folder('/a/b'))
      mock.remove('/a/b')
      mock.file('/a/b/new.txt', 'new')
      expect((await listAll(s, folder('/a/b'))).map(i => i.name)).toEqual(['new.txt'])
      mock.remove('/a')
      mock.folder('/a/b')
      await put('/a/b/up.txt', 'up')
      expect(mock.at('/a/b/up.txt')).toBeDefined()
    })
    it('ignores case like the server but reports the real name', async () => {
      mock.file('/Docs/Read Me.TXT', 'x')
      expect(await f.stat(file('/docs/read me.txt'))).toMatchObject({ name: 'Read Me.TXT' })
    })
    it('maps the attributes', async () => {
      const node = mock.file('/a.txt', 'hello')
      node.contentModified = '2012-12-12T10:53:43-08:00'
      node.contentCreated = '2011-01-01T00:00:00Z'
      expect((await f.stat(file('/a.txt'))).attributes).toMatchObject({
        size: 5, modified: Date.UTC(2012, 11, 12, 18, 53, 43), created: Date.UTC(2011, 0, 1), etag: '1', owner: 'test@example.com',
        checksum: { algorithm: 'sha1', hash: sha1('hello') }, readable: true, writable: true, revision: '1',
      })
    })
  })

  describe('download', () => {
    it('waits for a file that is not ready yet', async () => {
      mock.file('/a.txt', 'hello')
      mock.injected.push({ match: /GET .*content$/, status: 202, headers: { 'retry-after': '0.05' } }, { match: /GET .*content$/, status: 202, headers: { 'retry-after': '0.05' } })
      expect(await text('/a.txt')).toBe('hello')
    })
    it('returns nothing behind the end of the file', async () => {
      mock.file('/a.txt', 'hello')
      expect((await readAll(await f.read(file('/a.txt'), { offset: 5 }))).length).toBe(0)
      expect((await readAll(await f.read(file('/a.txt'), { length: 0 }))).length).toBe(0)
    })
    it('honours the wait time of a throttled request', async () => {
      const { session } = await open(mock, { options: { 'connection.retry': '1' } })
      mock.file('/a.txt', 'hello')
      mock.injected.push({ match: /items/, status: 429, headers: { 'retry-after': '1' } })
      const started = Date.now()
      expect(await listAll(session, folder('/'))).toHaveLength(1)
      expect(Date.now() - started).toBeGreaterThan(900)
      await session.close()
      mock.injected.push({ match: /items/, status: 429, headers: { 'retry-after': '7' } })
      await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: 'retriable', retryAfter: 7000 })
    })
  })

  describe('upload', () => {
    it('sends dates and the checksum', async () => {
      const modified = Date.UTC(2020, 1, 29, 12, 34, 56, 789), created = Date.UTC(2019, 0, 1)
      const result = await put('/a.txt', 'hello', { modified, created, checksum: { algorithm: 'sha1', hash: sha1('hello') } })
      expect(result.ref.fileId).toBe(mock.at('/a.txt')!.id)
      expect(result.attributes).toMatchObject({ size: 5, modified: Date.UTC(2020, 1, 29, 12, 34, 56), created, checksum: { hash: sha1('hello') } })
      await expect(put('/b.txt', 'hello', { checksum: { algorithm: 'sha1', hash: sha1('other') } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      expect(mock.at('/b.txt')).toBeUndefined()
    })
    it('compares the checksum of the stored file', async () => {
      mock.corrupt = true
      await expect(put('/a.txt', 'hello')).rejects.toMatchObject({ code: 'checksum-mismatch' })
    })
    it('adds a version to an existing file it did not know about', async () => {
      const node = mock.file('/a.txt', 'one')
      const result = await put('/a.txt', 'two')
      expect(result.ref.fileId).toBe(node.id)
      expect(node.versions.map(v => v.data.toString())).toEqual(['two', 'one'])
    })
    it('does not overwrite changes made during the upload', async () => {
      const node = mock.file('/a.txt', 'one')
      const source = Readable.from((async function* () { yield Buffer.from('tw'); node.etag++; yield Buffer.from('o') })(), { objectMode: false })
      await expect(f.write!(file('/a.txt'), source, { size: 3 })).rejects.toMatchObject({ code: 'conflict' })
      expect(node.versions).toHaveLength(1)
    })
    it('rejects a folder in the way, a missing parent and a wrong size', async () => {
      mock.folder('/a')
      await expect(put('/a', 'x')).rejects.toMatchObject({ code: 'conflict' })
      await expect(put('/missing/x.txt', 'x')).rejects.toMatchObject({ code: 'not-found' })
      await expect(f.write!(file('/x.txt'), bufferStream('four'), { size: 5 })).rejects.toMatchObject({ code: 'interoperability' })
      await expect(f.write!(file('/x.txt'), bufferStream('four'), { size: 3 })).rejects.toMatchObject({ name: 'BackendError' })
      expect(mock.at('/x.txt')).toBeUndefined()
    })
    it('reports errors of the source and cancellation', async () => {
      const broken = Readable.from((async function* () { yield Buffer.from('ab'); throw Object.assign(new Error('gone'), { code: 'EIO' }) })(), { objectMode: false })
      await expect(f.write!(file('/x.txt'), broken, { size: 5 })).rejects.toMatchObject({ code: 'local-io' })
      const abort = new AbortController()
      const stalled = new Readable({ read() { if (!abort.signal.aborted) setTimeout(() => abort.abort(), 20) } })
      stalled.push('a')
      await expect(f.write!(file('/x.txt'), stalled, { size: 5, signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(stalled.destroyed).toBe(true)
      expect(mock.at('/x.txt')).toBeUndefined()
    })
    it('takes streams of unknown size and cleans up', async () => {
      const before = (await readdir(tmpdir())).filter(n => n.startsWith('uploadduck-'))
      await f.write!(file('/a.txt'), Readable.from([Buffer.from('un'), Buffer.from('known')], { objectMode: false }), {})
      expect(mock.at('/a.txt')!.versions[0]!.data.toString()).toBe('unknown')
      expect((await readdir(tmpdir())).filter(n => n.startsWith('uploadduck-') && !before.includes(n))).toEqual([])
    })
    it('splits a stream that is too large for one request', async () => {
      const data = randomBytes(50_000_001)
      const result = await f.write!(file('/large.bin'), Readable.from(chunksOf(data, 1_000_000), { objectMode: false }), { size: data.length, modified: Date.UTC(2020, 0, 1), metadata: { a: 'b' } })
      expect(mock.count(/PUT .*upload_sessions/)).toBe(6)
      expect(result.attributes).toMatchObject({ size: data.length, modified: Date.UTC(2020, 0, 1), checksum: { hash: sha1(data) } })
      expect(mock.at('/large.bin')!.metadata).toEqual({ a: 'b' })
      expect(mock.sessions.size).toBe(0)
    })
    it('drops the session when a large upload fails', async () => {
      const broken = Readable.from((async function* () { yield randomBytes(9_000_000); throw new Error('gone') })(), { objectMode: false })
      await expect(f.write!(file('/large.bin'), broken, { size: 50_000_001 })).rejects.toMatchObject({ name: 'BackendError' })
      expect(mock.sessions.size).toBe(0)
    })
    it.each(['a\\b', ' lead', 'trail ', 'tab\t', 'x'.repeat(256)])('refuses the name %j', async name => {
      mock.file('/ok.txt', 'x')
      const path = `/${name}`
      await expect(put(path, 'x')).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(f.mkdir!(folder(path))).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(f.copy!.run(file('/ok.txt'), file(path))).rejects.toMatchObject({ code: 'invalid-filename' })
    })
  })

  describe('multipart', () => {
    const data = randomBytes(20_500_000)
    const size = 8 * 1024 * 1024
    const slice = (n: number) => data.subarray((n - 1) * size, n * size)
    const part = (upload: Awaited<ReturnType<NonNullable<Session['features']['multipart']>['create']>>, n: number, session = s) => session.features.multipart!.uploadPart(upload, n, bufferStream(slice(n)), { offset: (n - 1) * size, size: slice(n).length })

    it('uses the part size of the server and accepts parallel parts in any order', async () => {
      const mp = f.multipart!
      const node = mock.file('/large.bin', 'old')
      const upload = await mp.create(file('/large.bin'), { size: data.length, modified: Date.UTC(2020, 0, 1) })
      expect(upload.partSize).toBe(size)
      const parts = await Promise.all([3, 1, 2].map(n => part(upload, n)))
      const result = await mp.complete(upload, parts)
      expect(result.ref.fileId).toBe(node.id)
      expect(sha1(node.versions[0]!.data)).toBe(sha1(data))
      expect(result.attributes.modified).toBe(Date.UTC(2020, 0, 1))
      // The first answer is `202 Accepted`.
      expect(mock.count(/commit/)).toBe(2)
    })
    it('resumes in another session with the parts the server has', async () => {
      mock.pageSize = 1
      const checksum = { algorithm: 'sha1' as const, hash: sha1(data) }
      const upload = JSON.parse(JSON.stringify(await f.multipart!.create(file('/large.bin'), { size: data.length, checksum })))
      await part(upload, 1); await part(upload, 3)
      const { session } = await open(mock)
      const mp = session.features.multipart!
      const parts = await mp.listParts!(upload)
      expect(parts.map(p => p.number)).toEqual([1, 3])
      parts.push(await part(upload, 2, session))
      await mp.complete(upload, parts)
      expect(sha1(mock.at('/large.bin')!.versions[0]!.data)).toBe(checksum.hash)
      await session.close()
    })
    it('explains why an upload without checksum cannot be resumed', async () => {
      const upload = await f.multipart!.create(file('/large.bin'), { size: data.length })
      const parts = [await part(upload, 1)]
      const { session } = await open(mock)
      parts.push(await part(upload, 2, session), await part(upload, 3, session))
      await expect(session.features.multipart!.complete(upload, parts)).rejects.toMatchObject({ code: 'unsupported' })
      await session.close()
    })
    it('survives lost responses of parts and commit', async () => {
      const mp = f.multipart!
      const upload = await mp.create(file('/large.bin'), { size: data.length })
      mock.injected.push({ match: /PUT .*upload_sessions/, status: 0, after: true })
      await expect(part(upload, 1)).rejects.toMatchObject({ code: 'connection-lost' })
      const parts = [await part(upload, 1), await part(upload, 2), await part(upload, 3)]
      mock.sessions.get(upload.id)!.pending = 0
      mock.injected.push({ match: /commit/, status: 0, after: true })
      expect((await mp.complete(upload, parts)).ref.fileId).toBe(mock.at('/large.bin')!.id)
    })
    it('lets the server verify the checksum of a part', async () => {
      const upload = await f.multipart!.create(file('/large.bin'), { size: data.length })
      await expect(f.multipart!.uploadPart(upload, 1, bufferStream(slice(1)), { offset: 0, size, checksum: { algorithm: 'sha1', hash: sha1('other') } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      expect(mock.sessions.get(upload.id)!.parts).toHaveLength(0)
    })
    it('aborts', async () => {
      const upload = await f.multipart!.create(file('/large.bin'), { size: data.length })
      await f.multipart!.abort(upload)
      expect(mock.sessions.size).toBe(0)
      await f.multipart!.abort(upload)
    })
  })

  describe('organising', () => {
    it('replaces the target only when asked to and keeps it in the trash', async () => {
      mock.file('/a.txt', 'a'); const old = mock.file('/b.txt', 'b')
      await expect(f.move!.run(file('/a.txt'), file('/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(f.copy!.run(file('/a.txt'), file('/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
      await f.copy!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })
      expect(old.trashed).toBe(true)
      expect(await text('/b.txt')).toBe('a')
    })
    it('changes the case of a name', async () => {
      mock.file('/a.txt', 'a')
      expect((await f.move!.run(file('/a.txt'), file('/A.TXT'), { overwrite: true })).name).toBe('A.TXT')
      expect(mock.at('/A.TXT')).toBeDefined()
    })
    it('copies folders', async () => {
      mock.file('/a/b/x.txt', 'x')
      await f.copy!.run(folder('/a'), folder('/c'))
      expect(await text('/c/b/x.txt')).toBe('x')
      expect(await text('/a/b/x.txt')).toBe('x')
    })
    it('waits while another operation blocks the folder', async () => {
      const { session } = await open(mock, { options: { 'connection.retry': '1' } })
      mock.injected.push({ match: /POST .*folders/, status: 409, code: 'operation_blocked_temporary' })
      await session.features.mkdir!(folder('/new'))
      expect(mock.at('/new')).toBeDefined()
      await session.close()
    })
    it('separates trash and permanent deletion', async () => {
      const a = mock.file('/a.txt', 'a'), b = mock.file('/dir/b.txt', 'b')
      await f.delete!.trash!([file('/a.txt')])
      expect(a.trashed).toBe(true)
      await f.delete!.run([folder('/dir')])
      expect(mock.nodes.has(b.parent)).toBe(false)
      await expect(f.delete!.run([{ ...file('/a.txt'), fileId: 'gone' }])).rejects.toMatchObject({ code: 'not-found' })
      await expect(f.delete!.run([folder('/')])).rejects.toMatchObject({ code: 'access-denied' })
      mock.mayPurge = false
      const c = mock.file('/c.txt', 'c')
      await f.delete!.run([file('/c.txt')])
      expect(c.trashed).toBe(true)
    })
    it('lists, restores and purges trashed items', async () => {
      const a = mock.file('/dir/a.txt', 'a'); mock.file('/dir/b.txt', 'b'); mock.file('/other.txt', 'c')
      await f.delete!.trash!([file('/dir/a.txt'), file('/dir/b.txt'), file('/other.txt')])
      expect(await listAll(s, folder('/dir'))).toEqual([])
      const trashed = await collect(f.list(folder('/dir'), { versions: true }))
      expect(trashed.map(i => [i.name, i.attributes.trashed])).toEqual([['a.txt', true], ['b.txt', true]])
      await f.versioning!.revert!(trashed[0]!)
      expect(a.trashed).toBe(false)
      await f.delete!.run([trashed[1]!])
      expect(mock.nodes.has(trashed[1]!.fileId!)).toBe(false)
    })
  })

  it('lists, reads, promotes and deletes versions', async () => {
    for (const content of ['one', 'two', 'three']) await put('/a.txt', content)
    const versions = await f.versioning!.versions(file('/a.txt'))
    expect(versions.map(v => [v.attributes.size, v.attributes.previousVersion])).toEqual([[3, true], [3, true]])
    expect((await readAll(await f.read(versions[1]!))).toString()).toBe('one')
    expect((await f.stat(versions[1]!)).attributes.checksum!.hash).toBe(sha1('one'))
    expect((await collect(f.list(folder('/'), { versions: true }))).filter(i => i.versionId)).toHaveLength(2)
    await f.versioning!.revert!(versions[1]!)
    expect(await text('/a.txt')).toBe('one')
    await f.delete!.run([versions[0]!])
    expect((await f.versioning!.versions(file('/a.txt'))).map(v => v.versionId)).not.toContain(versions[0]!.versionId)
    expect(await text('/a.txt')).toBe('one')
  })

  it('replaces metadata', async () => {
    mock.file('/a.txt', 'a')
    const { metadata } = f
    expect(await metadata!.get(file('/a.txt'))).toEqual({})
    await metadata!.set(file('/a.txt'), { 'a/b~c': '1', keep: 'k', change: 'x' })
    await metadata!.set(file('/a.txt'), { keep: 'k', change: 'y', new: 'n' })
    expect(await metadata!.get(file('/a.txt'))).toEqual({ keep: 'k', change: 'y', new: 'n' })
    await metadata!.set(file('/a.txt'), {})
    expect(mock.at('/a.txt')!.metadata).toBeUndefined()
    mock.folder('/dir')
    await metadata!.set(folder('/dir'), { x: '1' })
    expect(await metadata!.get(folder('/dir'))).toEqual({ x: '1' })
  })

  it('creates shared links', async () => {
    mock.file('/a.txt', 'a'); mock.folder('/dir')
    const share = f.share!
    const expires = Date.UTC(2040, 0, 1)
    const secured = await share.download!.create(file('/a.txt'), { password: 'Secret123', expires })
    expect(secured).toMatchObject({ kind: 'share', expires, url: expect.stringMatching(/^https:\/\/app\.box\.com\/s\//) })
    expect(mock.at('/a.txt')!.password).toBe('Secret123')
    await share.download!.create(file('/a.txt'))
    expect(mock.at('/a.txt')!.password).toBeUndefined()
    expect((await share.recipients!(folder('/dir'))).map(r => r.id)).toEqual(['company', 'collaborators'])
    await share.download!.create(folder('/dir'), { recipient: 'collaborators' })
    expect(mock.at('/dir')!.link!.access).toBe('collaborators')
    await expect(share.download!.create(folder('/dir'), { recipient: 'company', password: 'Secret123' })).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(share.download!.create(file('/a.txt'), { password: 'weak' })).rejects.toMatchObject({ code: 'invalid-argument', message: 'Password is too weak' })
  })

  it('builds URLs without network access', async () => {
    const node = mock.file('/a.txt', 'a')
    await f.share!.download!.create(file('/a.txt'))
    const [item] = await listAll(s, folder('/'))
    const before = mock.log.length
    expect(await f.urls!(item!)).toEqual([
      { kind: 'web', url: `https://example.app.box.com/file/${node.id}`, label: 'Box Web App' },
      { kind: 'share', url: `https://app.box.com/s/${node.id}`, label: 'Shared Link' },
      { kind: 'share', url: `https://app.box.com/shared/static/${node.id}.bin`, label: 'Shared Link (Download)' },
    ])
    expect(mock.log).toHaveLength(before)
  })

  it('locks files', async () => {
    const node = mock.file('/a.txt', 'a')
    const token = await f.lock!.lock(file('/a.txt'))
    expect(node.lock).toMatchObject({ id: token })
    expect((await f.stat(file('/a.txt'))).attributes.lockToken).toBe(token)
    await f.lock!.unlock(file('/a.txt'), token)
    expect(node.lock).toBeNull()
    node.lock = { id: '1', other: true, expired_at: null }
    await expect(put('/a.txt', 'b')).rejects.toMatchObject({ code: 'locked' })
  })

  it('searches below a folder', async () => {
    mock.pageSize = 1
    mock.file('/a/b/report.txt', 'x'); mock.file('/a/Report 2.pdf', 'x'); mock.file('/report.txt', 'x')
    expect((await collect(f.search!(folder('/a'), 'report'))).map(i => i.path)).toEqual(['/a/b/report.txt', '/a/Report 2.pdf'])
    expect((await collect(f.search!(folder('/'), '*report*.txt'))).map(i => i.path)).toEqual(['/a/b/report.txt', '/report.txt'])
    expect(await collect(f.search!(folder('/'), '*'))).toEqual([])
  })

  it('reports the quota', async () => {
    expect(await f.quota!()).toEqual({ used: 4000, available: 6000 })
    mock.unlimited = true
    expect(await f.quota!()).toEqual({ used: 4000 })
  })

  it('shows web links and lets them be organised', async () => {
    mock.webLink('/dir/Site', 'https://example.com/')
    const [link] = await listAll(s, folder('/dir'))
    expect(link).toMatchObject({ type: 'symlink', linkTarget: 'https://example.com/' })
    expect(await f.urls!(link!)).toEqual([{ kind: 'web', url: 'https://example.com/', label: 'Web Link' }])
    const moved = await f.move!.run(link!, { path: '/Site 2', type: 'symlink' })
    await expect(f.read(moved)).rejects.toMatchObject({ code: 'unsupported' })
    await f.delete!.run([moved])
    expect(mock.at('/Site 2')).toBeUndefined()
  })

  it.each([
    [403, 'storage_limit_exceeded', 'quota-exceeded'], [403, 'access_denied_insufficient_permissions', 'access-denied'],
    [500, 'internal_server_error', 'retriable'], [503, 'unavailable', 'retriable'], [400, 'bad_request', 'invalid-argument'],
  ])('maps %i %s to %s', async (status, code, expected) => {
    mock.injected.push({ match: /folders/, status, code })
    await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: expected, status })
  })
})

function* chunksOf(data: Buffer, size: number): Generator<Buffer> { for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size) }
