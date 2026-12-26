import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HttpResponse } from '../../../src/core/net/http.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { Ds3Client } from '../../../src/protocols/spectra/client.ts'
import { spool } from '../../../src/protocols/spectra/source.ts'
import type { S3Request } from '../../../src/protocols/s3/types.ts'
import { BlackPearl, CHECKSUMS } from './blackpearl.ts'
import type { Bucket } from './blackpearl.ts'
import { connect, file, folder, get, put, sample } from './setup.ts'

let server: BlackPearl
let bucket: Bucket
let temporary: string
beforeEach(async () => {
  // The system folder is shared with the tests running in parallel.
  mkdirSync(resolve('.tmp/spectra'), { recursive: true })
  temporary = mkdtempSync(join(resolve('.tmp/spectra'), 'temp-'))
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, temporary)
  server = await new BlackPearl().start()
  bucket = server.bucket('b')
})
afterEach(async () => { await server.stop(); vi.unstubAllEnvs(); rmSync(temporary, { recursive: true, force: true }) })

const trace = () => server.log.filter(r => r.path.startsWith('/_rest_/job') || r.query.operation || r.query.job).map(r => `${r.method} ${r.query.operation ?? (r.path.startsWith('/_rest_/') ? r.path.split('/')[2] : `blob ${r.query.offset}`)}`)
const spooled = async () => (await readdir(tmpdir())).filter(n => n.startsWith('uploadduck-')).length
async function until(condition: () => boolean): Promise<void> { for (let i = 0; i < 200 && !condition(); i++) await delay(10); expect(condition()).toBe(true) }

describe('upload', () => {
  it('sends the blobs of a job in order, with checksums compared afterwards', async () => {
    Object.assign(server, { blobSize: 1000, blobsPerChunk: 2 })
    const { session, context } = await connect(server)
    server.log.length = 0
    const data = sample(4500)
    const result = await put(session, '/b/dir/large file+1;ü.bin', data, { contentType: 'text/plain', metadata: { Project: 'Häuser' }, modified: Date.UTC(2020, 1, 2, 3, 4, 5) })
    expect(server.data(bucket, 'dir/large file+1;ü.bin')!.equals(data)).toBe(true)
    expect(trace()).toEqual(['PUT start_bulk_put', 'GET job_chunk', 'PUT blob 0', 'PUT blob 1000', 'GET job_chunk', 'PUT blob 2000', 'PUT blob 3000', 'GET job_chunk', 'PUT blob 4000'])
    expect(server.activeJobs()).toEqual([])
    expect(server.latest(bucket, 'dir/large file+1;ü.bin')!.headers).toEqual({ 'x-amz-meta-project': '=?UTF-8?B?SMOkdXNlcg==?=', 'x-amz-meta-mtime': '1580612645' })
    expect(result).toMatchObject({ ref: { path: '/b/dir/large file+1;ü.bin' }, attributes: { size: 4500, modified: Date.UTC(2020, 1, 2, 3, 4, 5), metadata: { project: 'Häuser' } } })
    const log = context.lines.map(l => l.line).join('\n')
    expect(log).toContain('authorization: ********')
    expect(log).not.toMatch(/AWS c3Bl|s3cr3t/)
  })
  it('waits as long as the gateway asks when its cache is full', async () => {
    Object.assign(server, { blobSize: 100, blobsPerChunk: 1, cacheChunks: 0 })
    const { session, context } = await connect(server)
    const upload = put(session, '/b/a', sample(150))
    await until(() => server.requests(r => r.path === '/_rest_/job_chunk').length === 1)
    const started = Date.now()
    server.cacheChunks = 1
    await upload
    expect(Date.now() - started).toBeGreaterThan(800)
    expect(context.lines).toContainEqual({ kind: 'info', line: 'Waiting 1 seconds until the server is ready to transfer a' })
  })
  it('cancels the job when aborted during the wait or a blob', async () => {
    server.cacheChunks = 0
    server.retryAfter = 300
    const { session } = await connect(server)
    const waiting = new AbortController()
    const upload = put(session, '/b/a', 'data', { signal: waiting.signal })
    await until(() => server.requests(r => r.path === '/_rest_/job_chunk').length === 1)
    waiting.abort()
    await expect(upload).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
    expect([...server.jobs.values()].map(j => [j.status, j.ended])).toEqual([['CANCELED', 'cancel']])
    server.cacheChunks = 1
    const sending = new AbortController()
    const source = Readable.from((async function* () { yield Buffer.alloc(10); sending.abort(); await delay(5000, undefined, { ref: false }); yield Buffer.alloc(10) })(), { objectMode: false })
    await expect(session.features.write!(file('/b/c'), source, { size: 20, signal: sending.signal })).rejects.toMatchObject({ code: 'canceled' })
    expect(source.destroyed).toBe(true)
    expect(server.activeJobs()).toEqual([])
    expect(bucket.objects.size).toBe(0)
  })
  it('does not leave a job behind when aborted while the gateway creates it', async () => {
    const { session } = await connect(server)
    const abort = new AbortController()
    server.before = async call => { if (call.query.operation === 'start_bulk_put') { abort.abort(); await delay(100) } return undefined }
    await expect(put(session, '/b/a', 'data', { signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
    await until(() => server.jobs.size === 1 && !server.activeJobs().length)
  })
  it('takes streams of unknown size', async () => {
    const before = await spooled()
    const { session } = await connect(server)
    const data = sample(200_000)
    await session.features.write!(file('/b/unknown'), bufferStream(data), {})
    expect(server.data(bucket, 'unknown')!.equals(data)).toBe(true)
    expect(await spooled()).toBe(before)
  })
  it('rejects sources that differ from the announced size', async () => {
    const { session } = await connect(server)
    await expect(put(session, '/b/short', 'abc', { size: 4 })).rejects.toMatchObject({ code: 'local-io' })
    await expect(put(session, '/b/long', 'abcde', { size: 4 })).rejects.toMatchObject({ code: 'local-io' })
    expect(server.activeJobs()).toEqual([])
  })
  it('reports read errors of the source', async () => {
    const { session } = await connect(server)
    const source = new Readable({ read() { this.destroy(Object.assign(new Error('gone'), { code: 'ENOENT' })) } })
    await expect(session.features.write!(file('/b/a'), source, { size: 5 })).rejects.toMatchObject({ code: 'local-not-found' })
    expect(server.activeJobs()).toEqual([])
  })
})

describe('checksums', () => {
  it.each(['MD5', 'CRC_32C', 'SHA_256'] as const)('sends %s where the data policy requires it', async checksum => {
    const before = await spooled()
    Object.assign(server.policies[0]!, { checksum, required: true })
    server.blobSize = 1000
    const { session } = await connect(server)
    const algorithm = { MD5: 'md5', CRC_32C: 'crc32c', SHA_256: 'sha256' }[checksum]
    expect(session.features.checksumAlgorithm).toBe(algorithm)
    await put(session, '/b/blobs', sample(2500))
    const known = sample(700)
    const hash = Buffer.from(CHECKSUMS[checksum].of(known), 'base64').toString('hex')
    await put(session, '/b/known', known, { checksum: { algorithm, hash } })
    expect(server.requests(r => r.method === 'PUT' && !!r.query.job && !r.headers[CHECKSUMS[checksum].header])).toEqual([])
    expect(await session.features.checksum!(file('/b/known'))).toEqual({ algorithm, hash })
    expect((await get(session, '/b/blobs')).equals(sample(2500))).toBe(true)
    expect(await spooled()).toBe(before)
  })
  it('detects data damaged on the way to the store and removes it', async () => {
    server.policies[0]!.checksum = 'CRC_32C'
    server.corrupt = data => { const copy = Buffer.from(data); copy[3]! ^= 1; return copy }
    const { session } = await connect(server)
    expect(session.features.checksumAlgorithm).toBeUndefined()
    await expect(put(session, '/b/a', sample(100))).rejects.toMatchObject({ code: 'checksum-mismatch' })
    expect(bucket.objects.size).toBe(0)
  })
  it('detects damaged downloads', async () => {
    server.blobSize = 100
    const version = server.put(bucket, 'a', sample(300))
    version.blobs[1]!.data = Buffer.alloc(100)
    const { session } = await connect(server)
    await expect(get(session, '/b/a')).rejects.toMatchObject({ code: 'checksum-mismatch' })
    expect(server.activeJobs()).toEqual([])
  })
})

describe('download', () => {
  it('waits for tapes and reads the blobs in order', async () => {
    Object.assign(server, { blobSize: 1000, blobsPerChunk: 1 })
    const data = sample(2500)
    server.put(bucket, 'archive/a.bin', data, { tape: 'TEST01L8' })
    const { session, context } = await connect(server)
    expect((await get(session, '/b/archive/a.bin')).equals(data)).toBe(true)
    expect(trace().filter(t => t.includes('blob'))).toEqual(['GET blob 0', 'GET blob 1000', 'GET blob 2000'])
    const info = context.lines.filter(l => l.kind === 'info').map(l => l.line)
    expect(info[0]).toBe('archive/a.bin is not in the cache of the server and has to be loaded from the archive first')
    expect(info[1]).toBe('Waiting 1 seconds until the server is ready to transfer archive/a.bin')
    context.lines.length = 0
    await get(session, '/b/archive/a.bin')
    expect(context.lines.filter(l => l.kind === 'info')).toEqual([])
    expect(server.activeJobs()).toEqual([])
  })
  it('reads ranges with the blobs that contain them', async () => {
    server.blobSize = 1000
    const data = sample(3500)
    server.put(bucket, 'a', data)
    const { session } = await connect(server)
    for (const [offset, length] of [[500, 1000], [999, 2], [1000, 1000], [3400, undefined], [0, 3500], [3499, 10], [3500, undefined], [9999, 1]] as const) {
      server.log.length = 0
      const part = await get(session, '/b/a', { offset, ...(length !== undefined && { length }) })
      expect(part.equals(data.subarray(offset, length === undefined ? undefined : offset + length)), `${offset}+${length}`).toBe(true)
    }
    server.log.length = 0
    await get(session, '/b/a', { offset: 1500, length: 1000 })
    expect(server.requests(r => r.method === 'GET' && !!r.query.offset).map(r => [r.query.offset, r.headers.range])).toEqual([['1000', 'bytes=1500-1999'], ['2000', 'bytes=2000-2499']])
    expect(server.activeJobs()).toEqual([])
  })
  it('cancels the job when the stream is destroyed, aborted or never read', async () => {
    Object.assign(server, { blobSize: 100_000, retryAfter: 300, tapePolls: Infinity })
    server.put(bucket, 'cached', sample(400_000))
    server.put(bucket, 'tape', 'x', { tape: 'T' })
    const { session } = await connect(server)
    const partly = await session.features.read(file('/b/cached'))
    for await (const _chunk of partly) break
    const unread = await session.features.read(file('/b/cached'))
    unread.destroy()
    await until(() => server.jobs.size === 2 && !server.activeJobs().length)
    const abort = new AbortController()
    const waiting = readAll(await session.features.read(file('/b/tape'), { signal: abort.signal }))
    setTimeout(() => abort.abort(), 100)
    const started = Date.now()
    await expect(waiting).rejects.toMatchObject({ code: 'canceled' })
    expect(Date.now() - started).toBeLessThan(2000)
    await until(() => !server.activeJobs().length)
  })
  it('explains that a tape is not in the library', async () => {
    server.put(bucket, 'a', 'x', { tape: 'TEST079L7' })
    server.ejected.add('TEST079L7')
    const { session } = await connect(server)
    await expect(get(session, '/b/a')).rejects.toMatchObject({ code: 'access-denied', title: 'Data is offline', message: expect.stringContaining('TEST079L7') })
  })
  it('lets the caller retry when the job disappears', async () => {
    server.put(bucket, 'a', 'x', { tape: 'T' })
    const { session } = await connect(server)
    server.before = call => { if (call.key === 'job_chunk') for (const j of server.jobs.values()) j.status = 'CANCELED'; return undefined }
    await expect(get(session, '/b/a')).rejects.toMatchObject({ code: 'retriable' })
    server.before = undefined
    expect((await get(session, '/b/a')).toString()).toBe('x')
  })
})

describe('stalls', () => {
  /** Sockets that are neither closed nor waiting in the pool of the client. */
  const quick = async (operation: Promise<unknown>, abort: AbortController) => {
    const settled = operation.then(() => 'resolved', e => (e as { code: string }).code)
    await delay(150)
    const started = Date.now()
    abort.abort()
    expect(await settled).toBe('canceled')
    expect(Date.now() - started).toBeLessThan(1000)
  }
  /** Delivers `head` and then nothing. */
  const stalling = (head: string) => { let sent = false; return new Readable({ read() { if (!sent) { sent = true; this.push(head) } } }) }

  it.each([[false, 10], [true, 10], [false, undefined]] as const)('an abort ends an upload whose source stalls (checksum required: %s, size: %s)', async (required, size) => {
    Object.assign(server.policies[0]!, { required })
    const { session } = await connect(server)
    const abort = new AbortController()
    const source = stalling('abc')
    await quick(session.features.write!(file('/b/a'), source, { ...(size !== undefined && { size }), signal: abort.signal }), abort)
    expect(source.destroyed).toBe(true)
    expect(server.activeJobs()).toEqual([])
    expect(await spooled()).toBe(0)
    await until(() => server.sockets.every(s => s.idle))
  })
  it('an abort or the end of the reader ends a download that stalls', async () => {
    server.put(bucket, 'a', sample(300_000))
    server.stallAfter = 100_000
    const { session } = await connect(server)
    const abort = new AbortController()
    await quick(readAll(await session.features.read(file('/b/a'), { signal: abort.signal })), abort)
    const stream = await session.features.read(file('/b/a'))
    let bytes = 0
    for await (const chunk of stream) if ((bytes += (chunk as Buffer).length) >= 100_000) break
    expect(stream.destroyed).toBe(true)
    await until(() => server.sockets.every(s => s.idle) && !server.activeJobs().length)
  })
})

it('closes temporary files that were never read', async () => {
  const copy = await spool(bufferStream('data'), 'MD5')
  const stream = copy.open()
  await copy.dispose()
  await until(() => stream.closed)
})

it('keeps a job alive that waits for hours', async () => {
  vi.useFakeTimers()
  try {
    const sent: string[] = []
    const list = (objects: string) => `<MasterObjectList JobId="j" Status="IN_PROGRESS">${objects}</MasterObjectList>`
    let ready = false
    const client = new Ds3Client(async (r: S3Request) => {
      sent.push(`${r.method} ${r.key}`)
      return { header: () => '300', buffer: async () => Buffer.from(list(ready ? '<Objects ChunkId="c" ChunkNumber="1"/>' : '')), discard: async () => undefined } as unknown as HttpResponse
    })
    const waiting = client.waitForChunk('j', 'c')
    await vi.advanceTimersByTimeAsync(2.5 * 3_600_000)
    expect(sent.filter(s => s === 'PUT job/j')).toHaveLength(2)
    expect(sent.filter(s => s === 'GET job_chunk')).toHaveLength(31)
    ready = true
    await vi.advanceTimersByTimeAsync(300_000)
    await waiting
  } finally { vi.useRealTimers() }
})

describe('replacing files', () => {
  it('deletes the old file only where the policy keeps one version, and only when the gateway can write', async () => {
    const { session } = await connect(server)
    await put(session, '/b/a', 'one')
    server.degraded = true
    await expect(put(session, '/b/a', 'two', { exists: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(server.data(bucket, 'a')!.toString()).toBe('one')
    server.degraded = false
    await put(session, '/b/a', 'two', { exists: true })
    expect(server.data(bucket, 'a')!.toString()).toBe('two')
    bucket.policy.versioning = 'KEEP_LATEST'
    const other = (await connect(server)).session
    server.log.length = 0
    await put(other, '/b/a', 'three', { exists: true })
    expect(server.data(bucket, 'a')!.toString()).toBe('three')
    expect(server.requests(r => r.method === 'DELETE')).toEqual([])
  })
  it('deletes nothing before the source has been opened', async () => {
    const { session } = await connect(server)
    await put(session, '/b/a', 'one')
    server.log.length = 0
    const unreadable = () => new Readable({ read() { this.destroy(Object.assign(new Error('locked by another program'), { code: 'EACCES' })) } })
    for (const size of [3, 0]) await expect(session.features.write!(file('/b/a'), unreadable(), { size, exists: true })).rejects.toMatchObject({ code: 'local-access-denied' })
    await expect(session.features.write!(file('/b/a'), bufferStream(''), { size: 3, exists: true })).rejects.toMatchObject({ code: 'local-io' })
    const abort = new AbortController()
    const stalled = session.features.write!(file('/b/a'), new Readable({ read() { setTimeout(() => abort.abort(), 50) } }), { size: 3, exists: true, signal: abort.signal })
    await expect(stalled).rejects.toMatchObject({ code: 'canceled' })
    expect(server.requests(r => r.method === 'DELETE' && r.path === '/b/a')).toEqual([])
    expect(server.data(bucket, 'a')!.toString()).toBe('one')
    expect(server.activeJobs()).toEqual([])
  })
  it('deletes nothing before the gateway accepted a job of that size', async () => {
    const { session } = await connect(server)
    await put(session, '/b/a', 'one')
    const refuse = (status: number, message: string) => {
      server.before = call => call.query.operation === 'start_bulk_put' && !call.body.includes('"a"') ? { status, body: `<Error><Code>X</Code><Message>${message}</Message></Error>` } : undefined
    }
    refuse(403, 'No permission to create jobs')
    await expect(put(session, '/b/a', 'two', { exists: true })).rejects.toMatchObject({ code: 'access-denied', message: 'No permission to create jobs' })
    refuse(409, 'The storage domain is full')
    await expect(put(session, '/b/a', 'two', { exists: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(server.data(bucket, 'a')!.toString()).toBe('one')
    server.before = undefined
    await put(session, '/b/a', 'two', { exists: true })
    expect([...bucket.objects.keys()]).toEqual(['a'])
    expect(server.activeJobs()).toEqual([])
  })
  it('says that the old file is gone when the upload fails after its deletion', async () => {
    const { session, context } = await connect(server)
    await put(session, '/b/a', 'one')
    server.before = call => call.method === 'PUT' && call.query.job ? { status: 403, body: '<Error><Code>AccessDenied</Code><Message>Out of cache</Message></Error>' } : undefined
    await expect(put(session, '/b/a', 'two', { exists: true })).rejects.toMatchObject({
      code: 'access-denied', path: '/b/a',
      message: 'The data policy keeps only one version, so the existing file was deleted before the upload, which then failed: Out of cache',
    })
    expect(context.lines).toContainEqual({ kind: 'info', line: 'Deleted /b/a, because the data policy keeps only one version of a file' })
    // A file that did not exist before was not deleted either.
    await expect(put(session, '/b/new', 'two')).rejects.toMatchObject({ message: 'Out of cache' })
  })
  it('replaces the file when the answer to its deletion was lost', async () => {
    const { session } = await connect(server, { options: { 'connection.retry': '1' } })
    await put(session, '/b/a', 'one')
    let lost = 0
    server.before = call => {
      if (call.method !== 'DELETE' || call.key !== 'a' || lost++) return undefined
      bucket.objects.delete('a')
      return { status: 503, body: '<Error><Code>SERVICE_UNAVAILABLE</Code><Message>busy</Message></Error>' }
    }
    await put(session, '/b/a', 'two', { exists: true })
    expect(lost).toBe(2)
    expect(server.data(bucket, 'a')!.toString()).toBe('two')
  })
  it('does not touch a file that another program is just uploading', async () => {
    const { session } = await connect(server)
    server.before = call => call.query.operation === 'start_bulk_put' && call.body.includes('"a"') ? { status: 409, body: '<Error><Code>CONFLICT</Code><Message>a is part of an active job</Message></Error>' } : undefined
    await expect(put(session, '/b/a', 'two')).rejects.toMatchObject({ code: 'conflict', message: 'a is part of an active job' })
    expect(server.requests(r => r.method === 'DELETE' && r.path === '/b/a')).toEqual([])
  })
  it('does not replace a folder', async () => {
    const { session } = await connect(server)
    await session.features.mkdir!(folder('/b/dir'))
    await expect(session.features.mkdir!(folder('/b/dir'))).rejects.toMatchObject({ code: 'conflict' })
    expect(bucket.objects.get('dir/')).toHaveLength(1)
  })
})
