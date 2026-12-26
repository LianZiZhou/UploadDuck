import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Host, PathRef, RemoteItem, Session, UploadedPart } from '../../../src/core/contracts/index.ts'
import { joinPath } from '../../../src/core/util/paths.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/b2/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { ALL_CAPABILITIES, B2Server, MASTER } from './server.ts'
import type { MockBucket } from './server.ts'

const [descriptor] = protocol.descriptors
const MB5 = 5_000_000
const sha1 = (data: Buffer | string) => createHash('sha1').update(data).digest('hex')
const volume = (path: string): PathRef => ({ path, type: 'volume' })
const names = (items: RemoteItem[]) => items.map(i => i.name)

let server: B2Server
beforeAll(async () => { server = await new B2Server().start() })
afterAll(() => server.stop())

async function open(options: TestContextOptions = {}, host: Partial<Host> = {}) {
  const context = createTestContext({ credentials: { username: MASTER.id, password: MASTER.key }, ...options })
  const session = protocol.createSession(testHost(descriptor!, { port: server.port, ...host }), descriptor!, context)
  await session.connect()
  return { session, context, f: session.features }
}
async function collect(items: AsyncIterable<RemoteItem[]>): Promise<RemoteItem[]> { const all = []; for await (const chunk of items) all.push(...chunk); return all }
const text = async (s: Session, ref: PathRef) => (await readAll(await s.features.read(ref))).toString()
/** Yields pieces of odd size, so that nothing depends on chunk borders. */
function pieces(data: Buffer, size = 65_521): Readable {
  return Readable.from((function* () { for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size) })(), { objectMode: false })
}

conformance('b2', {
  connect: async () => { server.bucket('conformance'); return (await open()).session },
  root: '/conformance',
})

describe('b2', () => {
  let bucket: MockBucket
  let base: string
  let serial = 0
  beforeEach(() => { bucket = server.bucket(`test-bucket-${++serial}`); base = '/' + bucket.name; server.calls.length = 0; server.faults.length = 0; server.peak = 0; server.latency = 0 })

  describe('login', () => {
    it('asks again after a wrong key and hides secrets from the transcript', async () => {
      const { session, context } = await open({ credentials: { username: MASTER.id, password: 'wrong' }, answers: [{ username: MASTER.id, password: MASTER.key }] })
      expect(context.prompts).toHaveLength(1)
      expect(context.saved).toMatchObject([{ username: MASTER.id }])
      await listAll(session, folder('/'))
      const log = context.lines.map(l => l.line).join('\n')
      expect(log).toContain('b2_list_buckets')
      expect(log).not.toMatch(/_acct|K001/)
      expect(log).not.toContain(Buffer.from(`${MASTER.id}:${MASTER.key}`).toString('base64'))
      await session.close()
      expect(session.connected).toBe(false)
    })
    it('renews expired tokens once for parallel requests', async () => {
      const { session } = await open()
      server.put(bucket, 'a.txt', 'a')
      await session.features.stat(volume(base))
      server.expireTokens()
      server.calls.length = 0
      const results = await Promise.all(Array.from({ length: 5 }, () => session.features.stat(file(`${base}/a.txt`))))
      expect(results.every(r => r.attributes.size === 1)).toBe(true)
      expect(server.count('b2_authorize_account')).toBeLessThan(3)
      server.expireTokens()
      expect(await text(session, file(`${base}/a.txt`))).toBe('a')
      await session.close()
    })
    it('reports a key that was revoked meanwhile', async () => {
      const credentials = server.key('revoked', { capabilities: ALL_CAPABILITIES })
      const { f } = await open({ credentials })
      server.keys.delete('revoked')
      server.expireTokens()
      await expect(f.stat(volume(base))).rejects.toMatchObject({ name: 'BackendError', code: 'login-failure' })
    })
    it('distinguishes missing capabilities from expired tokens', async () => {
      const { f } = await open({ credentials: server.key('nolist', { capabilities: ['listBuckets', 'readFiles'] }) })
      await expect(f.list(folder(base))[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'access-denied' })
      expect(server.count('b2_authorize_account')).toBe(1)
      expect(f.write).toBeUndefined()
      expect(f.delete).toBeUndefined()
      expect(f.multipart).toBeUndefined()
    })
    it('is read-only when the bookmark says so', async () => {
      const { f } = await open({}, { readOnly: true })
      expect([f.write, f.mkdir, f.delete, f.move, f.copy, f.multipart, f.lifecycle]).toEqual(Array(7).fill(undefined))
    })
    it('explains exceeded caps', async () => {
      server.fail('b2_authorize_account', { status: 403, code: 'transaction_cap_exceeded', message: 'Transaction cap exceeded.' })
      await expect(open()).rejects.toMatchObject({ code: 'quota-exceeded', message: 'Transaction cap exceeded.' })
    })
  })

  describe('restricted keys', () => {
    it('works in a single bucket', async () => {
      server.put(bucket, 'x.txt', 'x')
      const { session, f } = await open({ credentials: server.key('single', { capabilities: ['listBuckets', 'listFiles', 'readFiles', 'writeFiles'], buckets: [bucket.id] }) })
      expect(await f.home()).toEqual({ path: base, type: 'volume' })
      expect(names(await listAll(session, folder('/')))).toEqual([bucket.name])
      expect(server.last('b2_list_buckets').body.bucketId).toBe(bucket.id)
      expect(names(await listAll(session, volume(base)))).toEqual(['x.txt'])
      await expect(listAll(session, volume('/conformance'))).rejects.toMatchObject({ code: 'access-denied' })
    })
    it('does without the listBuckets capability', async () => {
      const { session, f } = await open({ credentials: server.key('nobuckets', { capabilities: ['listFiles', 'readFiles', 'writeFiles'], buckets: [bucket.id] }) })
      expect(names(await listAll(session, folder('/')))).toEqual([bucket.name])
      await f.write!(file(`${base}/n.txt`), bufferStream('n'), { size: 1 })
      expect(await text(session, file(`${base}/n.txt`))).toBe('n')
      expect(server.count('b2_list_buckets')).toBe(0)
      expect(f.acl).toBeUndefined()
    })
    it('says so when neither buckets nor their names are available', async () => {
      const { session } = await open({ credentials: server.key('blind', { capabilities: ['listFiles'] }) })
      await expect(listAll(session, folder('/'))).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('listing buckets') })
    })
    it('leads to a file name prefix', async () => {
      for (const n of ['other.txt', 'pets/cats/tom.jpg', 'pets/cats/sub/x', 'pets/dogs/rex.jpg']) server.put(bucket, n, n)
      const { session, f } = await open({ credentials: server.key('prefix', { capabilities: ALL_CAPABILITIES, buckets: [bucket.id], prefix: 'pets/cats/' }) })
      expect(names(await listAll(session, volume(base)))).toEqual(['pets'])
      expect(names(await listAll(session, folder(`${base}/pets`)))).toEqual(['cats'])
      expect(names(await listAll(session, folder(`${base}/pets/cats`)))).toEqual(['sub', 'tom.jpg'])
      expect((await f.stat(folder(`${base}/pets`))).type).toBe('directory')
      expect(names(await collect(f.search!(volume(base), '*.jpg')))).toEqual(['tom.jpg'])
      await expect(listAll(session, folder(`${base}/pets/dogs`))).rejects.toMatchObject({ code: 'access-denied' })
      await expect(f.read(file(`${base}/other.txt`))).rejects.toMatchObject({ code: 'access-denied' })
    })
    it('shows matching files for a prefix that ends within a name', async () => {
      for (const n of ['logs/2023.txt', 'logs/2024-01.txt', 'logs/2024-02/a.txt']) server.put(bucket, n, n)
      const { session } = await open({ credentials: server.key('partial', { capabilities: ALL_CAPABILITIES, buckets: [bucket.id], prefix: 'logs/2024' }) })
      expect(names(await listAll(session, folder(`${base}/logs`)))).toEqual(['2024-01.txt', '2024-02'])
    })
    it('uses v4 for keys with several buckets', async () => {
      const second = server.bucket(`second-${bucket.name}`)
      const { session, f } = await open({ credentials: server.key('multi', { capabilities: ALL_CAPABILITIES, buckets: [bucket.id, second.id] }) })
      expect(await f.home()).toEqual({ path: '/', type: 'directory' })
      expect(names(await listAll(session, folder('/'))).sort()).toEqual([second.name, bucket.name].sort())
      expect(server.last('b2_list_buckets').version).toBe('v4')
    })
    it('never empties a bucket it cannot delete', async () => {
      server.put(bucket, 'pets/a', 'a')
      const { f } = await open({ credentials: server.key('prefixall', { capabilities: ALL_CAPABILITIES, prefix: 'pets/' }) })
      await expect(f.delete!.run([volume(base)])).rejects.toMatchObject({ code: 'access-denied' })
      expect(server.versions(bucket)).toHaveLength(1)
    })
  })

  describe('buckets', () => {
    it('creates private buckets, lists and deletes them', async () => {
      const { session, f } = await open()
      const name = `created-${serial}`
      const created = await f.mkdir!(folder('/' + name))
      expect(created).toMatchObject({ type: 'volume', name, region: 'us-west-001' })
      expect(server.buckets.find(b => b.name === name)!.type).toBe('allPrivate')
      expect(await listAll(session, created)).toEqual([])
      expect(names(await listAll(session, folder('/')))).toContain(name)
      await f.delete!.run([created])
      expect(names(await listAll(session, folder('/')))).not.toContain(name)
      await expect(f.stat(created)).rejects.toMatchObject({ code: 'not-found' })
    })
    it('maps refused names', async () => {
      const { f } = await open()
      await expect(f.mkdir!(folder(base))).rejects.toMatchObject({ code: 'conflict' })
      await expect(f.mkdir!(folder('/b2-reserved'))).rejects.toMatchObject({ code: 'invalid-filename' })
    })
    it('deletes a bucket together with history and unfinished uploads', async () => {
      const { f } = await open()
      server.put(bucket, 'a.txt', '1'); server.put(bucket, 'a.txt', '2')
      await f.delete!.run([file(`${base}/a.txt`)])
      await f.multipart!.create(file(`${base}/big`), {})
      expect(server.versions(bucket).map(v => v.action)).toEqual(['hide', 'upload', 'upload', 'start'])
      await f.delete!.run([volume(base)])
      expect(server.buckets).not.toContain(bucket)
    })
    it('recovers when a bucket was replaced by another one with the same name', async () => {
      const { session } = await open()
      await listAll(session, volume(base))
      server.buckets.splice(server.buckets.indexOf(bucket), 1)
      server.put(server.bucket(bucket.name), 'new.txt')
      await expect(listAll(session, volume(base))).rejects.toMatchObject({ code: 'not-found' })
      expect(names(await listAll(session, volume(base)))).toEqual(['new.txt'])
    })
    it('publishes a bucket through its ACL and leaves CORS rules alone', async () => {
      const { f } = await open()
      bucket.cors = [{ corsRuleName: 'mine' }]
      expect((await f.acl!.get(volume(base))).entries).toEqual([])
      const [everyone] = f.acl!.grantees(volume(base))
      await f.acl!.set(volume(base), { entries: [{ kind: everyone!.kind, identifier: everyone!.identifier!, role: 'READ' }] })
      expect(bucket.type).toBe('allPublic')
      expect((await f.acl!.get(file(`${base}/any.txt`))).entries).toMatchObject([{ displayName: 'Everyone', role: 'READ', editable: false }])
      await f.acl!.set(volume(base), { entries: [] })
      expect(bucket.type).toBe('allPrivate')
      await expect(f.acl!.set(file(`${base}/any.txt`), { entries: [] })).rejects.toMatchObject({ code: 'unsupported' })
      await f.lifecycle!.set(volume(base), { expirationDays: 1 })
      await f.encryption!.set(volume(base), { algorithm: 'AES256' })
      expect(bucket.cors).toEqual([{ corsRuleName: 'mine' }])
      expect(server.calls.filter(c => c.operation === 'b2_update_bucket').every(c => !('corsRules' in c.body))).toBe(true)
    })
    it('edits the lifecycle rule for all files only', async () => {
      const { f } = await open()
      const logs = { fileNamePrefix: 'logs/', daysFromHidingToDeleting: 3 }
      bucket.lifecycle = [logs, { fileNamePrefix: '', daysFromHidingToDeleting: 30 }, { fileNamePrefix: '', daysFromHidingToDeleting: 20, daysFromStartingToCancelingUnfinishedLargeFiles: 7 }]
      expect(await f.lifecycle!.get(volume(base))).toEqual({ expirationDays: 20 })
      await f.lifecycle!.set(volume(base), { expirationDays: 1, transitionDays: 10 })
      expect(bucket.lifecycle).toEqual([logs, { fileNamePrefix: '', daysFromHidingToDeleting: 1, daysFromUploadingToHiding: 10, daysFromStartingToCancelingUnfinishedLargeFiles: 7 }])
      expect(await f.lifecycle!.get(volume(base))).toMatchObject({ expirationDays: 1, transitionDays: 10 })
      bucket.lifecycle = [logs, { fileNamePrefix: '', daysFromHidingToDeleting: 30 }]
      await f.lifecycle!.set(volume(base), {})
      expect(bucket.lifecycle).toEqual([logs])
      await expect(f.lifecycle!.set(volume(base), { expirationDays: 0 })).rejects.toMatchObject({ code: 'invalid-argument' })
      expect(f.versioning!.config).toBeUndefined()
    })
    it('does not overwrite concurrent bucket changes', async () => {
      const { f } = await open()
      server.fail('b2_update_bucket', { status: 409, code: 'conflict', message: 'The ifRevisionIs test failed.' })
      await expect(f.lifecycle!.set(volume(base), { expirationDays: 5 })).rejects.toMatchObject({ code: 'conflict' })
      expect(server.last('b2_update_bucket').body.ifRevisionIs).toBe(bucket.revision)
    })
    it('reads encryption and region', async () => {
      const { f } = await open()
      server.put(bucket, 'plain', 'p', { encryption: { mode: null, algorithm: null } })
      expect(await f.encryption!.get(volume(base))).toEqual({ algorithm: 'AES256' })
      expect(await f.encryption!.get(file(`${base}/plain`))).toEqual({ algorithm: 'none' })
      await f.encryption!.set(file(`${base}/plain`), { algorithm: 'AES256' })
      expect(await f.encryption!.get(file(`${base}/plain`))).toEqual({ algorithm: 'AES256' })
      expect(server.last('b2_copy_file').body.destinationServerSideEncryption).toEqual({ mode: 'SSE-B2', algorithm: 'AES256' })
      expect(await f.location!.get(volume(base))).toBe('us-west-001')
      await expect(f.write!(file(`${base}/kms`), bufferStream(''), { size: 0, encryption: { algorithm: 'aws:kms' } })).rejects.toMatchObject({ code: 'unsupported' })
    })
  })

  describe('listing', () => {
    it('pages and hides placeholders', async () => {
      const { session } = await open({ options: { 'b2.listing.chunksize': '2' } })
      for (const n of ['.bzEmpty', 'a', 'b', 'c/1', 'c/2', 'd/.bzEmpty', 'e', 'f//odd', 'g/']) server.put(bucket, n)
      const items = await listAll(session, volume(base))
      expect(items.map(i => `${i.type} ${i.name}`)).toEqual(['file a', 'file b', 'directory c', 'directory d', 'file e', 'directory f', 'directory g'])
      expect(server.count('b2_list_file_names')).toBeGreaterThan(3)
      expect(await listAll(session, folder(`${base}/d`))).toEqual([])
      expect(await listAll(session, folder(`${base}/g`))).toEqual([])
      expect(await listAll(session, folder(`${base}/f`))).toEqual([])
    })
    it('marks versions, delete markers and unfinished uploads across pages', async () => {
      const { session, f } = await open({ options: { 'b2.listing.chunksize': '1' } })
      const [a1, , gone] = [server.put(bucket, 'a', '1'), server.put(bucket, 'a', '22'), server.put(bucket, 'gone', 'x')]
      await f.delete!.run([file(`${base}/gone`)])
      const upload = await f.multipart!.create(file(`${base}/a`), {})
      expect(names(await listAll(session, volume(base)))).toEqual(['a'])
      const all = await collect(f.list(volume(base), { versions: true }))
      expect(all.map(i => [i.name, i.versionId, i.attributes.size, i.attributes.previousVersion, i.attributes.deleteMarker, i.attributes.incompleteUpload])).toEqual([
        ['a', upload.id, 0, undefined, undefined, true],
        ['a', undefined, 2, undefined, undefined, undefined],
        ['a', a1.id, 1, true, undefined, undefined],
        ['gone', expect.any(String), 0, true, true, undefined],
        ['gone', gone!.id, 1, true, undefined, undefined],
      ])
      await f.delete!.run([all[0]!])
      expect(server.versions(bucket).some(v => v.action === 'start')).toBe(false)
    })
    it('reads dates, checksums and metadata', async () => {
      const { f } = await open()
      server.put(bucket, 'x', 'x', { info: { src_last_modified_millis: '1452802803026', 'b2-cache-control': 'no-store', color: 'blue' } })
      expect((await f.stat(file(`${base}/x`))).attributes).toMatchObject({
        modified: 1452802803026, checksum: { algorithm: 'sha1', hash: sha1('x') }, contentType: 'text/plain', metadata: { 'Cache-Control': 'no-store', color: 'blue' }, encryption: { algorithm: 'AES256' },
      })
      const y = server.put(bucket, 'y', 'y', { sha1: `unverified:${sha1('y')}`, info: { src_last_modified_millis: 'soon' } })
      expect((await f.stat(file(`${base}/y`))).attributes).toMatchObject({ modified: y.time, checksum: { hash: sha1('y') } })
      server.put(bucket, 'z', 'z', { sha1: 'none' })
      expect((await f.stat(file(`${base}/z`))).attributes.checksum).toBeUndefined()
    })
    it('searches the tree and finds folders', async () => {
      const { f } = await open()
      for (const n of ['photos/.bzEmpty', 'photos/cat.jpg', 'photos/cats/tom.jpg', 'photos/cats/sub/a.txt', 'work/catalog.txt']) server.put(bucket, n)
      expect((await collect(f.search!(volume(base), 'cat'))).map(i => i.path)).toEqual(['photos/cat.jpg', 'photos/cats', 'work/catalog.txt'].map(p => `${base}/${p}`))
      expect(names(await collect(f.search!(folder(`${base}/photos`), '*.jpg')))).toEqual(['cat.jpg', 'tom.jpg'])
      expect((await collect(f.search!(folder('/'), 'tom'))).map(i => i.path)).toContain(`${base}/photos/cats/tom.jpg`)
      expect(names(await collect(f.search!(folder('/'), bucket.name)))).toContain(bucket.name)
    })
  })

  describe('download', () => {
    it('handles ranges at and beyond the end', async () => {
      const { f } = await open()
      server.put(bucket, 'r', '0123456789')
      const range = async (offset: number, length?: number) => (await readAll(await f.read(file(`${base}/r`), { offset, ...(length !== undefined && { length }) }))).toString()
      expect(await range(0, 10)).toBe('0123456789')
      expect(await range(8, 100)).toBe('89')
      expect(await range(10)).toBe('')
      expect(await range(50, 5)).toBe('')
      expect(await range(3, 0)).toBe('')
      server.fail('b2_download_file_by_name', { status: 416, code: 'range_not_satisfiable' })
      expect(await range(10)).toBe('')
    })
    it('reads versions by id and names with dot segments', async () => {
      const { session } = await open()
      const old = server.put(bucket, 'v', 'old'); server.put(bucket, 'v', 'new')
      expect(await text(session, { ...file(`${base}/v`), versionId: old.id })).toBe('old')
      expect(await text(session, file(`${base}/v`))).toBe('new')
      server.put(bucket, 'a/../secret', 'dots'); server.put(bucket, 'secret', 'other')
      expect(await text(session, { path: `${base}/a/../secret`, type: 'file' })).toBe('dots')
    })
    it('reports broken connections and cancels', async () => {
      const { f } = await open()
      server.put(bucket, 'big', randomBytes(3_000_000))
      server.fail('download body', {})
      await expect(f.read(file(`${base}/big`)).then(readAll)).rejects.toMatchObject({ name: 'BackendError', code: 'connection-lost' })
      const abort = new AbortController()
      const stream = await f.read(file(`${base}/big`), { signal: abort.signal })
      const reading = readAll(stream)
      abort.abort()
      await expect(reading).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
    })
  })

  describe('upload', () => {
    it('sends metadata, date, encryption and a checksum up front', async () => {
      const { f } = await open()
      const result = await f.write!(file(`${base}/ümläut & +.txt`), bufferStream('hello'), {
        size: 5, modified: 1452802803026.4, metadata: { 'Cache-Control': 'max-age=60', Farbe: 'grün, 100%' }, encryption: { algorithm: 'AES256' }, checksum: { algorithm: 'sha1', hash: sha1('hello') },
      })
      const { headers } = server.last('b2_upload_file')
      expect(headers).toMatchObject({ 'x-bz-content-sha1': sha1('hello'), 'content-length': '5', 'content-type': 'b2/x-auto', 'x-bz-server-side-encryption': 'AES256' })
      expect(server.versions(bucket)[0]).toMatchObject({ name: 'ümläut & +.txt', type: 'text/plain', info: { src_last_modified_millis: '1452802803026', 'b2-cache-control': 'max-age=60', farbe: 'grün, 100%' } })
      expect(result).toMatchObject({ ref: { path: `${base}/ümläut & +.txt`, type: 'file' }, attributes: { size: 5, modified: 1452802803026, contentType: 'text/plain' } })
    })
    it('appends the checksum of longer streams', async () => {
      const { f } = await open()
      const data = randomBytes(4 * 1024 * 1024 + 12345)
      await f.write!(file(`${base}/long`), pieces(data), { size: data.length, contentType: 'x/y' })
      expect(server.last('b2_upload_file').headers).toMatchObject({ 'x-bz-content-sha1': 'hex_digits_at_end', 'content-length': String(data.length + 40) })
      expect(server.versions(bucket)[0]).toMatchObject({ sha1: sha1(data), type: 'x/y' })
    })
    it('detects wrong checksums and lengths', async () => {
      const { f } = await open()
      const wrong = { algorithm: 'sha1', hash: sha1('other') } as const
      await expect(f.write!(file(`${base}/w`), bufferStream('hello'), { size: 5, checksum: wrong })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      await expect(f.write!(file(`${base}/w`), bufferStream('hell'), { size: 5 })).rejects.toMatchObject({ code: 'interoperability' })
      const data = randomBytes(5 * 1024 * 1024)
      for (const size of [data.length + 1, data.length - 1]) await expect(f.write!(file(`${base}/w`), pieces(data), { size })).rejects.toMatchObject({ name: 'BackendError', code: 'interoperability' })
      expect(server.versions(bucket)).toEqual([])
    })
    it('reuses upload URLs, one for each parallel upload', async () => {
      const { f } = await open()
      const put = (n: number) => f.write!(file(`${base}/${n}`), bufferStream(randomBytes(200_000)), { size: 200_000 })
      for (let n = 0; n < 3; n++) await put(n)
      expect(server.count('b2_get_upload_url')).toBe(1)
      server.latency = 50
      await Promise.all(Array.from({ length: 6 }, (_, n) => put(n)))
      expect(server.peak).toBe(6)
      expect(server.count('b2_get_upload_url')).toBe(6)
      expect(server.versions(bucket)).toHaveLength(9)
    })
    it.each([
      ['503', { status: 503, code: 'service_unavailable' }],
      ['408', { status: 408, code: 'request_timeout' }],
      ['429', { status: 429, code: 'too_many_requests', headers: { 'retry-after': '0' } }],
      ['expired token', { status: 401, code: 'expired_auth_token' }],
      ['connection reset', { reset: 'before' as const }],
    ])('gets another URL after %s', async (_name, fault) => {
      const { f } = await open()
      server.fail('b2_upload_file', fault, 2)
      await f.write!(file(`${base}/again`), bufferStream('again'), { size: 5 })
      expect(server.text(bucket, 'again')).toBe('again')
      const urls = server.calls.filter(c => c.operation === 'b2_upload_file').map(c => c.body.url)
      expect(new Set(urls).size).toBe(3)
    })
    it('gives up after five URLs, and at once when repeating is pointless', async () => {
      const { f } = await open()
      server.fail('b2_upload_file', { status: 503, code: 'service_unavailable', headers: { 'retry-after': '0' } }, 99)
      await expect(f.write!(file(`${base}/x`), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'retriable', status: 503 })
      expect(server.count('b2_upload_file')).toBe(5)
      server.faults.length = 0; server.calls.length = 0
      server.fail('b2_upload_file', { status: 403, code: 'cap_exceeded', message: 'Storage cap exceeded' })
      await expect(f.write!(file(`${base}/x`), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'quota-exceeded' })
      expect(server.count('b2_upload_file')).toBe(1)
    })
    it('leaves repeating of streams to the caller, with a new URL next time', async () => {
      const { f } = await open()
      const data = randomBytes(8_000_000)
      server.fail('b2_upload_file', { status: 503, code: 'service_unavailable' })
      const source = pieces(data)
      await expect(f.write!(file(`${base}/s`), source, { size: data.length })).rejects.toMatchObject({ name: 'BackendError', code: expect.stringMatching(/^(retriable|connection-lost)$/) })
      expect(source.destroyed).toBe(true)
      await f.write!(file(`${base}/s`), pieces(data), { size: data.length })
      expect(server.count('b2_get_upload_url')).toBe(2)
      expect(server.versions(bucket)[0]!.sha1).toBe(sha1(data))
    })
    it('stops when canceled', async () => {
      const { f } = await open()
      const abort = new AbortController()
      const source = Readable.from((async function* () { for (;;) { yield randomBytes(65536); await delay(5) } })(), { objectMode: false })
      const writing = f.write!(file(`${base}/c`), source, { size: 1e9, signal: abort.signal })
      setTimeout(() => abort.abort(), 100)
      await expect(writing).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
      expect(source.destroyed).toBe(true)
      expect(server.versions(bucket)).toEqual([])
    })
    it('takes content of unknown length', async () => {
      const { f } = await open()
      await f.write!(file(`${base}/short`), bufferStream('short'), {})
      expect(server.text(bucket, 'short')).toBe('short')
      expect(server.count('b2_start_large_file')).toBe(0)
      await f.write!(file(`${base}/none`), bufferStream(''), {})
      const exact = randomBytes(10_000_000)
      await f.write!(file(`${base}/exact`), pieces(exact), {})
      expect(server.count('b2_start_large_file')).toBe(0)
      const data = randomBytes(23_000_000)
      const { attributes } = await f.write!(file(`${base}/unknown`), pieces(data), { modified: 1452802803026 })
      expect(attributes).toMatchObject({ size: data.length, modified: 1452802803026 })
      expect(server.count('b2_upload_part')).toBe(3)
      expect(sha1(server.versions(bucket, 'unknown')[0]!.data!)).toBe(sha1(data))
      await expect(f.write!(file(`${base}/bad`), pieces(data), { checksum: { algorithm: 'sha1', hash: sha1('other') } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      expect(server.versions(bucket, 'bad')).toEqual([])
    })
    it('refuses names that B2 cannot store', async () => {
      const { f } = await open()
      await expect(f.write!(file(`${base}/a\tb`), bufferStream(''), { size: 0 })).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(f.write!(file(`${base}/${'ü'.repeat(600)}`), bufferStream(''), { size: 0 })).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(f.write!(file(`${base}/m`), bufferStream(''), { size: 0, metadata: { 'no spaces': '1' } })).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(f.write!(file('/top.txt'), bufferStream(''), { size: 0 })).rejects.toMatchObject({ code: 'unsupported' })
    })
  })

  describe('large files', () => {
    it('plans parts within the documented limits', async () => {
      const { f } = await open()
      const mp = f.multipart!
      expect(mp).toMatchObject({ threshold: 200_000_000, minPartSize: MB5, maxParts: 10_000 })
      expect(mp.partMultiple).toBeUndefined()
      expect(f.checksumAlgorithm).toBe('sha1')
      for (const size of [MB5 + 1, 9_999_999, 150_000_000, 200_000_000, 1e12, 1e13]) {
        const part = mp.partSize(size)
        const count = Math.ceil(size / part)
        expect(part).toBeGreaterThanOrEqual(MB5)
        expect(part).toBeLessThanOrEqual(5e9)
        expect(count).toBeGreaterThanOrEqual(2)
        expect(count).toBeLessThanOrEqual(10_000)
      }
      expect(mp.partSize(1e9)).toBe(100_000_000)
    })
    it('uploads parts in parallel and resumes after an interruption', async () => {
      const { f } = await open()
      const data = randomBytes(MB5 * 2 + 4321)
      const target = file(`${base}/dir/large.bin`)
      const options = { size: data.length, modified: 1452802803026, checksum: { algorithm: 'sha1', hash: sha1(data) } } as const
      server.put(bucket, 'dir/large.bin.other'); await f.multipart!.create(file(`${base}/dir/large.bin.other`), {})
      const abandoned = await f.multipart!.create(target, options)
      const upload = await f.multipart!.create(target, options)
      const part = (n: number) => ({ offset: n * MB5, size: Math.min(MB5, data.length - n * MB5) })
      const send = (session: Session, n: number) => { const p = part(n); return session.features.multipart!.uploadPart(upload, n + 1, pieces(data.subarray(p.offset, p.offset + p.size)), p) }
      const { session: first } = await open()
      await Promise.all([send(first, 2), send(first, 0)])
      expect(server.count('b2_get_upload_part_url')).toBe(2)
      await first.close()

      const { session } = await open()
      const mp = session.features.multipart!
      const pending = await mp.pending!(target)
      expect(pending.map(p => p.id)).toEqual([upload.id, abandoned.id])
      const have = await mp.listParts!(pending[0]!)
      expect(have).toMatchObject([{ number: 1, size: MB5, checksum: { algorithm: 'sha1', hash: sha1(data.subarray(0, MB5)) } }, { number: 3, size: 4321 }])
      await expect(mp.complete(upload, have)).rejects.toMatchObject({ code: 'invalid-argument' })
      const result = await mp.complete(upload, [...have, await send(session, 1)])
      expect(result).toMatchObject({ ref: { path: target.path }, attributes: { size: data.length, modified: 1452802803026, checksum: { hash: sha1(data) } } })
      expect(sha1(await readAll(await session.features.read(target)))).toBe(sha1(data))
      await mp.abort(abandoned)
      expect(await mp.pending!(target)).toEqual([])
    })
    it('gets another URL for a part and verifies part checksums', async () => {
      const { f } = await open()
      const mp = f.multipart!
      const upload = await mp.create(file(`${base}/p`), {})
      const data = randomBytes(1000)
      server.fail('b2_upload_part', { status: 503, code: 'service_unavailable' })
      await expect(mp.uploadPart(upload, 1, bufferStream(data), { offset: 0, size: 1000 })).rejects.toMatchObject({ code: expect.stringMatching(/^(retriable|connection-lost)$/) })
      await mp.uploadPart(upload, 1, bufferStream(data), { offset: 0, size: 1000, checksum: { algorithm: 'sha1', hash: sha1(data) } })
      expect(server.count('b2_get_upload_part_url')).toBe(2)
      expect(server.last('b2_upload_part').headers['x-bz-content-sha1']).toBe(sha1(data))
      await expect(mp.uploadPart(upload, 2, bufferStream(data), { offset: 1000, size: 1000, checksum: { algorithm: 'sha1', hash: sha1('x') } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    })
    it('counts a finished file as success when the reply got lost', async () => {
      const { f } = await open({ options: { 'connection.retry': '1' } })
      const mp = f.multipart!
      const upload = await mp.create(file(`${base}/lost`), {})
      const parts: UploadedPart[] = []
      for (const [i, size] of [MB5, 10].entries()) parts.push(await mp.uploadPart(upload, i + 1, bufferStream(randomBytes(size)), { offset: 0, size }))
      server.fail('b2_finish_large_file', { reset: 'after' })
      expect((await mp.complete(upload, parts)).attributes.size).toBe(MB5 + 10)
      expect(server.count('b2_finish_large_file')).toBe(2)
      await expect(mp.abort(upload)).rejects.toMatchObject({ name: 'BackendError', code: 'invalid-argument' })
    })
    it('pages through parts', async () => {
      const { f } = await open()
      const upload = await f.multipart!.create(file(`${base}/many`), {})
      const { parts } = server.versions(bucket)[0]!
      for (let n = 1; n <= 2345; n++) parts.set(n, { sha1: sha1(String(n)), size: MB5, time: n })
      expect((await f.multipart!.listParts!(upload)).map(p => p.number)).toEqual(Array.from({ length: 2345 }, (_, i) => i + 1))
    })
  })

  describe('versions, copy and deletion', () => {
    it('hides files, deletes versions and reverts', async () => {
      const { session, f } = await open()
      const v1 = server.put(bucket, 'doc', 'one'); server.put(bucket, 'doc', 'two'); server.put(bucket, 'doc.bak', 'other')
      const doc = file(`${base}/doc`)
      await f.delete!.run([doc])
      await expect(f.stat(doc)).rejects.toMatchObject({ code: 'not-found' })
      await expect(f.read(doc)).rejects.toMatchObject({ code: 'not-found' })
      const versions = await f.versioning!.versions(doc)
      expect(versions.map(v => v.attributes.deleteMarker ?? v.attributes.size)).toEqual([true, 3, 3])
      expect(versions[2]!.versionId).toBe(v1.id)
      await f.versioning!.revert!(versions[2]!)
      expect(await text(session, doc)).toBe('one')
      expect(await f.versioning!.versions(doc)).toHaveLength(3)
      await expect(f.versioning!.revert!(versions[0]!)).rejects.toMatchObject({ code: 'unsupported' })
      await f.delete!.run((await f.versioning!.versions(doc)).filter(v => v.versionId !== v1.id))
      expect(server.versions(bucket, 'doc').map(v => v.data!.toString())).toEqual(['one', 'one'])
      expect(f.versioning!.deletable).toBe(true)
      expect(await f.stat({ ...doc, versionId: v1.id })).toMatchObject({ versionId: v1.id, attributes: { previousVersion: true } })
      await expect(f.stat({ ...doc, versionId: 'nope' })).rejects.toMatchObject({ code: 'not-found' })
    })
    it('survives a lost reply when hiding, and reports missing files', async () => {
      const { f } = await open({ options: { 'connection.retry': '1' } })
      server.put(bucket, 'h', 'h')
      server.fail('b2_hide_file', { reset: 'after' })
      await f.delete!.run([file(`${base}/h`)])
      expect(server.versions(bucket).map(v => v.action)).toEqual(['hide', 'upload'])
      await expect(f.delete!.run([file(`${base}/never`)])).rejects.toMatchObject({ code: 'not-found' })
    })
    it('deletes folders without leaving their placeholders behind', async () => {
      const { session, f } = await open()
      await f.mkdir!(folder(`${base}/d`))
      await expect(f.mkdir!(folder(`${base}/d`))).rejects.toMatchObject({ code: 'conflict' })
      await f.mkdir!(folder(`${base}/d/e`))
      server.put(bucket, 'd/e/x', 'x')
      const deleted: string[] = []
      await f.delete!.run([folder(`${base}/d`)], { onDeleted: i => deleted.push(i.path) })
      expect(deleted).toEqual([`${base}/d`])
      expect(server.versions(bucket).map(v => `${v.action} ${v.name}`)).toEqual(['hide d/e/x', 'upload d/e/x'])
      await expect(listAll(session, folder(`${base}/d`))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('copies with metadata, between buckets and with conflicts', async () => {
      const { session, f } = await open()
      const second = server.bucket(`copy-${bucket.name}`)
      server.put(bucket, 'a', 'a', { info: { color: 'blue' }, type: 'x/y' })
      const target = file(`/${second.name}/b`)
      expect(await f.copy!.run(file(`${base}/a`), target)).toMatchObject({ path: target.path, name: 'b', attributes: { size: 1, metadata: { color: 'blue' }, contentType: 'x/y' } })
      await expect(f.copy!.run(file(`${base}/a`), target)).rejects.toMatchObject({ code: 'conflict' })
      await f.copy!.run(file(`${base}/a`), target, { overwrite: true })
      expect(server.versions(second)).toHaveLength(2)
      expect(f.copy!.supported(volume(base), folder('/x'))).toBe(false)
      server.put(bucket, 'dir/.bzEmpty'); server.put(bucket, 'dir/s/1', '1'); server.put(bucket, 'dirty', '')
      await f.move!.run(folder(`${base}/dir`), folder(`/${second.name}/moved`))
      expect(second.files.map(v => v.name)).toEqual(['b', 'b', 'moved/.bzEmpty', 'moved/s/1'])
      expect(names(await listAll(session, volume(base)))).toEqual(['a', 'dirty'])
      await expect(f.move!.run(file(`${base}/a`), file(`${base}/a`), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
      expect(server.text(bucket, 'a')).toBe('a')
      await expect(f.copy!.run(folder(`${base}/none`), folder(`${base}/x`))).rejects.toMatchObject({ code: 'not-found' })
      await expect(f.copy!.run(folder(base + '/s'), folder(`${base}/s/t`))).rejects.toMatchObject({ code: 'invalid-argument' })
    })
    it('copies files above 5 GB in parts', async () => {
      const { f } = await open()
      const size = 12_345_678_901
      const { data: _, ...huge } = server.put(bucket, 'huge', '', { size, sha1: 'none', info: { src_last_modified_millis: '1452802803026', large_file_sha1: sha1('huge') } })
      server.versions(bucket)[0]!.data = undefined!
      const copy = await f.copy!.run(file(`${base}/huge`), file(`${base}/copy`))
      expect(copy.attributes).toMatchObject({ size, modified: 1452802803026, checksum: { hash: sha1('huge') } })
      expect(huge.size).toBe(size)
      const ranges = server.calls.filter(c => c.operation === 'b2_copy_part').sort((a, b) => a.body.partNumber - b.body.partNumber).map(c => c.body.range)
      expect(ranges).toHaveLength(124)
      expect([ranges[0], ranges[1], ranges.at(-1)]).toEqual(['bytes=0-99999999', 'bytes=100000000-199999999', 'bytes=12300000000-12345678900'])
      server.fail('b2_copy_part', { status: 400, code: 'bad_request', message: 'no' })
      await expect(f.copy!.run(file(`${base}/huge`), file(`${base}/failed`))).rejects.toMatchObject({ code: 'invalid-argument' })
      expect(server.versions(bucket, 'failed')).toEqual([])
    })
    it('replaces metadata by storing a copy', async () => {
      const { f } = await open()
      server.put(bucket, 'm', 'm', { info: { src_last_modified_millis: '1452802803026', old: '1' } })
      const m = file(`${base}/m`)
      expect(await f.metadata!.get(m)).toEqual({ old: '1', 'Content-Type': 'text/plain' })
      await f.metadata!.set(m, { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache', new: '2' })
      expect(await f.metadata!.get(m)).toEqual({ 'Content-Type': 'text/html', 'Cache-Control': 'no-cache', new: '2' })
      expect((await f.stat(m)).attributes.modified).toBe(1452802803026)
      expect(server.versions(bucket, 'm')).toHaveLength(2)
    })
    it('gives the server-side checksum', async () => {
      const { f } = await open()
      server.put(bucket, 'k', 'k')
      expect(await f.checksum!(file(`${base}/k`))).toEqual({ algorithm: 'sha1', hash: sha1('k') })
      expect(await f.checksum!(file(`${base}/k`), 'md5')).toBeUndefined()
    })
  })

  describe('links', () => {
    const fetchLink = async (url: string) => { const context = createTestContext(); const { HttpClient } = await import('../../../src/core/net/http.ts'); const http = new HttpClient({ context }); try { return await (await http.request({ url })).text() } finally { http.close() } }

    it('builds friendly, S3 and working authorized URLs', async () => {
      const { session, f } = await open()
      server.put(bucket, 'dir/a b+c.txt', 'shared')
      await listAll(session, folder('/'))
      const item = await f.stat(file(`${base}/dir/a b+c.txt`))
      const entries = await f.urls!(item)
      expect(entries.map(e => [e.kind, e.label])).toEqual([['provider', 'Friendly URL'], ['provider', 'S3 URL'], ['signed', 'Authorized URL (expires in 24 hours)'], ['signed', 'Authorized URL (expires in 7 days)']])
      expect(entries[0]!.url).toBe(`${server.downloadUrl}/file/${bucket.name}/dir/a%20b%2Bc.txt`)
      expect(entries[1]!.url).toBe(`https://${bucket.name}.s3.us-west-001.backblazeb2.com/dir/a%20b%2Bc.txt`)
      expect(await fetchLink(entries[3]!.url)).toBe('shared')
      await expect(fetchLink(entries[0]!.url)).rejects.toMatchObject({ status: 401 })
      expect(entries[3]!.expires! - Date.now()).toBeGreaterThan(6.9 * 86_400_000)
    })
    it('needs no token for public buckets', async () => {
      const { session, f } = await open()
      bucket.type = 'allPublic'
      server.put(bucket, 'p', 'public')
      await listAll(session, folder('/'))
      const entries = await f.urls!(await f.stat(file(`${base}/p`)))
      expect(entries.map(e => e.kind)).toEqual(['web', 'provider'])
      expect(await fetchLink(entries[0]!.url)).toBe('public')
      expect(server.count('b2_get_download_authorization')).toBe(0)
    })
    it('shares for seven days at most', async () => {
      const { f } = await open()
      server.put(bucket, 's', 'share')
      const s = file(`${base}/s`)
      const share = f.share!.download!
      expect([share.supported(s), share.supported(folder(`${base}/d`)), share.supported({ ...s, versionId: 'x' }), f.share!.password]).toEqual([true, false, false, false])
      const link = await share.create(s, { expires: Date.now() + 30 * 86_400_000 })
      expect(server.last('b2_get_download_authorization').body).toMatchObject({ fileNamePrefix: 's', validDurationInSeconds: 604_800 })
      expect(link.expires! - Date.now()).toBeLessThanOrEqual(604_800_000)
      expect(await fetchLink(link.url)).toBe('share')
      await share.create(s, { expires: Date.now() + 60_500 })
      expect(server.last('b2_get_download_authorization').body.validDurationInSeconds).toBe(60)
      await expect(share.create(s, { password: 'secret' })).rejects.toMatchObject({ code: 'unsupported' })
    })
  })

  it('waits as long as the server asks for', async () => {
    const { f } = await open({ options: { 'connection.retry': '1' } })
    server.fail('b2_list_buckets', { status: 503, code: 'service_unavailable', headers: { 'retry-after': '1' } })
    const started = Date.now()
    await f.stat(volume(joinPath('/', bucket.name)))
    expect(Date.now() - started).toBeGreaterThanOrEqual(990)
  })
})
