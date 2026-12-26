import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RemoteItem } from '../../../src/core/contracts/index.ts'
import { listAll } from '../../support/conformance.ts'
import { BlackPearl } from './blackpearl.ts'
import type { Bucket } from './blackpearl.ts'
import { connect, file, folder, get, put, TLS, volume } from './setup.ts'

let server: BlackPearl
let bucket: Bucket
beforeEach(async () => { server = await new BlackPearl().start(); bucket = server.bucket('my_bucket') })
afterEach(() => server.stop())
const names = (items: RemoteItem[]) => items.map(i => i.name)
async function all(pages: AsyncIterable<RemoteItem[]>): Promise<RemoteItem[]> { const out: RemoteItem[] = []; for await (const p of pages) out.push(...p); return out }

describe('login', () => {
  it('asks again after wrong keys and never suggests keys of other services', async () => {
    const { user } = server
    const { context } = await connect(server, { credentials: { username: user.accessKey, password: 'wrong' }, answers: [{ username: user.accessKey, password: user.secretKey }] })
    expect(context.prompts).toHaveLength(1)
    expect(context.prompts[0]).toMatchObject({ reason: 'The signature does not match', fields: { username: { label: 'S3 Access ID', value: user.accessKey }, password: { label: 'S3 Secret Key' } } })
    await expect(connect(server, { credentials: { username: 'nobody', password: 'x' } })).rejects.toMatchObject({ code: 'login-canceled' })
    expect(context.saved).toHaveLength(1)
  })
  it('works over TLS and for users who may not read data policies', async () => {
    const secure = new BlackPearl()
    secure.administrator = false
    secure.bucket('b')
    await secure.start(TLS)
    try {
      const { session } = await connect(secure, { tls: true })
      expect(session.features.location).toBeUndefined()
      expect(session.features.versioning!.config).toBeUndefined()
      await put(session, '/b/a', 'one')
      await put(session, '/b/a', 'two')
      expect((await get(session, '/b/a')).toString()).toBe('two')
    } finally { await secure.stop() }
  })
  it('offers no feature that DS3 lacks', async () => {
    const { session } = await connect(server, { options: { 's3.default.acl': 'public-read', 's3.default.storageclass': 'GLACIER', 's3.default.encryption': 'AES256' } })
    expect(Object.keys(session.features).sort()).toEqual(['bulk', 'checksum', 'delete', 'home', 'list', 'location', 'mkdir', 'read', 'restore', 'stat', 'urls', 'versioning', 'write'])
    await put(session, '/my_bucket/a', 'x')
    const urls = await session.features.urls!(await session.features.stat(file('/my_bucket/a b')).catch(() => session.features.stat(file('/my_bucket/a'))))
    expect(urls.map(u => [u.kind, u.url])).toEqual([['provider', 'spectra://127.0.0.1/my_bucket/a'], ['authenticated', `http://127.0.0.1:${server.port}/my_bucket/a`]])
  })
})

describe('buckets', () => {
  it('are created with a data policy that is shown with its storage domains', async () => {
    const dual = server.policy('dual copy', { domains: ['Tape First', 'Nearline Disk'] })
    const { session } = await connect(server)
    expect(session.features.location!.options()).toEqual([{ id: server.policies[0]!.id, label: 'default (Tape First)' }, { id: dual.id, label: 'dual copy (Tape First, Nearline Disk)' }])
    await session.features.mkdir!(volume('/second'), { region: dual.id })
    expect(server.buckets.get('second')!.policy).toBe(dual)
    expect(await session.features.location!.get(volume('/second'))).toBe(dual.id)
    await expect(session.features.mkdir!(volume('/third'))).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('data policy') })
    await expect(session.features.mkdir!(volume('/second'), { region: dual.id })).rejects.toMatchObject({ code: 'conflict' })
    expect((await listAll(session, folder('/'))).map(i => [i.path, i.type])).toEqual([['/my_bucket', 'volume'], ['/second', 'volume']])
  })
  it('are deleted with their contents', async () => {
    server.put(bucket, 'a/b', 'x')
    const { session } = await connect(server)
    await session.features.delete!.run([volume('/my_bucket')])
    expect(server.buckets.size).toBe(0)
    await expect(session.features.stat(volume('/my_bucket'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(put(session, '/my_bucket/a', 'x')).rejects.toMatchObject({ code: 'not-found' })
  })
})

describe('listing', () => {
  it('continues over pages with and without versions', async () => {
    server.pageSize = 2
    bucket.policy.versioning = 'KEEP_MULTIPLE_VERSIONS'
    for (const n of ['a', 'b/1', 'b/2', 'c', 'd', 'ä', '中/x']) { server.put(bucket, n, 'old'); server.put(bucket, n, 'new!') }
    const { session } = await connect(server)
    expect(names(await listAll(session, volume('/my_bucket'))).sort()).toEqual(['a', 'b', 'c', 'd', 'ä', '中'].sort())
    const versions = await all(session.features.list(volume('/my_bucket'), { versions: true }))
    expect(versions.filter(i => i.name === 'a').map(i => [i.attributes.size, i.attributes.previousVersion, !!i.versionId])).toEqual([[4, undefined, true], [3, true, true]])
    expect(versions.filter(i => i.type === 'file')).toHaveLength(8)
    await expect(listAll(session, folder('/my_bucket/nothing'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(listAll(session, volume('/unknown'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('shows where data is and brings it back from tape', async () => {
    server.put(bucket, 'cached', 'x')
    server.put(bucket, 'tape', 'x', { tape: 'TEST01L8' })
    server.put(bucket, 'shelf', 'x', { tape: 'TEST02L8' })
    server.ejected.add('TEST02L8')
    const { session } = await connect(server)
    const items = await listAll(session, volume('/my_bucket'))
    expect(items.map(i => [i.name, i.attributes.storageClass, i.attributes.custom])).toEqual([
      ['cached', 'Cache', { 'spectra.cached': 'true' }], ['shelf', 'Tape', { 'spectra.cached': 'false', 'spectra.tapes': 'TEST02L8 (EJECTED)' }],
      ['tape', 'Tape', { 'spectra.cached': 'false', 'spectra.tapes': 'TEST01L8 (NORMAL)' }],
    ])
    const restore = session.features.restore!
    expect(items.map(i => restore.supported(i))).toEqual([false, true, true])
    await restore.restore(file('/my_bucket/tape'), 1)
    expect((await session.features.stat(file('/my_bucket/tape'))).attributes.storageClass).toBe('Cache')
    await expect(restore.restore(file('/my_bucket/shelf'), 1)).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('TEST02L8') })
  })
  it('works without physical placement', async () => {
    server.put(bucket, 'a/1', 'x')
    server.before = call => call.query.operation === 'get_physical_placement' ? { status: 403, body: '<Error><Code>FORBIDDEN</Code><Message>no</Message></Error>' } : undefined
    const { session } = await connect(server)
    expect(names(await listAll(session, folder('/my_bucket/a')))).toEqual(['1'])
    expect(names(await listAll(session, folder('/my_bucket/a')))).toEqual(['1'])
    expect(server.requests(r => r.query.operation === 'get_physical_placement')).toHaveLength(1)
  })
})

describe('deletion', () => {
  it('removes folders with one request, addressed without wild cards', async () => {
    server.bucket('my-bucket').objects.set('raw/x', [])
    for (const n of ['raw/1', 'raw/deep/2', 'raw/', 'raw2/3', 'raws']) server.put(bucket, n, 'x')
    const { session } = await connect(server)
    server.log.length = 0
    await session.features.delete!.run([folder('/my_bucket/raw')])
    expect([...bucket.objects.keys()]).toEqual(['raw2/3', 'raws'])
    expect(server.requests(r => r.method === 'DELETE').map(r => [r.path, r.query])).toEqual([['/_rest_/folder/raw', { bucket_id: bucket.id, recursive: '' }]])
    await expect(session.features.delete!.run([folder('/my_bucket/raw')])).rejects.toMatchObject({ code: 'not-found' })
  })
  it('removes many files at once and reports those that failed', async () => {
    const files = Array.from({ length: 1001 }, (_, i) => `f & ${i}`)
    for (const n of files) server.put(bucket, n, 'x')
    const { session } = await connect(server)
    const deleted: string[] = []
    await session.features.delete!.run(files.map(n => file(`/my_bucket/${n}`)), { onDeleted: i => deleted.push(i.path) })
    expect(deleted).toHaveLength(1001)
    expect(bucket.objects.size).toBe(0)
    expect(server.requests(r => r.method === 'POST')).toHaveLength(2)
    server.put(bucket, 'a', 'x')
    await expect(session.features.delete!.run([file('/my_bucket/gone'), file('/my_bucket/a')], { onDeleted: i => deleted.push(i.path) })).rejects.toMatchObject({ code: 'not-found', path: '/my_bucket/gone' })
    expect(deleted.at(-1)).toBe('/my_bucket/a')
  })
  it('does not mix up names that differ in their line breaks', async () => {
    for (const n of ['a\nb', 'a\rb']) server.put(bucket, n, 'x')
    const { session } = await connect(server)
    await session.features.delete!.run([file('/my_bucket/a\rb')])
    expect([...bucket.objects.keys()]).toEqual(['a\nb'])
  })
})

describe('versions', () => {
  beforeEach(() => { bucket.policy.versioning = 'KEEP_MULTIPLE_VERSIONS' })
  it('are listed, read, reverted and deleted one by one', async () => {
    const { session } = await connect(server)
    const { versions, revert } = session.features.versioning!
    const refs = []
    for (const text of ['one', 'two', 'three']) refs.push((await put(session, '/my_bucket/dir/a_b', text)).ref)
    await put(session, '/my_bucket/dir/a_bc', 'other')
    expect(new Set(refs.map(r => r.versionId)).size).toBe(3)
    expect((await versions(file('/my_bucket/dir/a_b'))).map(v => v.versionId).sort()).toEqual([refs[0]!.versionId, refs[1]!.versionId].sort())
    expect((await get(session, '/my_bucket/dir/a_b', {}, refs[0]!.versionId)).toString()).toBe('one')
    expect((await get(session, '/my_bucket/dir/a_b', { offset: 1 }, refs[0]!.versionId)).toString()).toBe('ne')
    await revert!(refs[1]!)
    expect((await get(session, '/my_bucket/dir/a_b')).toString()).toBe('two')
    expect((await get(session, '/my_bucket/dir/a_bc')).toString()).toBe('other')
    await session.features.delete!.run([refs[0]!])
    expect((await versions(file('/my_bucket/dir/a_b'))).map(v => v.versionId)).toEqual([refs[2]!.versionId])
  })
  it('bring back a deleted file', async () => {
    const { session } = await connect(server)
    await put(session, '/my_bucket/a', 'one')
    await session.features.delete!.run([await session.features.stat(file('/my_bucket/a'))])
    await expect(session.features.stat(file('/my_bucket/a'))).rejects.toMatchObject({ code: 'not-found' })
    const [hidden] = await all(session.features.list(volume('/my_bucket'), { versions: true }))
    expect(hidden).toMatchObject({ name: 'a', attributes: { previousVersion: true } })
    await session.features.versioning!.revert!(hidden!)
    expect((await get(session, '/my_bucket/a')).toString()).toBe('one')
  })
  it('are switched in the data policy, after a question when other buckets share it', async () => {
    const { session, context } = await connect(server)
    const config = session.features.versioning!.config!
    expect(await config.get(volume('/my_bucket'))).toEqual({ enabled: true })
    await config.set(volume('/my_bucket'), { enabled: false })
    // Not NONE: that policy makes it necessary to delete a file before it can be replaced.
    expect(bucket.policy.versioning).toBe('KEEP_LATEST')
    expect(context.confirms).toEqual([])
    server.before = call => call.query.versioning === 'KEEP_LATEST' ? { status: 409, body: '<Error><Code>CONFLICT</Code><Message>LTFS file names</Message></Error>' } : undefined
    bucket.policy.versioning = 'KEEP_MULTIPLE_VERSIONS'
    await config.set(volume('/my_bucket'), { enabled: false })
    expect(bucket.policy.versioning).toBe('NONE')
    server.before = undefined
    server.bucket('other')
    await config.set(volume('/my_bucket'), { enabled: true })
    expect(context.confirms).toEqual(['Versioning is a setting of the data policy “default”, which is also used by: other. Change it for all of these buckets?'])
    expect(await config.get(volume('/other'))).toEqual({ enabled: true })
    const declined = await connect(server, { confirm: false })
    await expect(declined.session.features.versioning!.config!.set(volume('/other'), { enabled: false })).rejects.toMatchObject({ code: 'canceled' })
    expect(bucket.policy.versioning).toBe('KEEP_MULTIPLE_VERSIONS')
  })
})
