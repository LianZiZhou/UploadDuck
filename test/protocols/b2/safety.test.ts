import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Host, PathRef, Session, SessionFeatures } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/b2/index.ts'
import { file, folder } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { B2Server, MASTER } from './server.ts'
import type { MockBucket } from './server.ts'

const [descriptor] = protocol.descriptors
const volume = (path: string): PathRef => ({ path, type: 'volume' })
let server: B2Server
beforeAll(async () => { server = await new B2Server().start() })
afterAll(() => server.stop())

async function connect(host: Partial<Host> = {}, confirm = true): Promise<Session> {
  const context = createTestContext({ confirm, credentials: { username: MASTER.id, password: MASTER.key }, options: { 'connection.retry': '1' } })
  const session = protocol.createSession(testHost(descriptor!, { port: server.port, ...host }), descriptor!, context)
  await session.connect()
  return session
}
const open = async (host?: Partial<Host>, confirm?: boolean): Promise<SessionFeatures> => (await connect(host, confirm)).features

describe('b2 safety', () => {
  let bucket: MockBucket
  let base: string
  let f: SessionFeatures
  let serial = 0
  beforeEach(async () => {
    bucket = server.bucket(`safe-bucket-${++serial}`); base = '/' + bucket.name
    server.calls.length = 0; server.faults.length = 0; server.ignoreRanges = false; server.stallDownloads = false; server.onCall = undefined
    f = await open()
  })
  const actions = (name?: string) => server.versions(bucket, name).map(v => v.action)

  it('deletes buckets only when the bucket itself is requested', async () => {
    for (const b of [server.buckets[0]!, bucket]) server.put(b, 'a.txt', 'a')
    for (const ref of [folder('/'), volume('/'), folder(base), volume(`${base}/a.txt`)]) await expect(f.delete!.run([ref])).rejects.toMatchObject({ name: 'BackendError', code: 'unsupported' })
    for (const b of [server.buckets[0]!, bucket]) expect(server.versions(b).every(v => v.action === 'upload')).toBe(true)
    expect(server.calls.filter(c => /hide|delete/.test(c.operation))).toEqual([])
  })
  it('hides nothing before the copy is confirmed', async () => {
    server.put(bucket, 'a.txt', 'a'); server.put(bucket, 'big', '', { size: 6_000_000_000 }); server.put(bucket, 'd/1', '1'); server.put(bucket, 'd/2', '2')
    server.fail('b2_copy_file', { status: 500, code: 'internal_error' }, 2)
    await expect(f.move!.run(file(`${base}/a.txt`), file(`${base}/b.txt`))).rejects.toMatchObject({ code: 'retriable' })
    server.fail('b2_copy_part', { status: 400, code: 'bad_request', message: 'refused' })
    await expect(f.move!.run(file(`${base}/big`), file(`${base}/big2`))).rejects.toMatchObject({ code: 'invalid-argument' })
    server.fail('b2_finish_large_file', { status: 400, code: 'bad_request', message: 'refused' })
    await expect(f.move!.run(file(`${base}/big`), file(`${base}/big2`))).rejects.toMatchObject({ code: 'invalid-argument' })
    server.fail('b2_copy_file', { status: 403, code: 'storage_cap_exceeded' })
    await expect(f.move!.run(folder(`${base}/d`), folder(`${base}/e`))).rejects.toMatchObject({ code: 'quota-exceeded' })
    expect(server.count('b2_hide_file')).toBeLessThanOrEqual(1)
    for (const name of ['a.txt', 'big']) expect(actions(name)).toEqual(['upload'])
    expect(server.versions(bucket).filter(v => v.action === 'start')).toEqual([])
    for (const n of ['1', '2']) expect(server.text(bucket, `d/${n}`) ?? server.text(bucket, `e/${n}`)).toBe(n)
  })
  it('discards an upload that was opened while it was canceled', async () => {
    server.put(bucket, 'big', '', { size: 6_000_000_000 })
    for (const [i, start] of [
      (signal: AbortSignal) => f.multipart!.create(file(`${base}/x`), { signal }),
      (signal: AbortSignal) => f.copy!.run(file(`${base}/big`), file(`${base}/x`), { signal }),
    ].entries()) {
      const controller = new AbortController()
      server.onCall = operation => { if (operation === 'b2_start_large_file') controller.abort() }
      await expect(start(controller.signal)).rejects.toMatchObject({ code: 'canceled' })
      await expect.poll(() => server.count('b2_cancel_large_file')).toBe(i + 1)
      expect(server.versions(bucket).filter(v => v.action === 'start')).toEqual([])
    }
  })
  it('discards unfinished uploads also when the session is closed right after the cancellation', async () => {
    // Canceled while the file is started, and in the middle of the content.
    for (const stage of ['b2_start_large_file', 'b2_get_upload_part_url']) {
      const session = await connect(), controller = new AbortController()
      server.onCall = async operation => { if (operation === stage) { controller.abort(); await delay(100) } }
      await expect(session.features.write!(file(`${base}/x`), bufferStream(randomBytes(25_000_000)), { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
      await session.close()
      expect([stage, actions()]).toEqual([stage, []])
    }
    expect(server.count('b2_cancel_large_file')).toBe(2)
  })
  it('closes after a few seconds when the server does not answer, and at once when there is nothing to discard', async () => {
    for (const [wait, min, max] of [[4500, 1000, 4000], [0, 0, 500]] as const) {
      const session = await connect(), controller = new AbortController()
      server.onCall = async operation => { if (wait && operation === 'b2_start_large_file') { controller.abort(); await delay(wait) } }
      await session.features.multipart!.create(file(`${base}/x`), { signal: controller.signal }).catch(() => {})
      const started = Date.now()
      await session.close()
      expect(Date.now() - started).toBeGreaterThanOrEqual(min)
      expect(Date.now() - started).toBeLessThan(max)
    }
  }, 15_000)
  it('does not move a folder to the place of the one that contains it', async () => {
    for (const n of ['x/y/f', 'x/y/y/zz']) server.put(bucket, n, n)
    for (const feature of [f.move!, f.copy!]) await expect(feature.run(folder(`${base}/x/y`), folder(`${base}/x`), { overwrite: true })).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(actions()).toEqual(['upload', 'upload'])
  })
  it('recognises a deletion whose answer got lost', async () => {
    const old = server.put(bucket, 'a.txt', '1')
    server.put(bucket, 'a.txt', '2')
    server.fail('b2_delete_file_version', { reset: 'after' })
    await f.delete!.run([{ ...file(`${base}/a.txt`), versionId: old.id }])
    expect(actions()).toEqual(['upload'])
    await expect(f.delete!.run([{ ...file(`${base}/a.txt`), versionId: old.id }])).rejects.toMatchObject({ code: 'not-found' })
    server.fail('b2_delete_file_version', { reset: 'after' })
    server.fail('b2_delete_bucket', { reset: 'after' })
    await f.delete!.run([volume(base)])
    expect(server.buckets).not.toContain(bucket)
  }, 30_000)
  it('changes no access rights on a read-only connection', async () => {
    const { acl } = await open({ readOnly: true })
    const everyone = { kind: 'group', identifier: 'AllUsers', role: 'READ' } as const
    await expect(acl!.set(volume(base), { entries: [everyone] })).rejects.toMatchObject({ code: 'access-denied' })
    expect(acl!.roles(volume(base))).toEqual([])
    expect(bucket.type).toBe('allPrivate')
  })
  it('turns versioning off only after a confirmation, because that deletes the history', async () => {
    const logs = { fileNamePrefix: 'logs/', daysFromHidingToDeleting: 1 }
    bucket.lifecycle = [logs]
    const config = f.versioning!.config!
    expect(await config.get(volume(base))).toEqual({ enabled: true })
    await expect((await open({}, false)).versioning!.config!.set(volume(base), { enabled: false })).rejects.toMatchObject({ code: 'canceled' })
    expect(bucket.lifecycle).toEqual([logs])
    await config.set(volume(base), { enabled: false })
    expect(bucket.lifecycle).toMatchObject([logs, { fileNamePrefix: '', daysFromHidingToDeleting: 1, daysFromUploadingToHiding: null }])
    expect(await config.get(volume(base))).toEqual({ enabled: false })
    await config.set(volume(base), { enabled: true })
    expect(bucket.lifecycle).toEqual([logs])
    expect((await open({ readOnly: true })).versioning!.config).toBeUndefined()
    await f.lifecycle!.set(volume(base), { expirationDays: 30 })
    await config.set(volume(base), { enabled: true })
    expect(await f.lifecycle!.get(volume(base))).toEqual({ expirationDays: 30 })
  })
  it('never returns more than the requested range', async () => {
    server.put(bucket, 'a.txt', '0123456789')
    const range = async (offset: number, length: number) => (await readAll(await f.read(file(`${base}/a.txt`), { offset, length }))).toString()
    expect(await range(0, 4)).toBe('0123')
    server.ignoreRanges = true
    await expect(range(0, 4)).rejects.toMatchObject({ code: 'interoperability' })
    expect(await range(0, 10)).toBe('0123456789')
  })
  it('tells versions of the same size and date apart', async () => {
    const stats = []
    for (const content of ['one', 'two']) {
      const { attributes } = await f.write!(file(`${base}/a.txt`), bufferStream(content), { size: 3, modified: 1e12 })
      expect((await f.stat(file(`${base}/a.txt`))).attributes.etag).toBe(attributes.etag)
      stats.push(attributes.etag)
    }
    expect(stats[0]).toEqual(expect.any(String))
    expect(stats[0]).not.toBe(stats[1])
  })
  it('drops all upload addresses after one was refused', async () => {
    const data = randomBytes(5_000_000)
    const send = (n: string) => f.write!(file(`${base}/${n}`), bufferStream(data), { size: data.length })
    server.latency = 100
    await Promise.all(['a', 'b', 'c'].map(send))
    server.latency = 0
    server.expireUploadUrls()
    // The server closes the connection after refusing, which may hide the answer from a client that is still sending.
    await expect(send('d')).rejects.toMatchObject({ code: expect.stringMatching(/^(retriable|connection-lost)$/) })
    await send('d')
  })
  it('lists unfinished uploads by date', async () => {
    const target = file(`${base}/big`)
    for (let i = 0; i < 3; i++) await f.multipart!.create(target, {})
    const pending = await f.multipart!.pending!(target)
    expect(pending.map(p => p.createdAt)).toEqual(pending.map(p => p.createdAt!).toSorted((a, b) => b - a))
    expect(pending).toHaveLength(3)
  })

  describe('stalled transfers', () => {
    const silent = (bytes: number) => { const source = new Readable({ read() { /* nothing more comes */ } }); source.push(Buffer.alloc(bytes)); return source }
    const quickly = async (action: Promise<unknown>) => {
      const started = Date.now()
      await expect(action).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
      expect(Date.now() - started).toBeLessThan(1500)
      await closed()
    }
    const closed = async () => { for (let i = 0; i < 100 && server.open.size; i++) await delay(10); expect(server.open.size).toBe(0) }

    it.each([[1000, 5000], [1000, 6_000_000], [1000, undefined], [25_000_000, undefined], [1000, 5_000_000_000], [1000, 200_000_000_000]])('end after %d of %s bytes', async (sent, size) => {
      const source = silent(sent)
      await quickly(f.write!(file(`${base}/f`), source, { ...(size && { size }), signal: AbortSignal.timeout(500) }))
      expect(source.destroyed).toBe(true)
      // The unfinished file is removed after the operation has ended.
      for (let i = 0; i < 100 && actions().length; i++) await delay(10)
      expect(actions()).toEqual([])
    })
    it('end for single parts', async () => {
      const upload = await f.multipart!.create(file(`${base}/f`), { size: 20_000_000 })
      const source = silent(1000)
      await quickly(f.multipart!.uploadPart(upload, 1, source, { offset: 0, size: 10_000_000, signal: AbortSignal.timeout(300) }))
      expect(source.destroyed).toBe(true)
    })
    it('end when the server refuses the content while the source is silent', async () => {
      server.fail('b2_upload_part', { status: 503, code: 'service_unavailable' })
      const source = silent(1000), started = Date.now()
      await expect(f.write!(file(`${base}/f`), source, { size: 200_000_000_000 })).rejects.toMatchObject({ code: 'retriable' })
      expect(Date.now() - started).toBeLessThan(1500)
      expect(source.destroyed).toBe(true)
      await closed()
    })
    it('end for downloads, also when the reader stops', async () => {
      server.put(bucket, 'a', 'x'.repeat(100_000))
      server.stallDownloads = true
      await quickly(f.read(file(`${base}/a`), { signal: AbortSignal.timeout(300) }).then(readAll))
      for await (const _ of await f.read(file(`${base}/a`))) break
      await closed()
    })
  })
})
