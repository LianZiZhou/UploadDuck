import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OAuthTokens, ProtocolDescriptor, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/storegate/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { MockStoregate, PART } from './mock.ts'
import { checkStalledDownload, checkStalledUpload, STALLED_SIZE, StalledServer } from './stalls.ts'

const ROOT = '/My files'
const descriptor = protocol.descriptors[0]!

function descriptorFor(server: MockStoregate): ProtocolDescriptor {
  return { ...descriptor, secure: server.origin.startsWith('https:'), oauth: { ...descriptor.oauth!, tokenUrl: `${server.origin}/identity/core/connect/token` } }
}
async function open(server: MockStoregate, options: TestContextOptions = {}): Promise<{ session: Session; context: TestContext }> {
  const context = createTestContext(options)
  const d = descriptorFor(server)
  const session = protocol.createSession(testHost(d, { port: server.port }), d, context)
  await session.connect()
  return { session, context }
}
const text = async (stream: Readable | Promise<Readable>) => (await readAll(await stream)).toString()

const shared = new MockStoregate()
conformance('storegate', {
  root: ROOT,
  connect: async () => (await open(await shared.start())).session,
  teardown: async () => { await shared.stop(); expect(shared.violations).toEqual([]) },
})

describe('storegate', () => {
  let server: MockStoregate
  let s: Session
  let context: TestContext
  const put = (path: string, data: string | Buffer, options = {}) => { const b = Buffer.from(data as string); return s.features.write!(file(path), bufferStream(b), { size: b.length, ...options }) }
  const reconnect = async (options?: TestContextOptions) => { await s?.close(); ({ session: s, context } = await open(server, options)) }
  beforeEach(async () => { server = await new MockStoregate().start(); await reconnect() })
  afterEach(async () => { await s.close(); await server.stop(); expect(server.violations).toEqual([]) })

  it('shows the private and the common folder as volumes', async () => {
    const items = await listAll(s, folder('/'))
    expect(items.map(i => [i.path, i.type, i.fileId])).toEqual([['/My files', 'volume', server.roots[0]!.id], ['/Common files', 'volume', server.roots[1]!.id]])
    await put('/Common files/a.txt', 'a')
    expect(server.find('/Common/a.txt')?.data.toString()).toBe('a')
    await expect(s.features.stat(folder('/Backup'))).rejects.toMatchObject({ code: 'not-found' })
  })

  it('uses the server and the API version of the account', async () => {
    const other = new MockStoregate()
    other.version = 'v4.2'
    await other.start()
    server.userInfo = { web_url_api: `${other.origin}/api/` }
    try {
      await reconnect({ options: { 'storegate.api.version': 'v4.2' } })
      await put(`${ROOT}/a.txt`, 'a')
      expect(other.find('/Home/alice/a.txt')).toBeDefined()
      expect(other.violations).toEqual([])
    } finally { await other.stop() }
  })

  it('reads folders page by page', async () => {
    await reconnect({ options: { 'storegate.listing.chunksize': '2' } })
    for (const n of ['a', 'b', 'c', 'd', 'e']) server.add(server.roots[0]!.id, n, false)
    const chunks: number[] = []
    for await (const chunk of s.features.list(folder(ROOT))) chunks.push(chunk.length)
    expect(chunks).toEqual([2, 2, 1])
    expect(server.requests(/files\/contents/).map(c => c.query.pageIndex)).toEqual(['0', '1', '2'])
  })

  it('maps rights and flags', async () => {
    const node = server.add(server.roots[0]!.id, 'x', false)
    Object.assign(node, { permission: 1, hidden: true })
    expect((await s.features.stat(file(`${ROOT}/x`))).attributes).toMatchObject({ readable: true, writable: false, hidden: true, size: 0 })
    node.permission = 0
    expect((await s.features.stat(file(`${ROOT}/x`))).attributes).toMatchObject({ readable: false, writable: false })
  })

  describe('uploads', () => {
    it('stores dates with the content', async () => {
      const modified = Date.UTC(2021, 4, 6, 7, 8, 9), created = Date.UTC(2020, 1, 2)
      const { ref, attributes } = await put(`${ROOT}/a.txt`, 'abc', { modified, created })
      expect(attributes).toMatchObject({ size: 3, modified, created })
      expect(ref.fileId).toBe(server.find('/Home/alice/a.txt')!.id)
    })

    it.each([[0, ['0']], [100, ['0']], [PART, ['0']], [PART + 1, ['0', String(PART)]], [2 * PART + 5, ['0', String(PART), String(2 * PART)]]])('sends %i bytes in parts that Storegate knows', async (size, offsets) => {
      const data = randomBytes(size)
      await put(`${ROOT}/large.bin`, data)
      expect(server.requests(/^PUT .*upload/).map(c => c.query.offset)).toEqual(offsets)
      expect(server.find('/Home/alice/large.bin')!.data.equals(data)).toBe(true)
    })

    it.each([0, 10, PART + 10])('takes %i bytes of unknown length', async size => {
      const before = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('uploadduck-'))
      const data = randomBytes(size)
      await s.features.write!(file(`${ROOT}/u.bin`), bufferStream(data), {})
      expect(server.find('/Home/alice/u.bin')!.data.equals(data)).toBe(true)
      expect(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('uploadduck-')).filter(n => !before.includes(n))).toEqual([])
    })

    it.each([3, 9])('gives up when the source does not have the announced size (%i)', async size => {
      await expect(s.features.write!(file(`${ROOT}/a.txt`), bufferStream('abcdef'), { size })).rejects.toMatchObject({ code: 'interoperability' })
      expect(server.uploads.size).toBe(0)
      expect(server.find('/Home/alice/a.txt')).toBeUndefined()
    })

    it('does not store the beginning of a longer source', async () => {
      await expect(s.features.write!(file(`${ROOT}/a.bin`), bufferStream(randomBytes(PART + 5)), { size: PART })).rejects.toMatchObject({ code: 'interoperability' })
      expect(server.find('/Home/alice/a.bin')).toBeUndefined()
      expect(server.uploads.size).toBe(0)
    })

    it('withdraws a cancelled upload', async () => {
      const controller = new AbortController()
      server.before = call => { if (call.method === 'PUT') controller.abort(); return undefined }
      await expect(put(`${ROOT}/a.bin`, randomBytes(PART + 10), { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(server.uploads.size).toBe(0)
      expect(server.find('/Home/alice/a.bin')).toBeUndefined()
    })

    it('discards an upload that was opened while it was canceled', async () => {
      for (const [i, start] of [
        (signal: AbortSignal) => s.features.multipart!.create(file(`${ROOT}/a.bin`), { size: 5, signal }),
        (signal: AbortSignal) => put(`${ROOT}/a.bin`, 'hello', { signal }),
      ].entries()) {
        const controller = new AbortController()
        server.before = call => { if (call.method === 'POST' && call.path.endsWith('/upload/resumable')) controller.abort(); return undefined }
        await expect(start(controller.signal)).rejects.toMatchObject({ code: 'canceled' })
        await expect.poll(() => server.requests(/^DELETE .*upload/).length).toBe(i + 1)
        expect(server.uploads.size).toBe(0)
      }
    })

    it('does not touch a finished upload when the answer gets lost', async () => {
      let sent = false
      server.before = call => { if (sent && call.method === 'GET') return 500; if (call.method === 'PUT') sent = true; return undefined }
      const upload = await s.features.multipart!.create(file(`${ROOT}/a.txt`), { size: 1 })
      const part = await s.features.multipart!.uploadPart(upload, 1, bufferStream('a'), { offset: 0, size: 1 })
      await expect(s.features.multipart!.complete(upload, [part])).rejects.toMatchObject({ code: 'retriable' })
      expect(server.requests(/^DELETE/)).toHaveLength(0)
      expect(server.find('/Home/alice/a.txt')).toBeDefined()
    })

    it('reports failures of the source and of the server', async () => {
      const broken = Readable.from((async function* () { yield Buffer.from('ab'); throw Object.assign(new Error('gone'), { code: 'ENOENT' }) })(), { objectMode: false })
      await expect(s.features.write!(file(`${ROOT}/a.txt`), broken, { size: 5 })).rejects.toMatchObject({ code: 'local-not-found' })
      server.before = call => call.path.endsWith('/upload/resumable') ? 507 : undefined
      await expect(put(`${ROOT}/a.txt`, 'abc')).rejects.toMatchObject({ code: 'quota-exceeded', path: `${ROOT}/a.txt` })
      expect(server.uploads.size).toBe(0)
    })

    it('continues an interrupted upload with the saved state', async () => {
      const data = randomBytes(2 * PART + 7)
      const part = (i: number) => data.subarray(i * PART, (i + 1) * PART)
      const upload = await s.features.multipart!.create(file(`${ROOT}/r.bin`), { size: data.length })
      const parts = [await s.features.multipart!.uploadPart(upload, 1, bufferStream(part(0)), { offset: 0, size: PART })]
      const saved = structuredClone(upload)
      await reconnect()
      const mp = s.features.multipart!
      for (const i of [1, 2]) parts.push(await mp.uploadPart(saved, i + 1, bufferStream(part(i)), { offset: i * PART, size: part(i).length }))
      expect((await mp.complete(saved, parts)).attributes.size).toBe(data.length)
      expect(server.find('/Home/alice/r.bin')!.data.equals(data)).toBe(true)
    })

    it('discards an upload in parts', async () => {
      const mp = s.features.multipart!
      const upload = await mp.create(file(`${ROOT}/r.bin`), { size: PART + 1 })
      await expect(mp.complete(upload, [])).rejects.toMatchObject({ code: 'interoperability' })
      await mp.abort(upload)
      await mp.abort(upload)
      expect(server.uploads.size).toBe(0)
    })
  })

  describe('when the other side stops', () => {
    it('cancels uploads', async () => {
      const target = file(`${ROOT}/a.bin`)
      await checkStalledUpload(randomBytes(1000), (source, signal) => s.features.write!(target, source, { size: 5000, signal }))
      await checkStalledUpload(randomBytes(PART + 1000), (source, signal) => s.features.write!(target, source, { size: 2 * PART, signal }))
      await checkStalledUpload(randomBytes(1000), (source, signal) => s.features.write!(target, source, { signal }))
      const upload = await s.features.multipart!.create(target, { size: 5000 })
      await checkStalledUpload(randomBytes(1000), (source, signal) => s.features.multipart!.uploadPart(upload, 1, source, { offset: 0, size: 5000, signal }))
      await s.features.multipart!.abort(upload)
      expect(server.uploads.size).toBe(0)
      expect(server.find('/Home/alice/a.bin')).toBeUndefined()
    })
    it('closes the connection of downloads', async () => {
      await put(`${ROOT}/a.bin`, Buffer.alloc(STALLED_SIZE))
      const stalled = await new StalledServer().start()
      try {
        server.redirectDownloads = stalled.origin
        await checkStalledDownload(s.features, `${ROOT}/a.bin`, stalled)
      } finally { await stalled.stop() }
    })
  })

  describe('when the server answers in an unexpected way', () => {
    it('does not take an unconfirmed upload for a success', async () => {
      await put(`${ROOT}/a.txt`, 'old')
      // The previous version has the same size, so looking at the file afterwards would not reveal it.
      for (const answer of [{ status: 308 }, { status: 200 }, { status: 200, body: [] }, { status: 200, body: { id: 'x', size: 2 } }]) {
        server.answer = call => call.method === 'PUT' ? answer : undefined
        await expect(put(`${ROOT}/a.txt`, 'new')).rejects.toMatchObject({ code: 'interoperability', path: `${ROOT}/a.txt` })
        const mp = s.features.multipart!
        const upload = await mp.create(file(`${ROOT}/a.txt`), { size: 3 })
        await expect(mp.uploadPart(upload, 1, bufferStream('new'), { offset: 0, size: 3 })).rejects.toMatchObject({ code: 'interoperability' })
      }
      server.answer = undefined
      expect(await text(s.features.read(file(`${ROOT}/a.txt`)))).toBe('old')
    })
    it('compares the size when the parts are complete', async () => {
      const mp = s.features.multipart!
      const upload = await mp.create(file(`${ROOT}/a.txt`), { size: 3 })
      const part = await mp.uploadPart(upload, 1, bufferStream('new'), { offset: 0, size: 3 })
      server.find('/Home/alice/a.txt')!.data = Buffer.from('x')
      await expect(mp.complete(upload, [part])).rejects.toMatchObject({ code: 'interoperability', path: `${ROOT}/a.txt` })
    })
    it('leaves an upload alone that may be finished', async () => {
      server.before = call => { if (call.method === 'PUT') server.dropAnswer = true; return undefined }
      await expect(put(`${ROOT}/a.txt`, 'new')).rejects.toMatchObject({ code: 'connection-lost' })
      expect(server.find('/Home/alice/a.txt')!.data.toString()).toBe('new')
      expect(server.requests(/^DELETE/)).toHaveLength(0)
    })
    it('refuses contents that do not belong to the file', async () => {
      await put(`${ROOT}/a.txt`, 'one')
      await put(`${ROOT}/a.txt`, 'second')
      const f = await s.features.stat(file(`${ROOT}/a.txt`))
      const [old] = await s.features.versioning!.versions(f)
      // Empty, and the current content instead of the old version.
      for (const [ref, data] of [[f, ''], [f, 'seco'], [old!, 'second']] as const) {
        for (const chunked of [false, true]) {
          server.content = { data: Buffer.from(data), chunked }
          await expect(text(s.features.read(ref)), `${data} ${chunked}`).rejects.toMatchObject({ code: 'interoperability' })
        }
      }
      const versions = server.find('/Home/alice/a.txt')!.versions.length
      await expect(s.features.versioning!.revert!(old!)).rejects.toMatchObject({ code: 'interoperability' })
      expect(server.find('/Home/alice/a.txt')!.versions).toHaveLength(versions)
      // Another part than the one asked for.
      server.content = { data: Buffer.from('sec'), range: 'bytes 0-2/6' }
      await expect(text(s.features.read(f, { offset: 3 }))).rejects.toMatchObject({ code: 'interoperability' })
      server.content = { data: Buffer.from('ond'), range: 'bytes 3-5/7' }
      await expect(text(s.features.read(f, { offset: 3 }))).rejects.toMatchObject({ code: 'interoperability' })
    })
    it('notices when a file was not moved or copied to the requested place', async () => {
      await put(`${ROOT}/a.txt`, 'source')
      await put(`${ROOT}/b.txt`, 'other target')
      server.answer = call => call.method === 'POST' && /\/(move|copy)$/.test(call.path) ? { status: 204 } : undefined
      for (const feature of [s.features.move!, s.features.copy!]) {
        await expect(feature.run(file(`${ROOT}/a.txt`), file(`${ROOT}/b.txt`), { overwrite: true })).rejects.toMatchObject({ code: 'interoperability' })
      }
      expect(await text(s.features.read(file(`${ROOT}/a.txt`)))).toBe('source')
      expect(server.requests(/^DELETE/)).toHaveLength(0)
    })
  })

  it('cuts the range out of a complete answer', async () => {
    await put(`${ROOT}/r.txt`, '0123456789')
    server.ignoreRange = true
    expect(await text(s.features.read(file(`${ROOT}/r.txt`), { offset: 2, length: 3 }))).toBe('234')
    expect(await text(s.features.read(file(`${ROOT}/r.txt`), { offset: 7 }))).toBe('789')
  })

  it('returns nothing behind the end of the file', async () => {
    await put(`${ROOT}/r.txt`, '0123456789')
    expect(await text(s.features.read(file(`${ROOT}/r.txt`), { offset: 10 }))).toBe('')
    expect(await text(s.features.read(file(`${ROOT}/r.txt`), { offset: 4, length: 0 }))).toBe('')
  })

  it('keeps, reads and deletes versions', async () => {
    for (const data of ['one', 'two', 'three']) await put(`${ROOT}/v.txt`, data)
    const f = await s.features.stat(file(`${ROOT}/v.txt`))
    const versions = await s.features.versioning!.versions(f)
    expect(await Promise.all(versions.map(v => text(s.features.read(v))))).toEqual(['two', 'one'])
    expect(versions[0]).toMatchObject({ path: `${ROOT}/v.txt`, fileId: f.fileId, attributes: { previousVersion: true, size: 3 } })
    await s.features.delete!.run([versions[1]!])
    expect(await s.features.versioning!.versions(f)).toHaveLength(1)
    expect(await text(s.features.read(f))).toBe('three')
    await s.features.versioning!.revert!(versions[0]!)
    expect(await text(s.features.read(f))).toBe('two')
    expect((await s.features.stat(f)).attributes.modified).toBe(versions[0]!.attributes.modified)
    await expect(s.features.versioning!.revert!({ ...versions[0]!, versionId: '99' })).rejects.toMatchObject({ code: 'not-found' })
  })

  it('offers what the account has', async () => {
    expect(s.features.delete!.trash).toBeDefined()
    expect(s.features.timestamps).toBeUndefined()
    server.configuration = {}
    await reconnect()
    expect(s.features.delete!.trash).toBeUndefined()
    expect(s.features.versioning).toBeUndefined()
    expect(s.features.share).toBeUndefined()
    server.before = call => call.path.endsWith('/configuration') ? 403 : undefined
    await reconnect()
    expect(s.features.share).toBeUndefined()
  })

  it('deletes into the recycle bin', async () => {
    await s.features.mkdir!(folder(`${ROOT}/d`))
    await put(`${ROOT}/d/a.txt`, 'a')
    await s.features.delete!.trash!([folder(`${ROOT}/d`)])
    expect(server.recycled.map(n => n.name)).toEqual(['d'])
    expect(server.requests(/^DELETE/)).toHaveLength(1)
  })

  it('leaves the root folders alone', async () => {
    const code = { code: 'unsupported' }
    const calls = server.calls.length
    await expect(s.features.delete!.run([folder(ROOT)])).rejects.toMatchObject(code)
    await expect(s.features.move!.run(folder(ROOT), folder('/Common files/x'))).rejects.toMatchObject(code)
    await expect(s.features.mkdir!(folder('/x'))).rejects.toMatchObject(code)
    await expect(put('/x.txt', 'x')).rejects.toMatchObject(code)
    expect(server.calls.length).toBe(calls)
    expect(s.features.move!.supported(folder(ROOT), folder('/x'))).toBe(false)
    expect(s.features.copy!.supported(file(`${ROOT}/a`), file('/Common files/a'))).toBe(true)
  })

  it('does not replace files unless told to', async () => {
    await put(`${ROOT}/a.txt`, 'a')
    await put(`${ROOT}/b.txt`, 'b')
    for (const feature of [s.features.move!, s.features.copy!]) {
      await expect(feature.run(file(`${ROOT}/a.txt`), file(`${ROOT}/b.txt`))).rejects.toMatchObject({ code: 'conflict', path: `${ROOT}/a.txt` })
    }
    expect(await text(s.features.read(file(`${ROOT}/b.txt`)))).toBe('b')
    await s.features.mkdir!(folder(`${ROOT}/d`))
    await expect(s.features.mkdir!(folder(`${ROOT}/d`))).rejects.toMatchObject({ code: 'conflict' })
  })

  it('copies folders with contents', async () => {
    await s.features.mkdir!(folder(`${ROOT}/d`))
    await put(`${ROOT}/d/a.txt`, 'a')
    expect(await s.features.copy!.run(folder(`${ROOT}/d`), folder('/Common files/e'))).toMatchObject({ path: '/Common files/e', type: 'directory' })
    expect(await text(s.features.read(file('/Common files/e/a.txt')))).toBe('a')
  })

  it('locks files', async () => {
    await put(`${ROOT}/a.txt`, 'a')
    const f = await s.features.stat(file(`${ROOT}/a.txt`))
    const token = await s.features.lock!.lock(f)
    expect(token).toBe(server.nodes.get(f.fileId!)!.lockId)
    expect((await s.features.stat(f)).attributes.lockToken).toBeTruthy()
    await expect(put(f.path, 'b')).rejects.toMatchObject({ code: 'locked' })
    await put(f.path, 'c', { lockToken: token })
    await put(f.path, 'd', { lockToken: (await s.features.stat(f)).attributes.lockToken })
    await expect(s.features.delete!.run([f])).rejects.toMatchObject({ code: 'locked' })
    await s.features.lock!.unlock(f, token)
    expect((await s.features.stat(f)).attributes.lockToken).toBeUndefined()
  })

  describe('links', () => {
    const expires = Date.UTC(2040, 0, 1)
    beforeEach(async () => { await put(`${ROOT}/a.txt`, 'a'); await s.features.mkdir!(folder(`${ROOT}/d`)) })
    const shareOf = (path: string) => server.find(path)!.share

    it('creates links for downloads and uploads', async () => {
      const { download, upload } = s.features.share!
      expect(await download!.create(file(`${ROOT}/a.txt`), { password: 'secret', expires })).toMatchObject({ kind: 'share', url: expect.stringMatching(/^https:/) as string, expires })
      expect(shareOf('/Home/alice/a.txt')).toMatchObject({ password: 'secret', authMethod: 1, allowDownload: true, allowUpload: false, accessLimit: -1 })
      expect(await upload!.create(folder(`${ROOT}/d`))).not.toHaveProperty('expires')
      expect(shareOf('/Home/alice/d')).toMatchObject({ password: '', authMethod: 0, allowDownload: false, allowUpload: true, uploadHideContents: true })
      expect(upload!.supported(file(`${ROOT}/a.txt`))).toBe(false)
      expect(download!.supported(folder('/'))).toBe(false)
    })

    it('returns the existing link and keeps its protection', async () => {
      const { download, upload } = s.features.share!
      const first = await download!.create(folder(`${ROOT}/d`), { password: 'secret', expires })
      expect(await download!.create(folder(`${ROOT}/d`))).toEqual(first)
      expect(server.requests(/^PUT .*fileshares/)).toHaveLength(0)
      expect((await upload!.create(folder(`${ROOT}/d`))).url).toBe(first.url)
      expect(shareOf('/Home/alice/d')).toMatchObject({ password: 'secret', authMethod: 1, allowDownload: true, allowUpload: true, accessUntil: new Date(expires).toISOString() })
    })

    it('asks for a password when the account demands one', async () => {
      server.configuration.isShareProtectionRequired = true
      await reconnect()
      await expect(s.features.share!.download!.create(file(`${ROOT}/a.txt`))).rejects.toMatchObject({ code: 'invalid-argument' })
      await s.features.share!.download!.create(file(`${ROOT}/a.txt`), { password: 'x' })
    })
  })

  it('reports the storage of the account', async () => {
    await put(`${ROOT}/a.txt`, 'abc')
    expect(await s.features.quota!()).toEqual({ used: 3 + 20 + 300 + 4000, available: 999_999_997 })
  })

  it('searches in all root folders', async () => {
    await s.features.mkdir!(folder(`${ROOT}/d`))
    for (const p of [`${ROOT}/d/Report 1.txt`, '/Common files/report 2.txt', `${ROOT}/other.txt`]) await put(p, 'x')
    const search = async (path: string) => { const out: string[] = []; for await (const c of s.features.search!(folder(path), 'report')) out.push(...c.map(i => i.path)); return out }
    expect(await search('/')).toEqual([`${ROOT}/d/Report 1.txt`, '/Common files/report 2.txt'])
    expect(await search('/Common files')).toEqual(['/Common files/report 2.txt'])
  })

  it('links to the web interface of the account', async () => {
    await put(`${ROOT}/a.txt`, 'a')
    const f = await s.features.stat(file(`${ROOT}/a.txt`))
    expect(await s.features.urls!(f)).toEqual([{ kind: 'web', url: `https://web7.storegate.test/files/info/${f.fileId}`, label: 'Storegate Web' }])
  })

  describe('access tokens', () => {
    const renewing = (tokens: OAuthTokens) => {
      let refreshes = 0
      const refresh = async () => { refreshes++; await new Promise(r => setTimeout(r, 20)); return { accessToken: 'second' } }
      return { options: { tokens, oauth: { refresh } }, count: () => refreshes }
    }
    it('are renewed once when the server refuses them', async () => {
      const { options, count } = renewing({ accessToken: 'test-token' })
      await reconnect(options)
      server.tokens = new Set(['second'])
      await Promise.all([1, 2, 3, 4].map(() => s.features.stat(folder(ROOT))))
      expect(count()).toBe(1)
    })
    it('are renewed before they expire', async () => {
      server.tokens = new Set(['second'])
      const { options, count } = renewing({ accessToken: 'test-token', expiresAt: Date.now() + 30_000 })
      const before = server.calls.length
      await reconnect(options)
      expect(count()).toBe(1)
      expect(new Set(server.calls.slice(before).map(c => c.headers.authorization))).toEqual(new Set(['Bearer second']))
    })
    it('end the login when the new one is refused, too', async () => {
      server.tokens = new Set()
      await expect(open(server)).rejects.toMatchObject({ code: 'login-failure' })
    })
  })

  it('does not repeat changes, only queries', async () => {
    await reconnect({ options: { 'connection.retry': '1' } })
    let failures = 0
    server.before = () => failures++ === 0 ? 503 : undefined
    await s.features.stat(folder(ROOT))
    expect(failures).toBe(2)
    server.before = call => call.method === 'POST' ? 503 : undefined
    await expect(s.features.mkdir!(folder(`${ROOT}/d`))).rejects.toMatchObject({ code: 'retriable' })
    expect(server.requests(/^POST .*files$/)).toHaveLength(1)
  })

  it('keeps secrets out of the transcript', async () => {
    await put(`${ROOT}/a.txt`, 'a')
    const tickets: string[] = []
    server.before = call => { if (/^GET .*download/.test(`${call.method} ${call.path}`)) tickets.push(call.path.split('/').at(-1)!); return undefined }
    await text(s.features.read(file(`${ROOT}/a.txt`)))
    server.before = call => { if (/download\/[^/]+$/.test(call.path)) { tickets.push(call.path.split('/').at(-1)!); return 500 } return undefined }
    const error = await s.features.read(file(`${ROOT}/a.txt`)).catch((e: Error) => e) as Error
    const upload = server.requests(/^PUT .*upload/)[0]!.path.split('/').at(-1)!
    const log = context.lines.map(l => l.line).join('\n')
    expect(tickets).toHaveLength(2)
    for (const secret of ['test-token', upload, ...tickets]) { expect(log).not.toContain(secret); expect(error.message).not.toContain(secret) }
    expect(log).toContain('PUT /api/v4.3/upload/********')
  })

  describe('over TLS', () => {
    const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url))
    const tls = { cert: fixture('cert.pem'), key: fixture('key.pem') }
    it('transfers files', async () => {
      const secure = await new MockStoregate().start(tls)
      try {
        const { session } = await open(secure)
        const data = randomBytes(PART + 100)
        await session.features.write!(file(`${ROOT}/a.bin`), bufferStream(data), { size: data.length })
        expect((await readAll(await session.features.read(file(`${ROOT}/a.bin`)))).equals(data)).toBe(true)
        await session.close()
      } finally { await secure.stop() }
      expect(secure.violations).toEqual([])
    })
    it('never sends the token to an address without encryption', async () => {
      const secure = await new MockStoregate().start(tls)
      secure.userInfo = { web_url_api: `${server.origin}/api/` }
      const before = server.calls.length
      try { await expect(open(secure)).rejects.toMatchObject({ code: 'interoperability' }) } finally { await secure.stop() }
      expect(server.calls.length).toBe(before)
    })
  })
})
