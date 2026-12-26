import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/filescom/descriptor.ts'
import { protocol } from '../../../src/protocols/filescom/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { DOWNLOADS, FilesMock, sign, SITE } from './mock.ts'

const descriptor = descriptors[0]!
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const credentials = { username: 'motor', password: 'vroom' }

async function open(mock: FilesMock, options: TestContextOptions = {}) {
  const context = createTestContext({ connector: mock.internet.connector, credentials, ...options })
  const session = protocol.createSession(testHost(descriptor, { hostname: SITE }), descriptor, context)
  await session.connect()
  return { session, context }
}

const shared = new FilesMock()
conformance('files.com', {
  async connect() {
    shared.pageSize = 3
    await shared.internet.start()
    return (await open(shared)).session
  },
  async teardown() {
    // Closing logs out.
    expect(shared.sessions.size).toBe(0)
    await shared.internet.stop()
    expect(shared.violations).toEqual([])
    expect(shared.internet.plain).toEqual([])
  },
})

describe('files.com', () => {
  let mock: FilesMock
  let s: Session
  let f: Session['features']
  const collect = async (items: AsyncIterable<RemoteItem[]>) => { const all: RemoteItem[] = []; for await (const page of items) all.push(...page); return all }
  const put = (path: string, data: string, options = {}) => f.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data), ...options })
  const text = async (path: string) => (await readAll(await f.read(file(path)))).toString()

  beforeEach(async () => { mock = new FilesMock(); await mock.internet.start(); s = (await open(mock)).session; f = s.features })
  afterEach(async () => { await s.close(); await mock.internet.stop(); expect(mock.violations).toEqual([]) })

  describe('login', () => {
    it('asks again after a wrong password and stores the right one', async () => {
      const { session, context } = await open(mock, { credentials: { username: 'motor', password: 'wrong' }, answers: [credentials] })
      expect(context.prompts).toHaveLength(1)
      expect(context.prompts[0]).toMatchObject({ reason: 'Invalid username or password', fields: { username: { value: 'motor' } } })
      expect(context.saved).toEqual([credentials])
      await session.close()
    })
    it('asks for a one-time password without storing it', async () => {
      mock.otp = '123456'
      const { session, context } = await open(mock, { answers: [{ password: '000000' }, { password: ' 123456 ' }] })
      expect(context.prompts.map(p => [p.title, p.reason])).toEqual([
        ['Two-factor authentication', '2FA Authentication error: Enter the code from your app.'], ['Two-factor authentication', 'The code is incorrect.'],
      ])
      expect(context.saved).toEqual([credentials])
      await session.close()
      await expect(open(mock)).rejects.toMatchObject({ code: 'login-canceled' })
      mock.methods = ['u2f']
      await expect(open(mock)).rejects.toMatchObject({ code: 'unsupported' })
    })
    it.each([{ username: '@api-backup', password: 'secret-api-key' }, { password: 'secret-api-key' }])('accepts API keys: %j', async key => {
      mock.add('a.txt', 'a')
      const { session } = await open(mock, { credentials: key })
      expect(await listAll(session, folder('/'))).toHaveLength(1)
      await session.close()
      expect(mock.count(/DELETE .*sessions/)).toBe(0)
    })
    it('asks again for a wrong API key', async () => {
      const { session, context } = await open(mock, { credentials: { username: '@api-backup', password: 'old' }, answers: [credentials] })
      expect(context.prompts).toHaveLength(1)
      await session.close()
    })
    it('starts a new session once when the old one has expired', async () => {
      mock.add('a.txt', 'a')
      const before = mock.count(/POST .*sessions/)
      mock.sessions.clear()
      expect(await Promise.all([text('/a.txt'), text('/a.txt'), text('/a.txt')])).toEqual(['a', 'a', 'a'])
      expect(mock.count(/POST .*sessions/)).toBe(before + 1)
    })
    it('follows the site to the region it requires', async () => {
      mock.region = 'demo-eu.files.com'
      mock.add('a.txt', 'a')
      expect(await listAll(s, folder('/'))).toHaveLength(1)
      expect(mock.count(/demo\.files\.com.*folders/)).toBe(1)
      await listAll(s, folder('/'))
      expect(mock.count(/demo\.files\.com.*folders/)).toBe(1)
    })
    it('does not send credentials to a foreign region host', async () => {
      mock.region = 'files.com.example.net'
      await expect(open(mock)).rejects.toMatchObject({ code: 'access-denied' })
      expect(mock.count(/example\.net/)).toBe(0)
      mock.region = undefined
    })
    it('does not take credentials along when it is redirected', async () => {
      const entry = mock.add('a.json', '[]')
      mock.injected.push({ match: /folders/, status: 302, headers: { location: sign(`https://${DOWNLOADS}/a.json?versionId=${entry.version}`) } })
      expect(await listAll(s, folder('/'))).toEqual([])
      expect(mock.count(/files-downloads/)).toBe(1)
      mock.injected.push({ match: /sessions/, status: 307, headers: { location: `https://${DOWNLOADS}/login` } })
      await expect(open(mock)).rejects.toMatchObject({ name: 'BackendError' })
      expect(mock.count(/files-downloads/)).toBe(1)
    })
    it('keeps secrets out of the transcript', async () => {
      const { session, context } = await open(mock)
      const id = [...mock.sessions].at(-1)!
      mock.add('a.txt', 'a')
      await readAll(await session.features.read(file('/a.txt')))
      const lines = context.lines.map(l => l.line).join('\n')
      expect(lines).not.toContain(id)
      expect(lines).not.toContain('vroom')
      expect(lines).not.toMatch(/X-Amz-Signature=[0-9a-f]/)
      await session.close()
    })
  })

  it('maps the attributes', async () => {
    const entry = mock.add('dir/a.txt', 'hello')
    entry.provided = '2020-02-29T12:34:56Z'; entry.created = '2019-01-01T00:00:00Z'; entry.metadata = { a: 'b' }
    const [item] = await listAll(s, folder('/dir'))
    expect(item).toMatchObject({
      path: '/dir/a.txt', name: 'a.txt', type: 'file',
      attributes: { size: 5, modified: Date.UTC(2020, 1, 29, 12, 34, 56), created: Date.UTC(2019, 0, 1), checksum: { algorithm: 'md5', hash: createHash('md5').update('hello').digest('hex') }, contentType: 'text/plain', region: 'us-east-1', metadata: { a: 'b' }, readable: true, writable: true },
    })
    const [dir] = await listAll(s, folder('/'))
    expect(dir!.type).toBe('directory')
    expect(dir!.attributes.size).toBeUndefined()
    // The server ignores case and accents but knows the real name.
    expect(await f.stat(file('/DIR/Á.TXT'))).toMatchObject({ path: '/dir/a.txt' })
  })

  it('downloads ranges at the end of the file', async () => {
    mock.add('a.txt', 'hello'); mock.add('empty.txt', '')
    expect((await readAll(await f.read(file('/a.txt'), { offset: 5 }))).length).toBe(0)
    expect((await readAll(await f.read(file('/a.txt'), { offset: 3, length: 100 }))).toString()).toBe('lo')
    expect((await readAll(await f.read(file('/a.txt'), { length: 0 }))).length).toBe(0)
    expect((await readAll(await f.read(file('/empty.txt'), { length: 10 }))).length).toBe(0)
    await expect(f.read(file('/missing.txt'))).rejects.toMatchObject({ code: 'not-found' })
  })

  describe('upload', () => {
    it('stores date and metadata', async () => {
      const modified = Date.UTC(2020, 1, 29, 12, 34, 56)
      const result = await put('/a.txt', 'hello', { modified, metadata: { project: 'x' } })
      expect(result).toMatchObject({ ref: { path: '/a.txt', type: 'file' }, attributes: { size: 5, modified, metadata: { project: 'x' } } })
      expect(mock.at('a.txt')).toMatchObject({ provided: '2020-02-29T12:34:56Z', metadata: { project: 'x' } })
    })
    it.each([[0, 1], [5 * 1024 * 1024 - 1, 1], [5 * 1024 * 1024, 1], [5 * 1024 * 1024 + 1, 2], [12_000_000, 3]])('splits streams of unknown size: %i bytes', async (size, parts) => {
      const data = randomBytes(size)
      await f.write!(file('/a.bin'), Readable.from(chunksOf(data, 700_001), { objectMode: false }), {})
      expect(digest(mock.at('a.bin')!.data)).toBe(digest(data))
      expect(mock.count(/PUT/)).toBe(parts)
    })
    it('streams parts that are too large for memory', async () => {
      mock.partSize = 68_000_000
      const data = randomBytes(70_500_000)
      const send = (size: number) => f.write!(file('/a.bin'), Readable.from(chunksOf(data, 1_000_001), { objectMode: false }), { size })
      await send(data.length)
      expect(mock.count(/PUT/)).toBe(2)
      expect(digest(mock.at('a.bin')!.data)).toBe(digest(data))
      await expect(send(data.length + 1)).rejects.toMatchObject({ code: 'interoperability' })
      await expect(send(data.length - 1)).rejects.toMatchObject({ code: 'interoperability' })
    })
    it('sends the whole file at once when the storage wants it', async () => {
      mock.whole = true
      const data = randomBytes(12_000_000)
      await f.write!(file('/a.bin'), bufferStream(data), { size: data.length })
      expect(mock.count(/PUT/)).toBe(1)
      expect(digest(mock.at('a.bin')!.data)).toBe(digest(data))
    })
    it('leaves the old file alone until the new one is complete', async () => {
      mock.add('a.txt', 'old')
      await expect(f.write!(file('/a.txt'), bufferStream('four'), { size: 5 })).rejects.toMatchObject({ code: 'interoperability' })
      await expect(f.write!(file('/a.txt'), bufferStream('four'), { size: 3 })).rejects.toMatchObject({ code: 'interoperability' })
      const broken = Readable.from((async function* () { yield Buffer.from('ab'); throw Object.assign(new Error('gone'), { code: 'EIO' }) })(), { objectMode: false })
      await expect(f.write!(file('/a.txt'), broken, { size: 5 })).rejects.toMatchObject({ code: 'local-io' })
      const abort = new AbortController()
      const stalled = new Readable({ read() { if (!abort.signal.aborted) setTimeout(() => abort.abort(), 20) } })
      stalled.push('a')
      await expect(f.write!(file('/a.txt'), stalled, { size: 5, signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(stalled.destroyed).toBe(true)
      expect(mock.text('a.txt')).toBe('old')
    })
    it('repeats a failed part but not an uncertain completion', async () => {
      const { session } = await open(mock, { options: { 'connection.retry': '1' } })
      mock.injected.push({ match: /PUT/, status: 503, headers: { 'retry-after': '0.05' } }, { match: /POST .*\/files\/a/, status: 429, type: 'rate-limited/too-many-requests', headers: { 'retry-after': '0.05' } })
      await session.features.write!(file('/a.txt'), bufferStream('hello'), { size: 5 })
      expect(mock.text('a.txt')).toBe('hello')
      const before = mock.count(/POST .*\/files\/a/)
      mock.injected.push({ match: /POST .*\/files\/a/, status: 0, after: true })
      await expect(session.features.write!(file('/a.txt'), bufferStream('again'), { size: 5 })).rejects.toMatchObject({ code: 'connection-lost' })
      expect(mock.count(/POST .*\/files\/a/)).toBe(before + 1)
      await session.close()
    })
    it.each(['a\\b', 'zero\u200bwidth', '   '])('refuses the name %j', async name => {
      mock.add('ok.txt', 'x')
      await expect(put(`/${name}`, 'x')).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(f.mkdir!(folder(`/${name}`))).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(f.move!.run(file('/ok.txt'), file(`/${name}`))).rejects.toMatchObject({ code: 'invalid-filename' })
    })
    it('allows trailing spaces for files only', async () => {
      await put('/a.txt ', 'x')
      expect(mock.text('a.txt ')).toBe('x')
      await expect(f.mkdir!(folder('/dir '))).rejects.toMatchObject({ code: 'invalid-filename' })
    })
  })

  describe('multipart', () => {
    const data = randomBytes(18_000_000)
    const send = async (upload: Awaited<ReturnType<NonNullable<Session['features']['multipart']>['create']>>, size: number, n: number) => {
      const chunk = data.subarray((n - 1) * size, n * size)
      return f.multipart!.uploadPart(upload, n, bufferStream(chunk), { offset: (n - 1) * size, size: chunk.length })
    }
    it('sends parts in parallel and completes after a restart', async () => {
      const mp = f.multipart!
      const size = mp.partSize(data.length)
      const modified = Date.UTC(2020, 0, 1)
      const upload = JSON.parse(JSON.stringify(await mp.create(file('/a.bin'), { size: data.length, modified, metadata: { a: 'b' } })))
      expect(upload.partSize).toBeUndefined()
      const parts = await Promise.all([3, 1, 2].map(n => send(upload, size, n)))
      const { session } = await open(mock)
      const result = await session.features.multipart!.complete(upload, parts)
      expect(result.attributes).toMatchObject({ size: data.length, modified, metadata: { a: 'b' } })
      expect(digest(mock.at('a.bin')!.data)).toBe(digest(data))
      await session.close()
    })
    it('follows the plan of a remote mount', async () => {
      mock.remote = true
      const mp = f.multipart!
      const upload = await mp.create(file('/a.bin'), { size: data.length })
      expect(upload).toMatchObject({ parallel: false, partSize: data.length })
      const part = await send(upload, data.length, 1)
      expect(mock.count(/PUT/)).toBe(4)
      await mp.complete(upload, [part])
      expect(digest(mock.at('a.bin')!.data)).toBe(digest(data))
      // The first answer reports that the server is still busy.
      expect(mock.count(/POST .*\/files\/a\.bin/)).toBe(2)
      await put('/b.txt', 'small')
      expect(mock.text('b.txt')).toBe('small')
    })
    it('creates parts within the limits of the storage', () => {
      const mp = f.multipart!
      for (const size of [mp.threshold, 5e9, 5e12]) {
        expect(mp.partSize(size)).toBeGreaterThanOrEqual(mp.minPartSize)
        expect(Math.ceil(size / mp.partSize(size))).toBeLessThanOrEqual(mp.maxParts)
      }
    })
  })

  describe('organising', () => {
    it('replaces the target only when asked to', async () => {
      mock.add('a.txt', 'a'); mock.add('b.txt', 'b')
      await expect(f.move!.run(file('/a.txt'), file('/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
      await f.copy!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })
      expect(mock.text('b.txt')).toBe('a')
      expect((await f.move!.run(file('/a.txt'), file('/A.txt'))).name).toBe('A.txt')
    })
    it('waits for operations in the background', async () => {
      mock.background = 'completed'
      mock.add('dir/x.txt', 'x')
      const moved = await f.move!.run(folder('/dir'), folder('/new'))
      expect(moved).toMatchObject({ path: '/new', type: 'directory' })
      expect(mock.text('new/x.txt')).toBe('x')
      mock.background = 'failed'
      await expect(f.copy!.run(folder('/new'), folder('/copy'))).rejects.toMatchObject({ message: 'The disk is on fire.', path: '/new' })
    })
    it('reports existing folders and missing parents', async () => {
      mock.add('dir')
      await expect(f.mkdir!(folder('/dir'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(f.mkdir!(folder('/missing/dir'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(put('/missing/a.txt', 'x')).rejects.toMatchObject({ code: 'not-found' })
      await expect(f.delete!.run([folder('/')])).rejects.toMatchObject({ code: 'access-denied' })
    })
  })

  it('replaces metadata', async () => {
    mock.add('a.txt', 'a').metadata = { old: '1' }
    await f.metadata!.set(file('/a.txt'), { new: '2' })
    expect(await f.metadata!.get(file('/a.txt'))).toEqual({ new: '2' })
    await f.metadata!.set(file('/a.txt'), {})
    expect(await f.metadata!.get(file('/a.txt'))).toEqual({})
  })

  it('waits for checksums only while they may still appear', async () => {
    const entry = mock.add('a.txt', 'hello')
    mock.checksumDelay = 1
    expect(await f.checksum!(file('/a.txt'), 'sha1')).toEqual({ algorithm: 'sha1', hash: createHash('sha1').update('hello').digest('hex') })
    expect(await f.checksum!(file('/a.txt'), 'crc32')).toEqual({ algorithm: 'crc32', hash: '00000000' })
    expect(await f.checksum!(file('/a.txt'), 'sha512')).toBeUndefined()
    mock.checksumDelay = undefined
    entry.mtime = '2020-01-01T00:00:00Z'
    const before = mock.log.length
    expect(await f.checksum!(file('/a.txt'))).toBeUndefined()
    expect(mock.log).toHaveLength(before + 1)
  })

  it('searches in subfolders', async () => {
    mock.pageSize = 1
    mock.add('a/b/report.txt', 'x'); mock.add('a/Report 2.pdf', 'x'); mock.add('report.txt', 'x')
    expect((await collect(f.search!(folder('/a'), 'report'))).map(i => i.path).sort()).toEqual(['/a/Report 2.pdf', '/a/b/report.txt'])
    expect((await collect(f.search!(folder('/'), 'rep*.txt')))).toEqual([])
    expect((await collect(f.search!(folder('/'), '*report.txt'))).map(i => i.path).sort()).toEqual(['/a/b/report.txt', '/report.txt'])
    expect(await collect(f.search!(folder('/'), '*'))).toEqual([])
  })

  it('locks files', async () => {
    mock.add('a.txt', 'a')
    const token = await f.lock!.lock(file('/a.txt'))
    expect(mock.locks).toMatchObject([{ path: 'a.txt', token }])
    await expect(f.lock!.lock(file('/a.txt'))).rejects.toMatchObject({ code: 'locked' })
    await f.lock!.unlock(file('/a.txt'), token)
    expect(mock.locks).toEqual([])
  })

  it('creates share links for downloads and uploads', async () => {
    mock.add('dir/a.txt', 'a')
    const expires = Date.UTC(2040, 0, 1)
    expect(await f.share!.download!.create(file('/dir/a.txt'), { password: 'Secret123', expires })).toEqual({ kind: 'share', url: `https://${SITE}/f/1`, label: 'Share Link', expires })
    expect(mock.bundles[0]).toEqual({ paths: ['dir/a.txt'], permissions: 'read', password: 'Secret123', expires_at: '2040-01-01T00:00:00.000Z' })
    expect(await f.share!.upload!.create(folder('/dir'))).toEqual({ kind: 'share', url: `https://${SITE}/f/2`, label: 'Upload Link' })
    expect(f.share!.upload!.supported(file('/dir/a.txt'))).toBe(false)
  })

  it.each([
    [401, 'not-authenticated/locked-out', 'access-denied'], [403, 'not-authorized/read-permission-required', 'access-denied'],
    [429, 'rate-limited/too-many-requests', 'retriable'], [503, 'service-unavailable/migration-in-progress', 'retriable'],
    [422, 'processing-failure/folder-locked', 'locked'], [422, 'processing-failure/filename-too-long', 'invalid-filename'],
  ])('maps %i %s to %s', async (status, type, expected) => {
    mock.injected.push({ match: /folders/, status, type, headers: { 'retry-after': '3' } }, { match: /folders/, status, type, headers: { 'retry-after': '3' } })
    await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: expected, status, message: 'Injected', retryAfter: 3000 })
  })
})

function* chunksOf(data: Buffer, size: number): Generator<Buffer> { for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size) }
