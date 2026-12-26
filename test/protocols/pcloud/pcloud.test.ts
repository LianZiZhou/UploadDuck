import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { Host, PathRef, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { apiError } from '../../../src/protocols/pcloud/errors.ts'
import { protocol } from '../../../src/protocols/pcloud/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { PCloudMock } from './mock.ts'

const descriptor = protocol.descriptors[0]!
const MIB = 1024 * 1024
let uuid = 0

async function connect(mock: PCloudMock, options: TestContextOptions = {}, host: Partial<Host> = {}): Promise<{ s: Session; context: TestContext }> {
  const context = createTestContext({ connector: mock.connector, ...options })
  // The region is remembered per bookmark.
  const s = protocol.createSession(testHost(descriptor, { uuid: `bookmark-${uuid++}`, hostname: descriptor.defaultHostname!, ...host }), descriptor, context)
  await s.connect()
  return { s, context }
}
const credentials = (mock: PCloudMock) => ({ username: mock.email, password: mock.password })
const text = async (s: Session, ref: PathRef) => (await readAll(await s.features.read(ref))).toString()
const put = (s: Session, path: string, data: string, options = {}) => s.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data), ...options })

for (const [region, login] of [['us', 'password'], ['eu', 'oauth']] as const) {
  const mock = new PCloudMock(region)
  conformance(`pCloud ${region} with ${login}`, {
    async connect() { await mock.start(); return (await connect(mock, login === 'password' ? { credentials: credentials(mock) } : {})).s },
    async teardown() { await mock.stop(); expect(mock.violations).toEqual([]) },
  })
}

describe('pCloud', () => {
  const mocks: PCloudMock[] = []
  const sessions: Session[] = []
  const start = async (region: 'us' | 'eu' = 'us', setup: Partial<Pick<PCloudMock, 'tfa' | 'oauthRestricted' | 'quota' | 'oauthToken'>> = {}) => {
    const mock = await Object.assign(new PCloudMock(region), setup).start()
    mocks.push(mock)
    return mock
  }
  const open = async (mock: PCloudMock, options: TestContextOptions = { credentials: credentials(mock) }, host?: Partial<Host>) => {
    const result = await connect(mock, options, host)
    sessions.push(result.s)
    return result
  }
  afterEach(async () => {
    for (const s of sessions.splice(0)) await s.close()
    for (const mock of mocks.splice(0)) { await mock.stop(); expect(mock.violations).toEqual([]) }
  })

  describe('login', () => {
    it('finds the region of an OAuth token and offers what applications may do', async () => {
      const mock = await start('eu')
      const { s, context } = await open(mock, {})
      expect(mock.requests.filter(r => r.method === 'userinfo').map(r => r.host)).toEqual(['api.pcloud.com', 'eapi.pcloud.com'])
      expect(mock.requests.every(r => r.authorization === 'Bearer test-token' && !('auth' in r.query))).toBe(true)
      expect(context.saved).toEqual([{ username: mock.email, oauth: { accessToken: 'test-token', refreshToken: 'test-refresh' } }])
      expect(s.features.versioning).toBeUndefined()
      expect(JSON.stringify(context.lines)).not.toContain('test-token')
    })
    it('offers revisions to an application when pCloud allows them', async () => {
      expect((await open(await start('us', { oauthRestricted: false }), {})).s.features.versioning).toBeDefined()
    })
    it('authorises again after the token was revoked', async () => {
      const mock = await start('us', { oauthToken: 'second' })
      const refreshed: string[] = []
      const { s } = await open(mock, { oauth: { refresh: async (_h, _d, _c, tokens) => { refreshed.push(tokens.accessToken); return { accessToken: 'second' } } } })
      expect(refreshed).toEqual(['test-token'])
      mock.oauthToken = 'third'
      await expect(s.features.stat(file('/x'))).rejects.toMatchObject({ code: 'expired-token' })
    })
    it('sends a digest instead of the password and logs out at the end', async () => {
      const mock = await start('eu')
      const { s, context } = await open(mock)
      expect(mock.sessions.size).toBe(1)
      const token = [...mock.sessions][0]!
      await s.close()
      expect(mock.sessions.size).toBe(0)
      const log = JSON.stringify(context.lines)
      for (const secret of [token, mock.password, 'passworddigest']) expect(log).not.toContain(secret)
      expect(context.saved).toMatchObject([{ username: mock.email, password: mock.password }])
    })
    it('remembers the region of a bookmark', async () => {
      const mock = await start('eu')
      await open(mock, undefined, { uuid: 'same' })
      mock.requests.length = 0
      await open(mock, undefined, { uuid: 'same' })
      expect(new Set(mock.requests.map(r => r.host))).toEqual(new Set(['eapi.pcloud.com']))
    })
    it('asks for the password again after a failure', async () => {
      const mock = await start()
      const { s, context } = await open(mock, { credentials: { username: mock.email, password: 'wrong' }, answers: [credentials(mock)] })
      expect(s.connected).toBe(true)
      expect(context.prompts).toMatchObject([{ reason: 'Log in failed.', fields: { username: { value: mock.email } } }])
      await expect(open(mock, { credentials: { username: mock.email } })).rejects.toMatchObject({ code: 'login-canceled' })
    })
    it.each(['token', 'repeat'] as const)('asks for the code of the second factor (%s)', async tfa => {
      const mock = await start('eu', { tfa })
      const { context } = await open(mock, { credentials: credentials(mock), answers: [{ password: ' 123456 ' }] })
      expect(context.prompts).toMatchObject([{ title: 'Two-Factor Authentication' }])
      expect(context.saved).toMatchObject([{ password: mock.password }])
    })
    it('does not try to log in again and again when pCloud limits the attempts', async () => {
      const mock = await start()
      mock.failures.push({ method: 'userinfo', result: 4000 })
      await expect(open(mock)).rejects.toMatchObject({ code: 'retriable', message: 'Too many login tries from this IP address.' })
      expect(mock.requests.filter(r => r.method === 'userinfo').length).toBe(1)
    })
    it('reports an expired session', async () => {
      const mock = await start()
      const { s } = await open(mock)
      mock.sessions.clear()
      await expect(s.features.stat(file('/x'))).rejects.toMatchObject({ code: 'expired-token' })
    })
  })

  it('repeats requests after temporary failures', async () => {
    const mock = await start()
    const { s } = await open(mock, { credentials: credentials(mock), options: { 'connection.retry': '1' } })
    mock.failures.push({ method: 'listfolder', result: 5000 })
    expect(await listAll(s, folder('/'))).toEqual([])
    mock.failures.push({ method: 'listfolder', result: 2003 })
    await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: 'access-denied', status: 2003 })
  })
  it('maps errors', () => {
    const codes = Object.fromEntries([1000, 1004, 1900, 2000, 2001, 2003, 2004, 2008, 2009, 2055, 2094, 2999, 3006, 4000, 5002, 6000, 7001].map(result => [result, apiError({ result, error: 'x' }).code]))
    expect(codes).toEqual({
      1000: 'login-failure', 1004: 'invalid-argument', 1900: 'retriable', 2000: 'login-failure', 2001: 'invalid-filename', 2003: 'access-denied', 2004: 'conflict',
      2008: 'quota-exceeded', 2009: 'not-found', 2055: 'not-found', 2094: 'expired-token', 2999: 'invalid-argument', 3006: 'unsupported', 4000: 'retriable', 5002: 'retriable',
      6000: 'interoperability', 7001: 'access-denied',
    })
  })

  it('reads attributes and 64 bit ids', async () => {
    const mock = await start()
    const node = mock.add('/a.txt', 'content')
    Object.assign(mock.add('/Shared'), { shared: { canread: true, canmodify: false, candelete: false } })
    const { s } = await open(mock)
    const items = await listAll(s, folder('/'))
    expect(items[0]).toMatchObject({ path: '/a.txt', type: 'file', fileId: node.id, attributes: { size: 7, modified: node.modified * 1000, created: node.created * 1000, contentType: 'application/octet-stream' } })
    expect(BigInt(items[0]!.fileId!)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))
    expect(items[0]!.attributes.etag).toMatch(/^\d{19,20}$/)
    expect(items[1]).toMatchObject({ path: '/Shared', type: 'directory', attributes: { readable: true, writable: false } })
    await expect(put(s, '/Shared/x', 'x')).rejects.toMatchObject({ code: 'access-denied', path: '/Shared/x' })
    // The id finds the file after somebody else has renamed it.
    node.name = 'renamed.txt'
    expect(await text(s, items[0]!)).toBe('content')
  })
  it('distinguishes a file from a folder with the same name', async () => {
    const mock = await start()
    mock.add('/same', 'x'); mock.add('/same')
    const { s } = await open(mock)
    expect((await s.features.stat(file('/same'))).type).toBe('file')
    expect((await s.features.stat(folder('/same'))).type).toBe('directory')
    await s.features.delete!.run([folder('/same')])
    expect((await listAll(s, folder('/'))).map(i => i.type)).toEqual(['file'])
  })
  it('uses another download server when the first one is down', async () => {
    const mock = await start()
    mock.add('/a', 'x')
    mock.brokenHosts.add('c63.pcloud.com')
    const { s } = await open(mock)
    expect(await text(s, file('/a'))).toBe('x')
    mock.brokenHosts.add('c1.pcloud.com')
    const other = (await open(mock)).s // without an open connection to that server
    await expect(text(other, file('/a'))).rejects.toMatchObject({ code: 'connection-refused' })
  })
  it('handles ranges at the end of a file', async () => {
    const mock = await start()
    mock.add('/a', '0123')
    const { s } = await open(mock)
    const range = async (offset: number, length?: number) => (await readAll(await s.features.read(file('/a'), { offset, ...(length !== undefined && { length }) }))).toString()
    expect([await range(4), await range(2, 0), await range(3, 100)]).toEqual(['', '', '3'])
    mock.ignoreRanges = true
    await expect(range(1)).rejects.toMatchObject({ code: 'interoperability' })
  })

  describe('uploads', () => {
    it('sets dates and returns id and checksum', async () => {
      const mock = await start('eu')
      const { s } = await open(mock)
      const modified = Date.UTC(2015, 5, 6, 7, 8, 9), created = Date.UTC(2014, 1, 1)
      const result = await put(s, '/ä "q" +&%.txt', 'abc', { modified, created })
      const sha256 = createHash('sha256').update('abc').digest('hex')
      expect(result).toMatchObject({ ref: { path: '/ä "q" +&%.txt', fileId: mock.find('/ä "q" +&%.txt')!.id }, attributes: { modified, created, size: 3, checksum: { algorithm: 'sha256', hash: sha256 } } })
      expect((await put(s, '/empty "q" ü.txt', '', { modified })).attributes).toMatchObject({ size: 0, modified })
      expect(mock.find('/empty "q" ü.txt')).toBeDefined()
      expect(await s.features.checksum!(file('/ä "q" +&%.txt'))).toEqual({ algorithm: 'sha256', hash: sha256 })
      expect((await s.features.checksum!(file('/ä "q" +&%.txt'), 'sha1'))?.hash).toBe(createHash('sha1').update('abc').digest('hex'))
      expect(await s.features.checksum!(file('/ä "q" +&%.txt'), 'md5')).toBeUndefined()
    })
    it('compares checksums', async () => {
      const { s } = await open(await start())
      await expect(put(s, '/a', 'abc', { checksum: { algorithm: 'sha1', hash: '0'.repeat(40) } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      await put(s, '/a', 'abc', { checksum: { algorithm: 'sha1', hash: createHash('sha1').update('abc').digest('hex') } })
      await put(s, '/a', 'abc', { checksum: { algorithm: 'crc32c', hash: '00000000' } })
    })
    it('stores streams of unknown size in chunks', async () => {
      const mock = await start()
      const { s } = await open(mock)
      const data = randomBytes(17 * MIB + 5)
      const modified = 1e12
      const result = await s.features.write!(file('/big'), Readable.from([data.subarray(0, 100), data.subarray(100)]), { modified })
      expect(mock.requests.filter(r => r.method === 'upload_write').map(r => [r.query.uploadoffset, r.length])).toEqual([['0', 8 * MIB], [String(8 * MIB), 8 * MIB], [String(16 * MIB), MIB + 5]])
      expect(mock.find('/big')!.data.equals(data)).toBe(true)
      expect(result.attributes).toMatchObject({ size: data.length, modified, checksum: { algorithm: 'sha1' } })
      expect((await s.features.write!(file('/none'), Readable.from([]), {})).attributes.size).toBe(0)
      expect(mock.uploads.size).toBe(0)
    })
    it('discards the session when the source fails', async () => {
      const mock = await start()
      const { s } = await open(mock)
      const broken = Readable.from((async function* () { yield randomBytes(9 * MIB); throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })())
      await expect(s.features.write!(file('/x'), broken, {})).rejects.toMatchObject({ message: 'reset' })
      expect(mock.uploads.size).toBe(0)
      expect(mock.find('/x')).toBeUndefined()
    })
    it('continues an interrupted upload in another connection', async () => {
      const mock = await start()
      const data = randomBytes(2 * MIB + 7)
      const first = await open(mock), mp = first.s.features.multipart!
      const modified = Date.UTC(2012, 0, 1)
      const checksum = { algorithm: 'sha1' as const, hash: createHash('sha1').update(data).digest('hex') }
      const upload = JSON.parse(JSON.stringify(await mp.create(file('/large'), { size: data.length, modified, checksum })))
      const part = (s: Session, n: number, from: number, to: number) => s.features.multipart!.uploadPart(upload, n, bufferStream(data.subarray(from, to)), { offset: from, size: to - from })
      const one = await part(first.s, 1, 0, MIB)
      await first.s.close()
      const { s } = await open(mock)
      await expect(s.features.multipart!.complete(upload, [one, { number: 2, size: 7 }])).rejects.toMatchObject({ code: 'interoperability' })
      const two = await part(s, 2, MIB, data.length)
      const result = await s.features.multipart!.complete(upload, [one, two])
      expect(result.attributes).toMatchObject({ size: data.length, modified })
      expect(mock.find('/large')!.data.equals(data)).toBe(true)
      await expect(part(s, 1, 0, 5)).rejects.toMatchObject({ code: 'not-found' })
      await s.features.multipart!.abort(upload)
    })
    it('reports a full account and missing folders', async () => {
      const { s } = await open(await start('us', { quota: 10 }))
      await expect(put(s, '/a', '12345678901')).rejects.toMatchObject({ code: 'quota-exceeded' })
      await expect(put(s, '/no/a', 'x')).rejects.toMatchObject({ code: 'not-found' })
      await put(s, '/a', '1234')
      expect(await s.features.quota!()).toEqual({ used: 4, available: 6 })
    })
  })

  it('asks before replacing files and folders', async () => {
    const mock = await start()
    for (const p of ['/a', '/b']) mock.add(p, p)
    for (const p of ['/x', '/y']) { mock.add(p); mock.add(p + '/f', p); mock.add(p + '/only' + p.slice(1), p) }
    const { s } = await open(mock), { move, copy } = s.features
    await expect(move!.run(file('/a'), file('/b'))).rejects.toMatchObject({ code: 'conflict' })
    await expect(copy!.run(file('/a'), file('/b'))).rejects.toMatchObject({ code: 'conflict' })
    await expect(move!.run(folder('/x'), folder('/y'))).rejects.toMatchObject({ code: 'conflict' })
    await expect(copy!.run(folder('/x'), folder('/y'))).rejects.toMatchObject({ code: 'conflict' })
    for (const feature of [move!, copy!]) await expect(feature.run(folder('/x'), folder('/x/y'))).rejects.toMatchObject({ code: 'invalid-argument' })
    await copy!.run(folder('/x'), folder('/y'), { overwrite: true })
    expect((await listAll(s, folder('/y'))).map(i => i.name).sort()).toEqual(['f', 'onlyx', 'onlyy'])
    expect(await text(s, file('/y/f'))).toBe('/x')
    await copy!.run(folder('/x'), folder('/new'))
    expect((await listAll(s, folder('/new'))).map(i => i.name).sort()).toEqual(['f', 'onlyx'])
    await move!.run(folder('/new'), folder('/y'), { overwrite: true })
    expect((await listAll(s, folder('/y'))).map(i => i.name).sort()).toEqual(['f', 'onlyx'])
    expect(move!.supported(folder('/'), folder('/z'))).toBe(false)
  })
  it('changes dates of files without changing the content', async () => {
    const mock = await start()
    const node = mock.add('/a', 'x')
    mock.add('/d')
    const { s } = await open(mock)
    await s.features.timestamps!.set(await s.features.stat(file('/a')), { created: 1e12 })
    await s.features.timestamps!.set(await s.features.stat(file('/a')), { modified: 1.1e12 })
    expect(mock.find('/a')).toBe(node)
    expect(node).toMatchObject({ created: 1e9, modified: 1.1e9, revisions: [] })
    await expect(s.features.timestamps!.set(folder('/d'), { modified: 1e12 })).rejects.toMatchObject({ code: 'unsupported' })
  })

  describe('trash', () => {
    it('lists, restores and clears deleted items', async () => {
      const mock = await start()
      mock.add('/a', 'x'); mock.add('/d'); mock.add('/d/f', 'y')
      const { s } = await open(mock)
      await s.features.delete!.trash!([file('/a'), await s.features.stat(folder('/d'))])
      expect(await listAll(s, folder('/'))).toEqual([])
      const versions = async (ref: PathRef) => { const out = []; for await (const c of s.features.list(ref, { versions: true })) out.push(...c); return out }
      const [a, d] = await versions(folder('/'))
      expect(a).toMatchObject({ path: '/a', type: 'file', versionId: 'trash', attributes: { trashed: true } })
      expect(await versions(d!)).toMatchObject([{ path: '/d/f', attributes: { trashed: true } }])
      await s.features.versioning!.revert!(d!)
      expect(await text(s, file('/d/f'))).toBe('y')
      await s.features.delete!.run([a!])
      expect(await versions(folder('/'))).toMatchObject([{ path: '/d' }])
      await expect(s.features.delete!.run([a!])).rejects.toMatchObject({ code: 'not-found' })
    })
    it('is emptied when deleting permanently, as far as the login permits', async () => {
      const mock = await start()
      for (const p of ['/a', '/b']) mock.add(p, 'x')
      mock.add('/d')
      const { s } = await open(mock)
      await s.features.delete!.run([await s.features.stat(file('/a')), file('/b'), folder('/d')])
      expect(mock.requests.filter(r => r.method === 'trash_clear').length).toBe(3)
      expect(mock.root.children).toEqual([])
      mock.add('/c', 'x')
      const app = (await open(mock, {})).s
      await app.features.delete!.run([await app.features.stat(file('/c'))])
      expect(mock.root.children).toMatchObject([{ name: 'c', deleted: true }])
      await expect(app.features.delete!.run([{ ...file('/c'), fileId: mock.root.children[0]!.id, versionId: 'trash' }])).rejects.toMatchObject({ code: 'unsupported' })
      await expect(s.features.delete!.run([folder('/')])).rejects.toMatchObject({ code: 'unsupported' })
    })
  })
  it('has revisions', async () => {
    const mock = await start()
    const { s } = await open(mock), versioning = s.features.versioning!
    for (const [i, content] of ['one', 'two', 'three'].entries()) await put(s, '/a', content, { modified: 1e12 + i * 1000 })
    const versions = await versioning.versions(file('/a'))
    expect(versions.map(v => [v.attributes.size, v.attributes.modified, v.attributes.previousVersion])).toEqual([[3, 1e12 + 1000, true], [3, 1e12, true]])
    expect(await text(s, versions[1]!)).toBe('one')
    expect((await s.features.checksum!(versions[1]!, 'sha1'))?.hash).toBe(createHash('sha1').update('one').digest('hex'))
    await s.features.copy!.run(versions[0]!, file('/copy'))
    expect(await text(s, file('/copy'))).toBe('two')
    await versioning.revert!(versions[1]!)
    expect(await text(s, file('/a'))).toBe('one')
    expect(versioning.deletable).toBe(false)
    await expect(s.features.delete!.run([versions[0]!])).rejects.toMatchObject({ code: 'unsupported' })
    expect(mock.find('/a')).toBeDefined()
  })
  it('creates public and upload links', async () => {
    const mock = await start()
    mock.add('/a', 'x'); mock.add('/secret project')
    const { s, context } = await open(mock), { download, upload } = s.features.share!
    const expires = Date.UTC(2030, 0, 1)
    expect(await download!.create(file('/a'), { password: 'link secret', expires })).toMatchObject({ kind: 'share', url: 'https://my.pcloud.com/#page=publink&code=code1', expires })
    await download!.create(folder('/secret project'))
    expect(await upload!.create(folder('/secret project'), { expires })).toMatchObject({ kind: 'share', url: 'https://my.pcloud.com/#page=puplink&code=code3' })
    expect(mock.links).toMatchObject([{ password: 'link secret', expire: expires / 1000 }, { target: { name: 'secret project' } }, { expire: expires / 1000 }])
    expect(mock.links[2]!.comment).not.toContain('secret')
    expect(JSON.stringify(context.lines)).not.toMatch(/link.secret/)
    await expect(upload!.create(folder('/secret project'), { password: 'x' })).rejects.toMatchObject({ code: 'unsupported' })
    expect([download!.supported(folder('/')), upload!.supported(file('/a')), upload!.supported(folder('/secret project'))]).toEqual([false, false, true])
  })
  it('searches with a single request', async () => {
    const mock = await start()
    for (const p of ['/d', '/d/e']) mock.add(p)
    for (const p of ['/d/note.txt', '/d/e/Notes.md', '/other']) mock.add(p, 'x')
    const { s } = await open(mock)
    mock.requests.length = 0
    const search = async (query: string) => { const out: string[] = []; for await (const c of s.features.search!(folder('/d'), query)) out.push(...c.map(i => i.path)); return out }
    expect((await search('note')).sort()).toEqual(['/d/e/Notes.md', '/d/note.txt'])
    expect(await search('*.md')).toEqual(['/d/e/Notes.md'])
    expect(mock.requests.length).toBe(2)
  })
  it('cancels a running download', async () => {
    const mock = await start()
    mock.add('/big', 'x'.repeat(5 * MIB))
    const { s } = await open(mock)
    const controller = new AbortController()
    const stream = await s.features.read(file('/big'), { signal: controller.signal })
    await expect((async () => { for await (const _ of stream) controller.abort() })()).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
    await expect(listAll(s, folder('/'))).resolves.toHaveLength(1)
  })
  it('reports a download that breaks off', async () => {
    const mock = await start()
    mock.add('/big', 'x'.repeat(5 * MIB))
    mock.breakDownloads = true
    const { s } = await open(mock)
    await expect(text(s, file('/big'))).rejects.toMatchObject({ name: 'BackendError', code: 'connection-lost' })
  })
  it('has no modifying features on a read-only connection', async () => {
    const mock = await start()
    const { features } = (await open(mock, undefined, { readOnly: true })).s
    expect(Object.keys(features).sort()).toEqual(['checksum', 'home', 'list', 'quota', 'read', 'search', 'stat', 'versioning'])
    expect(features.versioning!.revert).toBeUndefined()
  })
  it('can be connected again after closing', async () => {
    const mock = await start()
    const { s } = await open(mock)
    await s.close(); await s.close()
    expect(s.connected).toBe(false)
    await s.connect()
    await s.ping!()
    expect(await listAll(s, folder('/'))).toEqual([])
  })
})
