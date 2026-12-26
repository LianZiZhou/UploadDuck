import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, Session, UploadedPart } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder } from '../../support/conformance.ts'
import { GoogleStorage } from './mock.ts'
import type { Logged } from './mock.ts'
import { open } from './support.ts'

/** What must not be lost or misreported when something goes wrong in the middle. */
const MIB = 1024 * 1024
let server: GoogleStorage, session: Session
beforeAll(async () => { server = new GoogleStorage(); await server.start() })
afterAll(() => server.stop())
beforeEach(async () => {
  server.buckets.clear(); server.uploads.clear()
  server.addBucket('b'); server.addBucket('c')
  ;({ session } = await open(server, { options: { 'connection.retry': '1' } }))
  server.requests.length = 0
  return async () => {
    await session.close()
    server.lose = undefined; server.before = undefined; server.corrupt = false
    expect(server.violations.splice(0)).toEqual([])
  }
})
const volume = (name: string): PathRef => ({ path: `/${name}`, type: 'volume' })
const keys = (bucket: string) => [...server.buckets.get(bucket)!.objects.keys()].sort()
const content = (bucket: string, key: string) => server.live(bucket, key)?.data.toString()
/** Loses the answer to the first request that matches. */
const lose = (match: (r: Logged) => boolean) => { let done = false; server.lose = r => !done && match(r) && (done = true) }
const old = { timeCreated: '2020-01-01T00:00:00.000Z' }

describe('answers that get lost', () => {
  it('do not turn a rename into a failure', async () => {
    server.put('b', 'x', 'content'); server.put('b', 'd/1', '1'); server.put('b', 'd/2', '2')
    lose(r => r.path.includes('/moveTo/'))
    expect(await session.features.move!.run(file('/b/x'), file('/b/y'))).toMatchObject({ path: '/b/y', attributes: { size: 7 } })
    lose(r => r.path.includes('/moveTo/'))
    await session.features.move!.run(folder('/b/d'), folder('/b/e'))
    expect(keys('b')).toEqual(['e/1', 'e/2', 'y'])
  })
  it('do not hide that a rename was refused', async () => {
    server.put('b', 'x', 'content'); server.put('b', 'y', 'content')
    lose(r => r.path.includes('/moveTo/'))
    await expect(session.features.move!.run(file('/b/x'), file('/b/y'))).rejects.toMatchObject({ code: 'conflict' })
    expect(keys('b')).toEqual(['x', 'y'])
  })
  it('do not turn copies and moves between buckets into conflicts', async () => {
    server.put('b', 'x', 'content')
    lose(r => r.path.includes('/rewriteTo/'))
    await session.features.copy!.run(file('/b/x'), file('/c/x'))
    expect(content('c', 'x')).toBe('content')
    lose(r => r.method === 'DELETE')
    await session.features.move!.run(file('/b/x'), file('/c/y'))
    expect([keys('b'), keys('c')]).toEqual([[], ['x', 'y']])
  })
  it('do not hide that the target of a copy existed before', async () => {
    server.put('b', 'x', 'content')
    Object.assign(server.put('c', 'x', 'content').meta, old)
    lose(r => r.path.includes('/rewriteTo/'))
    await expect(session.features.copy!.run(file('/b/x'), file('/c/x'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('do not turn new folders and buckets into conflicts', async () => {
    lose(r => r.path.startsWith('/upload/'))
    expect(await session.features.mkdir!(folder('/b/new'))).toMatchObject({ path: '/b/new', type: 'directory' })
    lose(r => r.method === 'POST' && r.path === '/storage/v1/b')
    expect(await session.features.mkdir!(volume('fresh'))).toMatchObject({ path: '/fresh', type: 'volume' })
  })
  it('do not hide that a folder or bucket existed before', async () => {
    Object.assign(server.put('b', 'old/', '', { contentType: 'application/x-directory' }).meta, old)
    lose(r => r.path.startsWith('/upload/'))
    await expect(session.features.mkdir!(folder('/b/old'))).rejects.toMatchObject({ code: 'conflict' })
    Object.assign(server.addBucket('taken').meta, old)
    lose(r => r.method === 'POST' && r.path === '/storage/v1/b')
    await expect(session.features.mkdir!(volume('taken'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('do not turn deletions into missing files', async () => {
    for (const n of ['1', '2', '3']) server.put('b', n, n)
    const deleted: string[] = [], onDeleted = (i: PathRef) => deleted.push(i.path)
    lose(r => r.method === 'DELETE')
    await session.features.delete!.run([file('/b/1')], { onDeleted })
    lose(r => r.path.startsWith('/batch/'))
    await session.features.delete!.run([file('/b/2'), file('/b/3')], { onDeleted })
    lose(r => r.method === 'DELETE')
    await session.features.delete!.run([volume('b')], { onDeleted })
    expect(deleted.sort()).toEqual(['/b', '/b/1', '/b/2', '/b/3'])
  })
  it('do not turn changes of properties into conflicts', async () => {
    server.put('b', 'x', 'x', { metadata: { a: '1' } })
    lose(r => r.method === 'PATCH')
    await session.features.metadata!.set(file('/b/x'), { b: '2' })
    expect(server.live('b', 'x')!.meta.metadata).toEqual({ b: '2' })
    lose(r => r.path.includes('/rewriteTo/'))
    await session.features.storageClass!.set(file('/b/x'), 'NEARLINE')
    expect(server.live('b', 'x')!.meta).toMatchObject({ storageClass: 'NEARLINE', metadata: { b: '2' } })
    lose(r => r.method === 'PATCH')
    await session.features.lifecycle!.set(volume('b'), { expirationDays: 3 })
    expect(server.buckets.get('b')!.meta.lifecycle.rule).toHaveLength(1)
  })
})

describe('content that changes meanwhile', () => {
  it('is not replaced with the previous one by a change of properties', async () => {
    // The previous content stays readable there, so that it could be copied.
    server.addBucket('versioned', { versioning: true })
    server.put('versioned', 'x', 'first')
    server.before = r => { if (r.path.includes('/rewriteTo/')) { server.before = undefined; server.put('versioned', 'x', 'second') } return undefined }
    await expect(session.features.storageClass!.set(file('/versioned/x'), 'NEARLINE')).rejects.toMatchObject({ code: 'conflict' })
    expect(content('versioned', 'x')).toBe('second')
  })
  it('does not get the metadata of the previous one', async () => {
    server.put('b', 'x', 'first')
    server.before = r => { if (r.method === 'PATCH') { server.before = undefined; server.put('b', 'x', 'second') } return undefined }
    await expect(session.features.metadata!.set(file('/b/x'), { of: 'first' })).rejects.toMatchObject({ code: 'conflict' })
    expect(server.live('b', 'x')!.meta.metadata).toBeUndefined()
  })
  it('is not continued behind its end', async () => {
    server.put('b', 'x', '12345')
    expect((await readAll(await session.features.read(file('/b/x'), { offset: 5 }))).length).toBe(0)
    await expect(session.features.read(file('/b/x'), { offset: 6 })).rejects.toMatchObject({ code: 'invalid-argument' })
  })
})

describe('folders', () => {
  it('are not replaced by something inside of them', async () => {
    server.put('b', 'a/a/x', 'one'); server.put('b', 'a/a/a/x', 'two')
    for (const feature of [session.features.move!, session.features.copy!]) await expect(feature.run(folder('/b/a/a'), folder('/b/a'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    expect([content('b', 'a/a/x'), content('b', 'a/a/a/x')]).toEqual(['one', 'two'])
  })
})

describe('names that paths cannot express', () => {
  const list = async (path: string) => { const out: string[][] = []; for await (const items of session.features.list(folder(path))) out.push(...items.map(i => [i.path, i.type])); return out }
  const text = async (path: string) => (await readAll(await session.features.read(file(path)))).toString()
  it('are shown with a symbol for empty segments', async () => {
    for (const n of ['x//y', 'x//', 'x/z', '/top', '∅', 'a∅']) server.put('b', n, n.endsWith('/') ? '' : n)
    server.put('b', 'd/', 'content of a folder')
    expect((await list('/b')).sort()).toEqual([['/b/a∅', 'file'], ['/b/d', 'directory'], ['/b/x', 'directory'], ['/b/∅', 'directory'], ['/b/∅∅', 'file']].sort())
    expect((await list('/b/x')).sort()).toEqual([['/b/x/z', 'file'], ['/b/x/∅', 'directory']])
    expect(await list('/b/x/∅')).toEqual([['/b/x/∅/y', 'file']])
    expect(await list('/b/d')).toEqual([['/b/d/∅', 'file']])
    expect(await Promise.all(['/b/x/∅/y', '/b/∅/top', '/b/∅∅', '/b/d/∅'].map(text))).toEqual(['x//y', '/top', '∅', 'content of a folder'])
    expect(await session.features.stat(file('/b/d/∅'))).toMatchObject({ type: 'file', path: '/b/d/∅', attributes: { size: 19 } })
    expect(await session.features.stat(folder('/b/x/∅'))).toMatchObject({ type: 'directory', path: '/b/x/∅' })
    const found: string[] = []
    for await (const items of session.features.search!({ path: '/b', type: 'volume' }, 'y')) found.push(...items.map(i => i.path))
    expect(found).toEqual(['/b/x/∅/y'])
    expect((await session.features.urls!(await session.features.stat(file('/b/x/∅/y'))))[0]!.url).toBe(`${server.origin}/b/x//y`)
  })
  it('can be changed without touching their neighbours', async () => {
    for (const n of ['x//y', 'x/y', 'y']) server.put('b', n, n)
    await session.features.move!.run(file('/b/x/∅/y'), file('/b/x/w'))
    expect(keys('b')).toEqual(['x/w', 'x/y', 'y'])
    await session.features.write!(file('/b/x/∅/new'), bufferStream('new'), {})
    expect(keys('b')).toEqual(['x//new', 'x/w', 'x/y', 'y'])
    await session.features.delete!.run([folder('/b/x/∅')])
    expect(keys('b')).toEqual(['x/w', 'x/y', 'y'])
  })
})

describe('files assembled from parts', () => {
  const send = async (path: string, data: Buffer) => {
    const mp = session.features.multipart!, upload = await mp.create(file(path), { size: data.length })
    const parts: UploadedPart[] = []
    for (let offset = 0; offset < data.length; offset += 5 * MIB) { const piece = data.subarray(offset, offset + 5 * MIB); parts.push(await mp.uploadPart(upload, parts.length + 1, bufferStream(piece), { offset, size: piece.length })) }
    return { mp, upload, parts }
  }
  it('are compared with what was sent', async () => {
    const { mp, upload, parts } = await send('/b/x', randomBytes(5 * MIB + 3))
    server.corrupt = true
    await expect(mp.complete(upload, parts)).rejects.toMatchObject({ code: 'checksum-mismatch' })
    server.corrupt = false
  })
  it('are not confused with a file of the same size from somebody else', async () => {
    const { mp, upload, parts } = await send('/b/x', randomBytes(5 * MIB + 3))
    const other = await send('/b/x', randomBytes(5 * MIB + 3))
    await mp.abort(upload)
    await mp.complete(other.upload, other.parts)
    await expect(mp.complete(upload, parts)).rejects.toMatchObject({ code: 'not-found' })
  })
  it('are never readable for others than wanted', async () => {
    const mp = session.features.multipart!, upload = await mp.create(file('/b/x'), { acl: { entries: [{ kind: 'email', identifier: 'a@example.com', role: 'READ' }] } })
    const part = await mp.uploadPart(upload, 1, bufferStream('x'), { offset: 0, size: 1 })
    let before: unknown
    server.before = r => { if (r.method === 'PATCH') before = structuredClone(server.live('b', 'x')!.acl); return undefined }
    await mp.complete(upload, [part])
    // The default would let the whole project read it.
    expect(before).toEqual([expect.objectContaining({ role: 'OWNER' })])
    expect(server.live('b', 'x')!.acl).toEqual([{ entity: 'user-a@example.com', role: 'READER' }])
  })
})
