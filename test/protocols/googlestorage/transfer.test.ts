import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MultipartFeature, Session, UploadedPart } from '../../../src/core/contracts/index.ts'
import { createHasher } from '../../../src/core/util/checksum.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { CHUNK_SIZE } from '../../../src/protocols/googlestorage/upload.ts'
import { file, listAll } from '../../support/conformance.ts'
import type { TestContext } from '../../support/context.ts'
import { GoogleStorage } from './mock.ts'
import { open } from './support.ts'

const MIB = 1024 * 1024
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex')
const crc32c = (b: Buffer) => { const h = createHasher('crc32c'); h.update(b); return h.digest() }

let server: GoogleStorage
let session: Session
let context: TestContext
beforeAll(async () => { server = new GoogleStorage(); await server.start() })
afterAll(() => server.stop())
beforeEach(async () => {
  server.buckets.clear(); server.sessions.clear(); server.uploads.clear()
  server.addBucket('b')
  ;({ session, context } = await open(server))
  server.requests.length = 0
  return async () => {
    await session.close()
    server.before = undefined; server.breakAfter = undefined; server.corrupt = false; server.pageSize = 1000
    expect(server.violations.splice(0)).toEqual([])
  }
})
const write = (path: string, data: Buffer, options = {}) => session.features.write!(file(path), bufferStream(data), options)
const chunkRequests = () => server.requests.filter(r => r.method === 'PUT' && r.query.upload_id)

describe('upload', () => {
  it('stores content and properties with a single request', async () => {
    const data = randomBytes(1000)
    const modified = Date.UTC(2021, 4, 6, 7, 8, 9, 120)
    const { attributes } = await write('/b/dir/ü "1".html', data, { size: 1000, modified, storageClass: 'NEARLINE', metadata: { 'cache-control': 'no-store', 'X-Goog-Meta-Reviewer': 'Jané' }, checksum: { algorithm: 'md5', hash: md5(data) } })
    expect(server.requests.length).toBe(1)
    expect(server.live('b', 'dir/ü "1".html')).toMatchObject({ data, meta: { contentType: 'text/html', customTime: '2021-05-06T07:08:09.120Z', storageClass: 'NEARLINE', cacheControl: 'no-store', metadata: { Reviewer: 'Jané' } } })
    expect(attributes).toMatchObject({ size: 1000, modified, storageClass: 'NEARLINE', contentType: 'text/html', checksum: { algorithm: 'md5', hash: md5(data) }, metadata: { 'Cache-Control': 'no-store', Reviewer: 'Jané' } })
  })
  it('uses an upload session from one chunk on, also without knowing the size', async () => {
    for (const [size, chunks] of [[CHUNK_SIZE - 1, 0], [CHUNK_SIZE, 0], [CHUNK_SIZE + 1, 2], [CHUNK_SIZE * 2, 2], [CHUNK_SIZE * 2 + 5, 3]] as const) {
      server.requests.length = 0
      const data = randomBytes(size)
      const { attributes } = await session.features.write!(file('/b/large.bin'), Readable.from([data.subarray(0, 100), data.subarray(100)], { objectMode: false }), {})
      expect(chunkRequests().length).toBe(chunks)
      expect(md5(server.live('b', 'large.bin')!.data)).toBe(md5(data))
      expect(attributes.size).toBe(size)
    }
  })
  it('continues where the server stopped after a broken connection', async () => {
    const data = randomBytes(CHUNK_SIZE + 3 * MIB)
    server.breakAfter = 5 * MIB
    await write('/b/resumed.bin', data, { size: data.length })
    expect(server.live('b', 'resumed.bin')!.data.equals(data)).toBe(true)
    expect(chunkRequests().map(r => r.headers['content-range'])).toEqual([
      `bytes 0-${CHUNK_SIZE - 1}/*`, 'bytes */*', `bytes ${5 * MIB}-${CHUNK_SIZE - 1}/*`, `bytes ${CHUNK_SIZE}-${data.length - 1}/${data.length}`,
    ])
  })
  it('finishes when the answer to the last chunk is lost', async () => {
    const data = randomBytes(CHUNK_SIZE + 10)
    let last = 0
    server.before = r => r.query.upload_id && r.headers['content-range']?.endsWith(`-${data.length - 1}/${data.length}`) && !last++ ? { status: 503, headers: { 'retry-after': '0' } } : undefined
    await write('/b/lost.bin', data, { size: data.length })
    expect(server.live('b', 'lost.bin')!.data.equals(data)).toBe(true)
  })
  it('gives up when the server keeps failing, and releases the session', async () => {
    server.before = r => r.method === 'PUT' && r.query.upload_id ? { status: 503, headers: { 'retry-after': '0' } } : undefined
    await expect(write('/b/never.bin', randomBytes(CHUNK_SIZE + 1))).rejects.toMatchObject({ code: 'retriable', status: 503 })
    await vi.waitFor(() => expect(server.sessions.size).toBe(0))
  })
  it('reports an expired session as retriable', async () => {
    server.before = r => { if (r.method === 'PUT') server.sessions.clear(); return undefined }
    await expect(write('/b/expired.bin', randomBytes(2 * CHUNK_SIZE))).rejects.toMatchObject({ code: 'retriable', message: 'The upload session has expired' })
  })
  it('keeps the address of the session secret', async () => {
    let id = ''
    server.before = r => { if (r.query.upload_id) { id = r.query.upload_id; return { status: 400, message: `The requested URL /upload?upload_id=${id} was not found` } } return undefined }
    const error = await write('/b/secret.bin', randomBytes(CHUNK_SIZE + 1)).catch((e: unknown) => e as Error)
    expect(id).toMatch(/.{20}/)
    expect(JSON.stringify(error) + String(error) + context.lines.map(l => l.line).join('\n')).not.toContain(id)
    // Google accepts the address alone, so the token is not sent along.
    expect(chunkRequests().every(r => r.headers.authorization === undefined)).toBe(true)
  })
  it('stores nothing when the file has another size than expected', async () => {
    for (const size of [100, CHUNK_SIZE + 100]) {
      await expect(write('/b/short.bin', randomBytes(size), { size: size + 1 })).rejects.toMatchObject({ code: 'interoperability', message: expect.stringContaining('changed during the upload') })
      expect(server.live('b', 'short.bin')).toBeUndefined()
    }
    await vi.waitFor(() => expect(server.sessions.size).toBe(0))
  })
  it('lets the server verify the content', async () => {
    server.corrupt = true
    for (const size of [100, CHUNK_SIZE + 100]) await expect(write('/b/bad.bin', randomBytes(size))).rejects.toMatchObject({ code: 'checksum-mismatch' })
    server.corrupt = false
    for (const size of [100, CHUNK_SIZE + 100]) await expect(write('/b/bad.bin', randomBytes(size), { checksum: { algorithm: 'md5', hash: md5(Buffer.from('other')) } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    expect(server.live('b', 'bad.bin')).toBeUndefined()
  })
  it('stops at once when it is cancelled', async () => {
    const controller = new AbortController()
    const endless = new Readable({ read() { setTimeout(() => this.push(randomBytes(MIB)), 1) } })
    const upload = session.features.write!(file('/b/endless.bin'), endless, { signal: controller.signal })
    await vi.waitFor(() => expect(chunkRequests().length).toBeGreaterThan(1), 5000)
    controller.abort()
    await expect(upload).rejects.toMatchObject({ code: 'canceled' })
    expect(endless.destroyed).toBe(true)
    await vi.waitFor(() => expect(server.sessions.size).toBe(0))
  })
  it('discards a session that was opened while the upload was canceled', async () => {
    const controller = new AbortController()
    // The server carries out the request, but nobody waits for the address of the session anymore.
    server.before = r => { if (r.query.uploadType === 'resumable') controller.abort(); return undefined }
    await expect(write('/b/x', randomBytes(CHUNK_SIZE + 1), { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    await vi.waitFor(() => expect(server.requests.filter(r => r.method === 'DELETE')).toHaveLength(1))
    expect(server.sessions.size).toBe(0)
  })
  it('applies access control lists only where they exist', async () => {
    server.addBucket('u', { uniform: true })
    const everyone = { entries: [{ kind: 'group', identifier: 'allUsers', role: 'READ' }] } as const
    for (const size of [10, CHUNK_SIZE + 10]) {
      for (const acl of [{ entries: [], canned: 'public-read' }, { entries: [...everyone.entries] }]) {
        for (const bucket of ['b', 'u']) {
          await write(`/${bucket}/x`, randomBytes(size), { acl })
          expect(server.live(bucket, 'x')!.acl.some(a => a.entity === 'allUsers' && a.role === 'READER')).toBe(bucket === 'b')
        }
      }
    }
  })
})

describe('upload in parts', () => {
  const mp = (): MultipartFeature => session.features.multipart!
  const send = async (path: string, sizes: number[], options = {}) => {
    const data = randomBytes(sizes.reduce((a, b) => a + b))
    const upload = await mp().create(file(path), { size: data.length, ...options })
    const parts: UploadedPart[] = []
    let offset = 0
    for (const [i, size] of sizes.entries()) { parts.unshift(await mp().uploadPart(upload, i + 1, bufferStream(data.subarray(offset, offset + size)), { offset, size })); offset += size }
    return { data, upload, parts }
  }
  it('stores properties, including those that do not fit into headers', async () => {
    const { data, upload, parts } = await send('/b/a & b/ü.bin', [5 * MIB + 7, 11], { modified: Date.UTC(2022, 1, 3), storageClass: 'COLDLINE', metadata: { 'Cache-Control': 'private', Name: 'Jané' }, acl: { entries: [], canned: 'public-read' } })
    const { attributes } = await mp().complete(upload, parts)
    expect(attributes).toMatchObject({ size: data.length, modified: Date.UTC(2022, 1, 3), storageClass: 'COLDLINE', checksum: { algorithm: 'crc32c', hash: crc32c(data) }, metadata: { 'Cache-Control': 'private', Name: 'Jané' } })
    expect(server.live('b', 'a & b/ü.bin')!.acl).toContainEqual({ entity: 'allUsers', role: 'READER' })
    // Simple names and values are sent as headers, without a second request.
    const simple = await send('/b/simple.bin', [10], { metadata: { color: 'red' }, acl: { entries: [{ kind: 'email', identifier: 'a@example.com', role: 'READ' }] } })
    expect(await mp().complete(simple.upload, simple.parts)).toMatchObject({ attributes: { metadata: { color: 'red' } } })
    expect(server.live('b', 'simple.bin')!.acl).toEqual([{ entity: 'user-a@example.com', role: 'READER' }])
  })
  it('continues with the parts that the server has', async () => {
    server.pageSize = 1
    const { upload, data } = await send('/b/big', [5 * MIB, 5 * MIB, 3])
    const second = await mp().create(file('/b/big'), {})
    const parts = await mp().listParts!(structuredClone(upload))
    expect(parts.map(p => [p.number, p.size])).toEqual([[1, 5 * MIB], [2, 5 * MIB], [3, 3]])
    await mp().complete(upload, parts)
    expect(server.live('b', 'big')!.data.equals(data)).toBe(true)
    await mp().abort(second)
    await mp().abort(second)
    expect(server.uploads.size).toBe(0)
    await expect(mp().listParts!(second)).rejects.toMatchObject({ code: 'not-found' })
  })
  it('discards a session that was opened while the upload was canceled', async () => {
    const controller = new AbortController()
    server.before = r => { if ('uploads' in r.query) controller.abort(); return undefined }
    await expect(mp().create(file('/b/x'), { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    await vi.waitFor(() => expect(server.requests.filter(r => r.method === 'DELETE')).toHaveLength(1))
    expect(server.uploads.size).toBe(0)
  })
  it('discards it also when the session is closed right after the cancellation', async () => {
    const controller = new AbortController()
    server.before = r => { if ('uploads' in r.query) controller.abort(); return undefined }
    await expect(mp().create(file('/b/x'), { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    await session.close()
    expect(server.requests.filter(r => r.method === 'DELETE')).toHaveLength(1)
    expect(server.uploads.size).toBe(0)
  })
  it('detects damaged parts and changed files', async () => {
    const upload = await mp().create(file('/b/x'), {})
    await expect(mp().uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 5 })).rejects.toMatchObject({ code: 'interoperability' })
    server.corrupt = true
    await expect(mp().uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 3 })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    await expect(mp().uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 3, checksum: { algorithm: 'md5', hash: md5(Buffer.from('abc')) } })).rejects.toMatchObject({ code: 'checksum-mismatch', status: 400 })
  })
  it('recognises an upload whose completion was not confirmed', async () => {
    const { upload, parts, data } = await send('/b/twice', [5 * MIB, 1])
    await mp().complete(upload, parts)
    expect((await mp().complete(upload, parts)).attributes.size).toBe(data.length)
    await write('/b/twice', Buffer.from('replaced'))
    await expect(mp().complete(upload, parts)).rejects.toMatchObject({ code: 'not-found' })
  })
  it('asks for a repetition with a new token', async () => {
    const upload = await mp().create(file('/b/x'), {})
    server.tokens.clear()
    await expect(mp().uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 3 })).rejects.toMatchObject({ code: 'expired-token' })
    server.tokens.add('test-token')
  })
  it('chooses part sizes within the limits of the provider', () => {
    expect(mp().partSize(200 * MIB)).toBe(10 * MIB)
    const largest = 5 * 1024 ** 4
    expect(Math.ceil(largest / mp().partSize(largest))).toBeLessThanOrEqual(mp().maxParts)
  })
})

describe('download', () => {
  it('returns files stored with gzip encoding unchanged', async () => {
    const packed = gzipSync('hello '.repeat(100))
    server.put('b', 'page.html', packed, { contentEncoding: 'gzip', contentType: 'text/html' })
    expect((await readAll(await session.features.read(file('/b/page.html')))).equals(packed)).toBe(true)
    expect((await readAll(await session.features.read(file('/b/page.html'), { offset: 3, length: 5 }))).equals(packed.subarray(3, 8))).toBe(true)
  })
  it('accepts that the server removes the outer layer of doubly packed files', async () => {
    const inner = gzipSync('hello')
    server.put('b', 'x.gz', gzipSync(inner), { contentEncoding: 'gzip', contentType: 'application/gzip' })
    expect((await readAll(await session.features.read(file('/b/x.gz')))).equals(inner)).toBe(true)
  })
  it('returns nothing for ranges behind the end', async () => {
    server.put('b', 'short', '123')
    expect((await readAll(await session.features.read(file('/b/short'), { offset: 3 }))).length).toBe(0)
    expect((await readAll(await session.features.read(file('/b/short'), { length: 0 }))).length).toBe(0)
  })
  it('detects damaged content', async () => {
    server.put('b', 'damaged', 'original').data = Buffer.from('changed!')
    await expect(session.features.read(file('/b/damaged')).then(readAll)).rejects.toMatchObject({ code: 'checksum-mismatch' })
  })
  it('reads previous versions', async () => {
    server.addBucket('v', { versioning: true })
    const { meta } = server.put('v', 'x', 'old')
    server.put('v', 'x', 'new')
    expect((await readAll(await session.features.read({ ...file('/v/x'), versionId: meta.generation }))).toString()).toBe('old')
  })
  it('releases the connection when the reader stops early or cancels', async () => {
    server.put('b', 'huge', Buffer.alloc(32 * MIB))
    const unread = await session.features.read(file('/b/huge'))
    unread.destroy()
    const controller = new AbortController()
    const stream = await session.features.read(file('/b/huge'), { signal: controller.signal })
    await expect((async () => { for await (const _ of stream) controller.abort() })()).rejects.toMatchObject({ code: 'canceled' })
    await vi.waitFor(async () => expect(await server.connections).toBeLessThanOrEqual(1))
  })
})

it('sees complete files only', async () => {
  await write('/b/x', Buffer.from('x'))
  expect((await listAll(session, { path: '/b', type: 'volume' })).map(i => i.name)).toEqual(['x'])
})
