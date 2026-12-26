import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MultipartUpload, Session, UploadedPart } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder } from '../../support/conformance.ts'
import { SwiftMock } from './server.ts'
import type { StoredObject } from './server.ts'
import { collect, open, volume } from './support.ts'

const MIB = 1024 ** 2
const SEGMENTS = '.c-segments'
const md5 = (data: string | Buffer) => createHash('md5').update(data).digest('hex')
let mock: SwiftMock, s: Session
beforeEach(async () => {
  mock = await SwiftMock.start()
  mock.addContainer('c')
  mock.region().info.slo.min_segment_size = MIB
  s = (await open(mock)).session
})
afterEach(async () => { await s.close(); await mock.stop(); expect(mock.violations).toEqual([]) })
const content = async (path: string) => readAll(await s.features.read(file(path)))
const reopen = async (options: Record<string, string> = {}) => { await s.close(); s = (await open(mock, { options })).session }

/** Uploads in uneven parts, the last one first. */
async function upload(path: string, data: Buffer, sizes = [MIB + 1, 2 * MIB], size = data.length): Promise<{ upload: MultipartUpload; parts: UploadedPart[] }> {
  const mp = s.features.multipart!
  const created = await mp.create(file(path), { size, contentType: 'video/mp4', metadata: { Title: 'Fílm' } })
  const ranges: [number, number][] = []
  for (let offset = 0, i = 0; offset < data.length; i++) { const size = Math.min(sizes[i % sizes.length]!, data.length - offset); ranges.push([offset, size]); offset += size }
  const parts = await Promise.all(ranges.map(([offset, size], i) => mp.uploadPart(created, i + 1, bufferStream(data.subarray(offset, offset + size)), { offset, size })).reverse())
  return { upload: created, parts }
}
async function store(path: string, data: Buffer) { const u = await upload(path, data); return s.features.multipart!.complete(u.upload, u.parts) }
/** A manifest with segments as other clients create it. */
function addSlo(key: string, container: string, parts: string[], container2 = 'c'): StoredObject {
  if (!mock.region().containers.has(container)) mock.addContainer(container)
  const slo = parts.map((p, i) => { const name = `${key}/${i}`; const o = mock.addObject(container, name, p); return { path: `/${container}/${name}`, container, key: name, etag: o.etag, bytes: p.length } })
  return mock.addObject(container2, key, '', { slo, etag: md5(slo.map(e => e.etag).join('')) })
}

describe('static large objects', () => {
  it('join segments of any size', async () => {
    mock.container('c').policy = 'silver'; mock.container('c').read = '.r:*,.rlistings'
    const data = randomBytes(5 * MIB + 123)
    const result = await store('/c/dir/fílm.mp4', data)
    // Parts arrive in any order; the manifest follows their names.
    const segments = mock.keys(SEGMENTS).map(k => mock.container(SEGMENTS).objects.get(k)!)
    expect(result.attributes).toMatchObject({ size: data.length, etag: md5(segments.map(o => o.etag).join('')) })
    expect(mock.keys(SEGMENTS)).toEqual([1, 2, 3, 4].map(n => expect.stringMatching(new RegExp(`^dir/fílm\\.mp4/slo/[\\d.]+/${data.length}/0000000${n}$`))))
    const manifest = mock.log.find(l => l.query.includes('multipart-manifest=put'))!
    expect(manifest.headers.etag).toBe(result.attributes.etag)
    // Readers of the file need its segments too, but need not list them.
    expect(mock.container(SEGMENTS)).toMatchObject({ policy: 'silver', read: '.r:*' })
    const [item] = await collect(s.features.list(folder('/c/dir')))
    expect(item!.attributes).toMatchObject({ size: data.length, etag: result.attributes.etag })
    expect(item!.attributes.checksum).toBeUndefined()
    const found = await s.features.stat(file('/c/dir/fílm.mp4'))
    expect(found.attributes).toMatchObject({ size: data.length, contentType: 'video/mp4', metadata: { Title: 'Fílm' }, custom: { 'swift.largeObject': 'static' } })
    expect(found.attributes.checksum).toBeUndefined()
    expect((await content('/c/dir/fílm.mp4')).equals(data)).toBe(true)
    expect((await readAll(await s.features.read(file('/c/dir/fílm.mp4'), { offset: MIB - 5, length: 20 }))).equals(data.subarray(MIB - 5, MIB + 15))).toBe(true)
  })
  it('use the documented options and limits', async () => {
    const mp = s.features.multipart!
    expect(mp).toMatchObject({ threshold: 2 * 1024 ** 3, minPartSize: MIB, maxParts: 1000, parallel: true })
    expect(mp.partMultiple).toBeUndefined()
    expect(mp.partSize(3 * 1024 ** 3)).toBe(100_000_000)
    for (const size of [200 * 1024 ** 3, 4 * 1024 ** 4]) expect(Math.ceil(size / mp.partSize(size))).toBeLessThanOrEqual(1000)
    await reopen({ 'openstack.upload.largeobject.size': String(5 * MIB), 'openstack.upload.largeobject.threshold': '7' })
    expect(s.features.multipart!.partSize(10)).toBe(5 * MIB)
    expect(s.features.multipart!.threshold).toBe(7)
    delete mock.region().info.slo
    await reopen()
    expect(s.features.multipart).toBeUndefined()
  })
  it('verify the checksums of parts', async () => {
    const mp = s.features.multipart!
    const created = await mp.create(file('/c/f'), { size: 3 })
    await expect(mp.uploadPart(created, 1, bufferStream('abc'), { offset: 0, size: 3, checksum: { algorithm: 'md5', hash: md5('abd') } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    const part = await mp.uploadPart(created, 1, bufferStream('abc'), { offset: 0, size: 3 })
    await expect(mp.complete(created, [{ ...part, etag: md5('other') }])).rejects.toMatchObject({ name: 'BackendError', code: 'invalid-argument', message: expect.stringContaining('Etag Mismatch') })
    await expect(s.features.stat(file('/c/f'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('can be resumed after a restart and aborted', async () => {
    const data = randomBytes(3 * MIB)
    const { upload: first } = await upload('/c/f', data.subarray(0, 2 * MIB), [MIB], data.length)
    await new Promise(r => setTimeout(r, 5))
    await upload('/c/f', data.subarray(0, MIB), [MIB])
    await upload('/c/f/child', data.subarray(0, MIB), [MIB])
    await reopen()
    const mp = s.features.multipart!
    const pending = await mp.pending!(file('/c/f'))
    expect(pending).toHaveLength(2)
    expect(pending[0]!.createdAt).toBeGreaterThan(pending[1]!.createdAt!)
    expect(pending[1]).toMatchObject({ id: first.id, state: first.state })
    const parts = await mp.listParts!(pending[1]!)
    expect(parts.map(p => [p.number, p.size, p.etag])).toEqual([[1, MIB, md5(data.subarray(0, MIB))], [2, MIB, md5(data.subarray(MIB, 2 * MIB))]])
    parts.push(await mp.uploadPart(pending[1]!, 3, bufferStream(data.subarray(2 * MIB)), { offset: 2 * MIB, size: MIB }))
    await mp.complete(pending[1]!, parts)
    expect((await content('/c/f')).equals(data)).toBe(true)
    expect((await s.features.stat(file('/c/f'))).attributes).toMatchObject({ contentType: 'video/mp4', metadata: { Title: 'Fílm' } })
    await mp.abort(pending[0]!)
    expect(await mp.pending!(file('/c/f'))).toEqual([])
    expect((await content('/c/f')).equals(data)).toBe(true)
    expect(await mp.pending!(file('/c/never'))).toEqual([])
  })
  it('repeat a completion whose answer was lost', async () => {
    const data = randomBytes(2 * MIB)
    const { upload: u, parts } = await upload('/c/f', data)
    await s.features.multipart!.complete(u, parts)
    await s.features.multipart!.complete(u, parts)
    expect((await content('/c/f')).equals(data)).toBe(true)
  })
  it('are complete when only the answer of the server got lost', async () => {
    mock.region().info.swift.max_file_size = 3 * MIB
    await reopen({ 'openstack.upload.largeobject.size': String(MIB) })
    const data = randomBytes(5 * MIB)
    mock.lose = r => r.query.get('multipart-manifest') === 'put'
    await s.features.write!(file('/c/f'), bufferStream(data), { size: data.length })
    expect((await content('/c/f')).equals(data)).toBe(true)
  })
  it('are not in danger after a cancellation that came too late', async () => {
    const data = randomBytes(2 * MIB), { upload: u, parts } = await upload('/c/f', data), abort = new AbortController()
    mock.lose = r => { if (r.query.get('multipart-manifest') !== 'put') return false; abort.abort(); return true }
    await expect(s.features.multipart!.complete(u, parts, { signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
    expect(await s.features.multipart!.pending!(file('/c/f'))).toEqual([])
    await s.features.move!.run(file('/c/f'), file('/c/g'))
    await s.features.multipart!.abort(u)
    expect((await content('/c/g')).equals(data)).toBe(true)
  })
  it('keep the segments when nobody knows whether the server joins them, as an upload that can be continued', async () => {
    mock.region().info.swift.max_file_size = 3 * MIB
    await reopen({ 'openstack.upload.largeobject.size': String(MIB) })
    const data = randomBytes(5 * MIB), mp = s.features.multipart!
    mock.fail = r => r.query.get('multipart-manifest') === 'put' ? 503 : undefined
    await expect(s.features.write!(file('/c/f'), bufferStream(data), { size: data.length })).rejects.toMatchObject({ code: 'retriable' })
    const [pending] = await mp.pending!(file('/c/f'))
    await mp.complete(pending!, await mp.listParts!(pending!))
    expect((await content('/c/f')).equals(data)).toBe(true)
    // A definite refusal does not leave anything behind.
    mock.fail = r => r.query.get('multipart-manifest') === 'put' ? 403 : undefined
    await expect(s.features.write!(file('/c/g'), bufferStream(data), { size: data.length })).rejects.toMatchObject({ code: 'access-denied' })
    expect(mock.keys(SEGMENTS).some(k => k.startsWith('g/'))).toBe(false)
  })
  it('keep their segments when the server gives up deleting before it reaches them', async () => {
    const data = randomBytes(2 * MIB)
    for (const name of ['a', 'b', 'c']) mock.addObject('c', name, 'x')
    await store('/c/large', data)
    mock.region().info.bulk_delete.max_failed_deletes = 2
    mock.refuse = path => /^\/c\/[ab]$/.test(path)
    const deleted: string[] = []
    await expect(s.features.delete!.run([file('/c/a'), file('/c/b'), file('/c/c'), file('/c/large')], { onDeleted: i => deleted.push(i.path) })).rejects.toMatchObject({ name: 'BackendError' })
    expect(deleted).toEqual([])
    expect((await content('/c/large')).equals(data)).toBe(true)
  })
  it('are deleted with their segments', async () => {
    await store('/c/a', randomBytes(2 * MIB)); await store('/c/dir/b', randomBytes(2 * MIB)); await store('/c/keep', randomBytes(2 * MIB))
    mock.addObject('c', 'plain', 'x')
    await s.features.delete!.run([file('/c/a'), file('/c/plain'), folder('/c/dir')])
    expect(mock.keys('c')).toEqual(['keep'])
    expect(mock.keys(SEGMENTS).every(k => k.startsWith('keep/'))).toBe(true)
    await s.features.delete!.run([volume('/c')])
    expect([...mock.region().containers.keys()]).toEqual([])
  })
  it('leave no segments behind when they are replaced', async () => {
    await store('/c/f', randomBytes(2 * MIB))
    await store('/c/f', randomBytes(2 * MIB + 1))
    expect(mock.keys(SEGMENTS)).toHaveLength(2)
    await s.features.write!(file('/c/f'), bufferStream('small'), { size: 5, exists: true })
    expect(mock.keys(SEGMENTS)).toEqual([])
  })
  it('are renamed without copying and stay independent of the old name', async () => {
    const data = randomBytes(2 * MIB)
    await store('/c/old', data)
    const puts = mock.log.length
    await s.features.move!.run(file('/c/old'), file('/c/new'))
    expect(mock.container('c').objects.get('new')!.slo).toHaveLength(2)
    expect(mock.log.slice(puts).some(l => l.path.includes('segments') && l.method === 'PUT')).toBe(false)
    // The segments still carry the old name. Nothing about that name may endanger them.
    expect(await s.features.multipart!.pending!(file('/c/old'))).toEqual([])
    await s.features.write!(file('/c/old'), bufferStream('other'), { size: 5 })
    await s.features.delete!.run([file('/c/old')])
    expect((await content('/c/new')).equals(data)).toBe(true)
    await s.features.delete!.run([file('/c/new')])
    expect(mock.keys(SEGMENTS)).toEqual([])
  })
  it('are copied so that both files can be deleted separately', async () => {
    mock.addContainer('d')
    const data = randomBytes(3 * MIB)
    await store('/c/f', data)
    await s.features.copy!.run(file('/c/f'), file('/c/joined'))
    expect(mock.container('c').objects.get('joined')!.slo).toBeUndefined()
    // Too large for a single copy: every segment gets its own.
    mock.region().info.swift.max_file_size = 2 * MIB
    await reopen()
    await s.features.copy!.run(file('/c/f'), file('/d/copy'))
    expect(mock.container('d').objects.get('copy')).toMatchObject({ type: 'video/mp4', meta: { title: 'F%C3%ADlm' } })
    expect(mock.keys('.d-segments')).toHaveLength(2)
    await s.features.move!.run(file('/c/f'), file('/d/moved'))
    expect(mock.keys(SEGMENTS)).toEqual([])
    await s.features.delete!.run([file('/d/copy')])
    expect((await content('/d/moved')).equals(data)).toBe(true)
    expect((await content('/c/joined')).equals(data)).toBe(true)
  })
  it.each(['canceled', 'failed'])('leave nothing behind when copying their segments is %s', async how => {
    mock.addContainer('d')
    await store('/c/f', randomBytes(3 * MIB))
    mock.region().info.swift.max_file_size = 2 * MIB
    await reopen()
    const controller = new AbortController()
    let copies = 0
    // The server goes on with the second segment while the client is already giving up.
    mock.before = async r => {
      if (r.method !== 'PUT' || !r.headers['x-copy-from']) return
      if (++copies === 1) return how === 'failed' ? void mock.container(SEGMENTS).objects.delete(decodeURIComponent(String(r.headers['x-copy-from'])).split('/').slice(2).join('/')) : controller.abort()
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    await expect(s.features.copy!.run(file('/c/f'), file('/d/copy'), { signal: controller.signal })).rejects.toMatchObject({ code: how === 'failed' ? 'not-found' : 'canceled' })
    await expect.poll(() => mock.log.filter(r => r.headers['x-copy-from'] && r.path.includes('.d-segments')).length).toBe(2)
    await expect.poll(() => mock.keys('.d-segments')).toEqual([])
  })
  it('leave no marker behind when an upload is canceled while it is opened', async () => {
    const controller = new AbortController()
    mock.before = r => { if (r.method === 'PUT' && r.path.endsWith('/upload.json')) controller.abort() }
    await expect(s.features.multipart!.create(file('/c/f'), { size: 3 * MIB, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    await expect.poll(() => mock.log.filter(r => r.method === 'DELETE' && r.path.endsWith('/upload.json')).length).toBe(1)
    expect(mock.keys(SEGMENTS)).toEqual([])
  })
  it('survive the deletion and replacement of a symbolic link to them', async () => {
    const data = randomBytes(2 * MIB)
    await store('/c/large', data)
    for (const name of ['link', 'link2']) mock.addObject('c', name, '', { symlink: 'c/large' })
    expect((await content('/c/link')).equals(data)).toBe(true)
    await s.features.delete!.run([file('/c/link')])
    await s.features.write!(file('/c/link2'), bufferStream('new'), { size: 3, exists: true })
    expect((await content('/c/large')).equals(data)).toBe(true)
  })
  it('do not lose ordinary files that a manifest refers to', async () => {
    mock.addObject('c', 'part1', 'one'); mock.addObject('c', 'part2', 'two')
    const slo = ['part1', 'part2'].map(key => ({ path: `/c/${key}`, container: 'c', key, etag: mock.container('c').objects.get(key)!.etag, bytes: 3 }))
    mock.addObject('c', 'both', '', { slo, etag: md5(slo.map(e => e.etag).join('')) })
    addSlo('cli', 'c_segments', ['1', '2'])
    expect((await content('/c/both')).toString()).toBe('onetwo')
    await s.features.delete!.run([file('/c/both'), file('/c/cli')])
    expect(mock.keys('c')).toEqual(['part1', 'part2'])
    expect(mock.keys('c_segments')).toEqual([])
  })
})

describe('writing without announced size', () => {
  it('splits what does not fit into one object', async () => {
    mock.region().info.swift.max_file_size = 3 * MIB
    await reopen({ 'openstack.upload.largeobject.size': String(MIB) })
    const data = randomBytes(5 * MIB + 7)
    await s.features.write!(file('/c/known'), bufferStream(data), { size: data.length, checksum: { algorithm: 'md5', hash: md5(data) } })
    const pieces = Readable.from((function* () { for (let i = 0; i < data.length; i += 70_001) yield data.subarray(i, i + 70_001) })(), { objectMode: false })
    const result = await s.features.write!(file('/c/unknown'), pieces, { contentType: 'video/mp4' })
    expect(result.attributes.size).toBe(data.length)
    for (const name of ['known', 'unknown']) {
      expect(mock.container('c').objects.get(name)!.slo).toHaveLength(6)
      expect((await content('/c/' + name)).equals(data)).toBe(true)
    }
  })
  it('lets segments grow to stay within the number that a manifest may have', async () => {
    Object.assign(mock.region().info.slo, { max_manifest_segments: 10 })
    await reopen({ 'openstack.upload.largeobject.size': String(MIB) })
    const data = randomBytes(24 * MIB + 5)
    await s.features.write!(file('/c/f'), Readable.from((function* () { for (let i = 0; i < data.length; i += MIB) yield data.subarray(i, i + MIB) })(), { objectMode: false }), {})
    expect(mock.container('c').objects.get('f')!.slo!.map(e => e.bytes / MIB).slice(0, 4)).toEqual([1, 2, 4, 8])
    expect((await content('/c/f')).equals(data)).toBe(true)
  })
  it('removes the segments of a failed upload', async () => {
    mock.region().info.swift.max_file_size = 3 * MIB
    await reopen({ 'openstack.upload.largeobject.size': String(MIB) })
    const data = randomBytes(5 * MIB)
    const broken = Readable.from((async function* () { yield data; throw new Error('disk') })(), { objectMode: false })
    await expect(s.features.write!(file('/c/f'), broken, {})).rejects.toMatchObject({ name: 'BackendError' })
    await expect(s.features.write!(file('/c/f'), bufferStream(data), { size: data.length, checksum: { algorithm: 'md5', hash: md5('x') } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    expect(mock.keys('c')).toEqual([])
    expect(mock.keys(SEGMENTS)).toEqual([])
  })
})

describe('dynamic large objects', () => {
  beforeEach(() => {
    mock.addContainer('c_segments')
    for (const [i, p] of ['one', 'two', 'three'].entries()) mock.addObject('c_segments', `big file/1/${i}`, p)
    mock.addObject('c_segments', 'big file 2/0', 'unrelated')
    mock.addObject('c', 'big file', '', { dlo: 'c_segments/big%20file/', type: 'text/plain' })
    mock.addObject('c', 'empty', '')
  })
  it('are listed with their real size and read', async () => {
    const items = await collect(s.features.list(volume('/c')))
    expect(items.map(i => [i.name, i.attributes.size])).toEqual([['big file', 11], ['empty', 0]])
    expect((await content('/c/big file')).toString()).toBe('onetwothree')
    expect((await s.features.stat(file('/c/big file'))).attributes).toMatchObject({ size: 11, custom: { 'swift.largeObject': 'dynamic' } })
  })
  it('stay manifests when their metadata changes or they are renamed', async () => {
    await s.features.metadata!.set(file('/c/big file'), { Title: 'x' })
    expect((await content('/c/big file')).toString()).toBe('onetwothree')
    await s.features.move!.run(file('/c/big file'), file('/c/renamed'))
    expect((await content('/c/renamed')).toString()).toBe('onetwothree')
  })
  it('are deleted with exactly their segments', async () => {
    await s.features.delete!.run([file('/c/big file')])
    expect(mock.keys('c')).toEqual(['empty'])
    expect(mock.keys('c_segments')).toEqual(['big file 2/0'])
  })
  it('never delete a whole container because of a manifest without prefix', async () => {
    mock.addObject('c', 'all', '', { dlo: 'c_segments/' })
    await s.features.delete!.run([file('/c/all')])
    expect(mock.keys('c_segments')).toHaveLength(4)
  })
})
