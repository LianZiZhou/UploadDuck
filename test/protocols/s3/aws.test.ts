import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PathRef, RemoteItem } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { xmlBody } from '../../../src/protocols/s3/objects.ts'
import type { S3Session } from '../../../src/protocols/s3/session.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { available, connect, createSession, KEYS, plain, s3, startPeer } from './peer.ts'
import type { Peer } from './peer.ts'

const volume = (path: string): PathRef => ({ path, type: 'volume' })
const MIB = 1024 * 1024

describe.skipIf(!available)('Amazon S3 against moto', () => {
  let peer: Peer
  let s: S3Session
  const put = (path: string, data: string | Buffer = 'x', o = {}, session = s) => session.features.write!(file(path), bufferStream(Buffer.from(data as string)), { size: Buffer.byteLength(data as string), ...o })
  const text = async (ref: PathRef, session = s) => (await readAll(await session.features.read(ref))).toString()
  const all = async (path: string, versions = false) => { const out: RemoteItem[] = []; for await (const page of s.features.list(folder(path), { versions })) out.push(...page); return out }

  beforeAll(async () => {
    peer = await startPeer()
    s = await connect(peer.port, { host: { region: 'eu-west-1' } })
    await s.features.mkdir!(volume('/work'))
  })
  afterAll(async () => { await s?.close(); await peer?.stop() })

  describe('login', () => {
    it('asks again after a wrong secret key and saves the right one', async () => {
      const { session, context } = createSession(peer.port, { credentials: { username: KEYS.username!, password: 'wrong' }, answers: [KEYS] })
      await session.connect()
      expect(context.prompts).toHaveLength(1)
      expect(context.prompts[0]!.reason).toMatch(/signature/)
      expect(context.saved).toEqual([KEYS])
      await session.close()
    })
    it('reports an unknown access key as login failure', async () => {
      const { session, context } = createSession(peer.port, { credentials: { username: 'AKIAUNKNOWN', password: 'x' } })
      await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(context.prompts[0]!.reason).toMatch(/Access Key Id/)
    })
    it('corrects a wrong local clock', async () => {
      await peer.set({ skew: 7200 })
      const session = await connect(peer.port)
      expect((await listAll(session, folder('/'))).map(i => i.name)).toContain('work')
      expect(Math.abs(session.now().getTime() - Date.now() - 7_200_000)).toBeLessThan(5000)
      await session.close()
      await peer.set({ skew: 0 })
    })
    it('reads public buckets and public files without access key', async () => {
      await s.features.mkdir!(volume('/public-data'))
      await put('/public-data/a/b.txt', 'hello', { acl: { entries: [], canned: 'public-read' } })
      const session = await connect(peer.port, { credentials: { anonymous: true }, host: { defaultPath: '/public-data' } })
      expect((await listAll(session, folder('/public-data'))).map(i => i.name)).toEqual(['a'])
      expect(await text(file('/public-data/a/b.txt'), session)).toBe('hello')
      await expect(listAll(session, folder('/'))).rejects.toMatchObject({ code: 'access-denied' })
      await expect(session.features.read(file('/work/none'))).rejects.toMatchObject({ code: 'access-denied' })
      expect((await session.features.urls!(await session.features.stat(file('/public-data/a/b.txt')))).some(u => u.kind === 'signed')).toBe(false)
      await session.close()
    })
  })

  describe('addressing', () => {
    it('creates buckets in a region and finds the region of others', async () => {
      await s.features.mkdir!(volume('/in-ohio'), { region: 'us-east-2' })
      await s.features.mkdir!(volume('/in-virginia'), { region: 'us-east-1' })
      const other = await connect(peer.port)
      await peer.log()
      await put('/in-ohio/a.txt', 'a', {}, other)
      const log = await peer.log()
      expect(log.at(-1)).toBe('PUT in-ohio.s3.dualstack.us-east-2.amazonaws.com /a.txt')
      expect(await other.features.location!.get(volume('/in-ohio'))).toBe('us-east-2')
      expect(await other.features.location!.get(volume('/in-virginia'))).toBe('us-east-1')
      expect((await other.features.stat(volume('/in-ohio'))).attributes.region).toBe('us-east-2')
      await other.close()
    })
    it('uses path style for bucket names with dots', async () => {
      await s.features.mkdir!(volume('/www.example.com'))
      await peer.log()
      await put('/www.example.com/index.html', 'hi')
      expect((await peer.log()).at(-1)).toBe('PUT s3.dualstack.eu-west-1.amazonaws.com /www.example.com/index.html')
      expect(await text(file('/www.example.com/index.html'))).toBe('hi')
    })
    it('connects to the bucket in the host name', async () => {
      await put('/work/host/a.txt', 'a')
      const session = await connect(peer.port, { host: { hostname: 'work.s3.amazonaws.com' } })
      expect(await session.features.home()).toEqual({ path: '/work', type: 'volume' })
      expect((await listAll(session, folder('/'))).map(i => i.path)).toEqual(['/work'])
      expect((await listAll(session, folder('/work/host'))).map(i => i.path)).toEqual(['/work/host/a.txt'])
      await session.close()
    })
    it('uses the acceleration endpoint for transfers when enabled', async () => {
      await s.features.mkdir!(volume('/fast-one'))
      const toggle = s.features.transferAcceleration!
      expect(await toggle.get(volume('/fast-one'))).toBe(false)
      await toggle.set(volume('/fast-one'), true)
      expect(await toggle.get(volume('/fast-one'))).toBe(true)
      const session = await connect(peer.port)
      await peer.log()
      await put('/fast-one/a.txt', 'a', {}, session)
      expect(await text(file('/fast-one/a.txt'), session)).toBe('a')
      expect((await peer.log()).filter(l => l.includes('accelerate.')).map(l => l.split(' ').slice(0, 2).join(' '))).toEqual(['PUT fast-one.s3-accelerate.dualstack.amazonaws.com', 'GET fast-one.s3-accelerate.dualstack.amazonaws.com'])
      await session.close()
    })
    it('works with virtual hosts of compatible stores and falls back to path style', async () => {
      const descriptor = { ...plain, defaultHostname: 's3.store.test', region: 'us-east-1' }
      const session = await connect(peer.port, { descriptor })
      await session.features.mkdir!(volume('/virtual'))
      await peer.log()
      await put('/virtual/a b+c.txt', 'a', {}, session)
      expect((await peer.log()).at(-1)).toMatch(/^PUT virtual\.s3\.store\.test:\d+ \/a%20b%2Bc\.txt$/)
      await session.close()
      const fallback = await connect(peer.port, { descriptor, unresolved: /^virtual\./ })
      expect((await listAll(fallback, folder('/virtual'))).map(i => i.name)).toEqual(['a b+c.txt'])
      expect((await peer.log()).at(-1)).toMatch(/^GET s3\.store\.test:\d+ \/virtual\?/)
      await fallback.close()
    })
  })

  describe('listing', () => {
    it('lists more objects than fit on one page, in both versions of the API', async () => {
      const names = Array.from({ length: 23 }, (_, i) => `f${String(i).padStart(2, '0')}`)
      for (const n of names) await put('/work/pages/' + n)
      await put('/work/pages/sub/x')
      for (const options of ['2', '1'].map(version => ({ 's3.listing.chunksize': '5', 's3.listing.version': version }))) {
        const session = await connect(peer.port, { options })
        expect((await listAll(session, folder('/work/pages'))).map(i => i.name).sort()).toEqual([...names, 'sub'].sort())
        await session.close()
      }
    })
    it('rejects missing folders and shows folders without placeholder', async () => {
      await put('/work/implicit/deep/x.txt')
      expect((await s.features.stat(folder('/work/implicit'))).type).toBe('directory')
      expect((await all('/work/implicit')).map(i => [i.name, i.type])).toEqual([['deep', 'directory']])
      await expect(all('/work/missing')).rejects.toMatchObject({ code: 'not-found' })
      await expect(all('/no-such-bucket-x')).rejects.toMatchObject({ code: 'not-found' })
      await expect(s.features.stat(folder('/work/missing'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(s.features.mkdir!(folder('/work/implicit'))).rejects.toMatchObject({ code: 'conflict' })
    })
    it('finds files and folders by name', async () => {
      await put('/work/find/Report one.txt'); await put('/work/find/a/report-two.pdf'); await put('/work/find/reports/z.bin')
      const found: string[] = []
      for await (const items of s.features.search!(folder('/work/find'), 'report')) found.push(...items.map(i => i.path))
      expect(found.sort()).toEqual(['/work/find/Report one.txt', '/work/find/a/report-two.pdf', '/work/find/reports'])
      const pdf: string[] = []
      for await (const items of s.features.search!(folder('/'), '*two.pdf')) pdf.push(...items.map(i => i.path))
      expect(pdf).toEqual(['/work/find/a/report-two.pdf'])
    })
  })

  describe('versions', () => {
    const bucket = '/versioned'
    beforeAll(async () => {
      await s.features.mkdir!(volume(bucket))
      await s.features.versioning!.config!.set(volume(bucket), { enabled: true })
    })
    it('reports the configuration', async () => {
      expect(await s.features.versioning!.config!.get(volume(bucket))).toEqual({ enabled: true, mfaDelete: false })
      expect(await s.features.versioning!.config!.get(volume('/work'))).toEqual({ enabled: false, mfaDelete: false })
    })
    it('lists, reads, reverts and deletes versions', async () => {
      const p = bucket + '/v.txt'
      for (const t of ['one', 'two', 'three']) await put(p, t, { metadata: { note: t } })
      const old = await s.features.versioning!.versions(file(p))
      expect(old).toHaveLength(2)
      expect(old.every(v => v.attributes.previousVersion && v.versionId)).toBe(true)
      expect(await Promise.all(old.map(v => text(v)))).toEqual(['two', 'one'])
      expect((await s.features.stat(old[1]!)).attributes.metadata).toMatchObject({ note: 'one' })
      await s.features.versioning!.revert!(old[1]!)
      expect(await text(file(p))).toBe('one')
      expect((await s.features.stat(file(p))).attributes.metadata).toMatchObject({ note: 'one' })
      expect(await s.features.versioning!.versions(file(p))).toHaveLength(3)
      await s.features.delete!.run([old[0]!])
      expect(await s.features.versioning!.versions(file(p))).toHaveLength(2)
      const listed = await all(bucket)
      expect(listed).toHaveLength(1)
      expect(listed[0]!.versionId).toBeUndefined()
    })
    it('shows deleted files and restores them', async () => {
      const p = bucket + '/gone/d.txt'
      await put(p, 'content')
      await s.features.delete!.run([file(p)])
      await expect(s.features.stat(file(p))).rejects.toMatchObject({ code: 'not-found' })
      await expect(all(bucket + '/gone')).rejects.toMatchObject({ code: 'not-found' })
      const items = await all(bucket + '/gone', true)
      expect(items.map(i => [i.attributes.deleteMarker ?? false, i.attributes.previousVersion]).sort()).toEqual([[false, true], [true, true]])
      const marker = items.find(i => i.attributes.deleteMarker)!
      expect((await s.features.stat(marker)).attributes.deleteMarker).toBe(true)
      await s.features.versioning!.revert!(marker)
      expect(await text(file(p))).toBe('content')
    })
    it('shows and deletes pending uploads', async () => {
      const p = bucket + '/pending/up.bin'
      await s.features.multipart!.create(file(p), {})
      const [item] = await all(bucket + '/pending', true)
      expect(item).toMatchObject({ path: p, attributes: { incompleteUpload: true } })
      await expect(s.features.read(item!)).rejects.toMatchObject({ code: 'unsupported' })
      await s.features.delete!.run([item!])
      expect(await s.features.multipart!.pending!(file(p))).toEqual([])
    })
  })

  describe('uploads', () => {
    const data = randomBytes(12 * MIB)
    it('streams large files with a trailing checksum', async () => {
      const result = await s.features.write!(file('/work/up/stream.bin'), Readable.from([data.subarray(0, 100), data.subarray(100, 3 * MIB)], { objectMode: false }), { size: 3 * MIB })
      expect(result.attributes.checksum?.algorithm).toBe('crc64nvme')
      const stored = await s.features.stat(file('/work/up/stream.bin'))
      expect(await s.features.checksum!(file('/work/up/stream.bin'), 'crc64nvme')).toEqual(result.attributes.checksum)
      expect(stored.attributes.metadata!['Content-Encoding']).toBeUndefined()
      expect((await readAll(await s.features.read(stored))).equals(data.subarray(0, 3 * MIB))).toBe(true)
    })
    it('sends chunk signatures where TLS is missing', async () => {
      const session = await connect(peer.port, { descriptor: { ...s3, secure: false, defaultPort: 80 }, host: { port: 80 } })
      await session.features.write!(file('/work/up/signed.bin'), bufferStream(data.subarray(0, 2 * MIB)), { size: 2 * MIB })
      expect((await readAll(await session.features.read(file('/work/up/signed.bin')))).equals(data.subarray(0, 2 * MIB))).toBe(true)
      await session.close()
    })
    it('detects sources of the wrong length and leaves nothing behind', async () => {
      for (const size of [10, 2 * MIB]) await expect(s.features.write!(file('/work/up/short.bin'), bufferStream(data.subarray(0, size - 1)), { size })).rejects.toMatchObject({ name: 'BackendError' })
      await expect(s.features.write!(file('/work/up/long.bin'), bufferStream(data.subarray(0, 2 * MIB + 1)), { size: 2 * MIB })).rejects.toMatchObject({ code: 'invalid-argument' })
      expect((await all('/work/up')).map(i => i.name)).not.toContain('short.bin')
    })
    it('has the server verify a checksum of the caller', async () => {
      const wrong = { algorithm: 'crc64nvme' as const, hash: '0011223344556677' }
      for (const size of [100, 2 * MIB]) {
        await expect(s.features.write!(file('/work/up/wrong.bin'), bufferStream(data.subarray(0, size)), { size, checksum: wrong })).rejects.toMatchObject({ code: 'checksum-mismatch' })
        await expect(s.features.write!(file('/work/up/wrong.bin'), bufferStream(data.subarray(0, size)), { size, checksum: { algorithm: 'sha256', hash: '00'.repeat(32) } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      }
    })
    it('splits streams of unknown or excessive size', async () => {
      const session = await connect(peer.port, { options: { 's3.upload.multipart.size': String(5 * MIB), 's3.upload.put.limit': String(8 * MIB) } })
      for (const size of [undefined, data.length]) {
        const { attributes } = await session.features.write!(file('/work/up/split.bin'), Readable.from([data], { objectMode: false }), { ...(size && { size }), metadata: { a: 'b' }, contentType: 'x/y' })
        expect(attributes.etag).toMatch(/-3$/)
        const item = await session.features.stat(file('/work/up/split.bin'))
        expect(item.attributes).toMatchObject({ size: data.length, contentType: 'x/y', metadata: { a: 'b' } })
        expect((await readAll(await session.features.read(item))).equals(data)).toBe(true)
      }
      await session.features.write!(file('/work/up/none.bin'), Readable.from([], { objectMode: false }), {})
      expect((await session.features.stat(file('/work/up/none.bin'))).attributes.size).toBe(0)
      await session.close()
    })
    it('resumes a multipart upload in another session', async () => {
      const mp = s.features.multipart!
      const p = file('/work/up/resume.bin')
      const upload = await mp.create(p, { metadata: { k: 'v' } })
      const first = await mp.uploadPart(upload, 1, bufferStream(data.subarray(0, 5 * MIB)), { offset: 0, size: 5 * MIB })
      const other = await connect(peer.port)
      const [found] = await other.features.multipart!.pending!(p)
      expect(found?.id).toBe(upload.id)
      const parts = await other.features.multipart!.listParts!(found!)
      expect(parts).toMatchObject([{ number: 1, size: 5 * MIB, etag: first.etag }])
      const last = await other.features.multipart!.uploadPart(found!, 2, bufferStream(data.subarray(5 * MIB)), { offset: 5 * MIB, size: 7 * MIB })
      const { attributes } = await other.features.multipart!.complete(found!, [last, ...parts])
      expect(attributes.size).toBe(data.length)
      expect((await readAll(await s.features.read(p))).equals(data)).toBe(true)
      expect((await s.features.stat(p)).attributes.metadata).toMatchObject({ k: 'v' })
      await other.close()
    })
    it('applies the preferences for new files', async () => {
      const session = await connect(peer.port, { options: { 's3.default.storageclass': 'STANDARD_IA', 's3.default.encryption': 'AES256', 's3.default.acl': 'public-read', 's3.metadata.default': 'Cache-Control=max-age=60, public x-tag=1' } })
      const modified = Date.UTC(2021, 4, 6, 7, 8, 9, 500)
      await put('/work/up/defaults.html', 'x', { modified }, session)
      const { attributes } = await session.features.stat(file('/work/up/defaults.html'))
      expect(attributes).toMatchObject({ storageClass: 'STANDARD_IA', encryption: { algorithm: 'AES256' }, contentType: 'text/html', modified, metadata: { 'Cache-Control': 'max-age=60, public', 'x-tag': '1' } })
      expect((await session.features.acl!.get(file('/work/up/defaults.html'))).entries).toContainEqual(expect.objectContaining({ kind: 'group', role: 'READ' }))
      await session.close()
    })
  })

  describe('copies', () => {
    it('keeps the properties of the source, also above the size limit of one request', async () => {
      const session = await connect(peer.port, { options: { 's3.copy.multipart.threshold': String(5 * MIB), 's3.copy.multipart.size': String(5 * MIB) } })
      const data = randomBytes(11 * MIB)
      for (const [name, content] of [['small', data.subarray(0, 1000)], ['big', data]] as const) {
        const source = file('/work/copy/' + name)
        await put(source.path, content, { metadata: { Café: 'x' }, contentType: 'a/b' }).catch(e => expect(e).toMatchObject({ code: 'invalid-argument' }))
        await put(source.path, content, { metadata: { title: 'Grüße, 世界', 'Cache-Control': 'no-cache' }, contentType: 'a/b', storageClass: 'STANDARD_IA', acl: { entries: [], canned: 'public-read' } })
        await s.send({ method: 'PUT', bucket: 'work', key: 'copy/' + name, query: { tagging: '' }, body: '<Tagging><TagSet><Tag><Key>a b</Key><Value>1=2+3</Value></Tag></TagSet></Tagging>' })
        const item = await session.features.copy!.run(source, file(`/in-ohio/copied/${name}`))
        expect(item.attributes).toMatchObject({ size: content.length, contentType: 'a/b', storageClass: 'STANDARD_IA', metadata: { title: 'Grüße, 世界', 'Cache-Control': 'no-cache' } })
        expect((await readAll(await session.features.read(item))).equals(content)).toBe(true)
        expect((await session.features.acl!.get(item)).entries.some(e => e.kind === 'group' && e.role === 'READ')).toBe(true)
        const tags = await s.xml({ bucket: 'in-ohio', key: 'copied/' + name, query: { tagging: '' } })
        expect(JSON.stringify(tags)).toContain('1=2+3')
        await expect(session.features.copy!.run(source, file(`/in-ohio/copied/${name}`))).rejects.toMatchObject({ code: 'conflict' })
      }
      await session.close()
    })
    it('moves a folder with more files than one page', async () => {
      const session = await connect(peer.port, { options: { 's3.listing.chunksize': '4' } })
      for (let i = 0; i < 10; i++) await put(`/work/tree/from/d${i % 3}/f${i}`, String(i))
      await session.features.move!.run(folder('/work/tree/from'), folder('/work/tree/to'))
      expect((await all('/work/tree')).map(i => i.name)).toEqual(['to'])
      const found: string[] = []
      for await (const items of session.features.search!(folder('/work/tree/to'), 'f')) found.push(...items.map(i => i.name))
      expect(found.sort()).toEqual(Array.from({ length: 10 }, (_, i) => 'f' + i))
      expect(session.features.move!.supported(volume('/work'), volume('/other'))).toBe(false)
      expect(session.features.move!.supported(folder('/work/a'), folder('/work/a/b'))).toBe(false)
      await session.close()
    })
  })

  describe('properties', () => {
    const p = file('/work/props/p.txt')
    it('replaces metadata and keeps everything else', async () => {
      await put(p.path, 'text', { metadata: { old: '1' }, storageClass: 'STANDARD_IA', acl: { entries: [], canned: 'public-read' }, contentType: 'text/plain' })
      const metadata = s.features.metadata!
      expect(await metadata.get(p)).toMatchObject({ old: '1', 'Content-Type': 'text/plain' })
      await metadata.set(p, { 'Content-Type': 'text/markdown', 'Content-Disposition': 'attachment', new: 'ü' })
      expect(await metadata.get(p)).toEqual({ 'Content-Type': 'text/markdown', 'Content-Disposition': 'attachment', new: 'ü' })
      expect(await s.features.storageClass!.get(p)).toBe('STANDARD_IA')
      expect((await s.features.acl!.get(p)).entries.some(e => e.kind === 'group')).toBe(true)
      expect(await text(p)).toBe('text')
      await expect(metadata.set(p, { 'bad name': 'x' })).rejects.toMatchObject({ code: 'invalid-argument' })
    })
    it('changes storage class and encryption', async () => {
      await s.features.storageClass!.set(p, 'INTELLIGENT_TIERING')
      expect(await s.features.storageClass!.get(p)).toBe('INTELLIGENT_TIERING')
      expect(await s.features.storageClass!.get(volume('/work'))).toBeUndefined()
      const key = 'arn:aws:kms:eu-west-1:123456789012:key/00000000-0000-0000-0000-000000000000'
      await s.features.encryption!.set(p, { algorithm: 'aws:kms', key })
      expect(await s.features.encryption!.get(p)).toEqual({ algorithm: 'aws:kms', key })
      expect(await s.features.storageClass!.get(p)).toBe('INTELLIGENT_TIERING')
      expect((await s.features.metadata!.get(p)).new).toBe('ü')
      expect((await s.features.encryption!.options(p)).map(o => o.algorithm)).toEqual(expect.arrayContaining(['none', 'AES256', 'aws:kms', 'aws:kms:dsse']))
      await s.features.encryption!.set(volume('/work'), { algorithm: 'AES256' })
      expect(await s.features.encryption!.get(volume('/work'))).toEqual({ algorithm: 'AES256' })
    })
    it('edits ACLs', async () => {
      const acl = s.features.acl!
      const before = await acl.get(p)
      const owner = before.entries.find(e => e.kind === 'canonicalUser')!
      expect(owner.role).toBe('FULL_CONTROL')
      await acl.set(p, { entries: [{ kind: 'owner', identifier: '', role: 'FULL_CONTROL' }, { kind: 'group', identifier: acl.grantees(p).find(g => g.label === 'Authenticated Users')!.identifier!, role: 'READ' }] })
      expect((await acl.get(p)).entries.map(e => [e.kind, e.displayName, e.role])).toEqual(expect.arrayContaining([['group', 'Authenticated Users', 'READ']]))
      await acl.set(p, { entries: [], canned: 'private' })
      expect((await acl.get(p)).entries).toHaveLength(1)
      await acl.set(volume('/work'), { entries: [], canned: 'public-read' })
      expect((await acl.get(volume('/work'))).entries.some(e => e.displayName === 'Everyone')).toBe(true)
      await acl.set(volume('/work'), { entries: [], canned: 'private' })
      expect(acl.roles(volume('/work'))).toContain('WRITE')
      expect(acl.roles(p)).not.toContain('WRITE')
      expect(await acl.get(folder('/work/props'))).toMatchObject({ entries: [] })
    })
  })

  describe('buckets', () => {
    it('configures the lifecycle without touching foreign rules', async () => {
      const foreign = '<LifecycleConfiguration><Rule><ID>tmp</ID><Filter><Prefix>tmp/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule><Rule><ID>old</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><Expiration><Days>9</Days></Expiration><NoncurrentVersionExpiration><NoncurrentDays>30</NoncurrentDays></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>'
      const lifecycle = s.features.lifecycle!
      expect(await lifecycle.get(volume('/work'))).toEqual({})
      await s.send({ method: 'PUT', bucket: 'work', query: { lifecycle: '' }, body: foreign })
      expect(await lifecycle.get(volume('/work'))).toEqual({ expirationDays: 9 })
      await lifecycle.set(volume('/work'), { transitionDays: 30, transitionClass: 'DEEP_ARCHIVE', expirationDays: 365 })
      expect(await lifecycle.get(volume('/work'))).toEqual({ transitionDays: 30, transitionClass: 'DEEP_ARCHIVE', expirationDays: 365 })
      await lifecycle.set(volume('/work'), {})
      const left = JSON.stringify(await s.xml({ bucket: 'work', query: { lifecycle: '' } }))
      expect(left).toContain('"tmp"'); expect(left).toContain('NoncurrentDays'); expect(left).not.toContain('365')
      expect(await lifecycle.get(volume('/work'))).toEqual({})
      await s.send({ method: 'DELETE', bucket: 'work', query: { lifecycle: '' } })
      await lifecycle.set(volume('/work'), { expirationDays: 3 })
      await lifecycle.set(volume('/work'), {})
      await expect(s.xml({ bucket: 'work', query: { lifecycle: '' } })).rejects.toMatchObject({ code: 'not-found' })
    })
    it('configures access logging', async () => {
      await s.features.mkdir!(volume('/log-target'))
      const logging = s.features.logging!
      expect(await logging.get(volume('/work'))).toEqual({ enabled: false })
      await logging.set(volume('/work'), { enabled: true, target: 'log-target' })
      expect(await logging.get(volume('/work'))).toEqual({ enabled: true, target: 'log-target', prefix: 'logs/' })
      expect(await logging.targets!(volume('/work'))).toContain('log-target')
      await logging.set(volume('/work'), { enabled: false })
      expect(await logging.get(volume('/work'))).toEqual({ enabled: false })
    })
    it('deletes a bucket with its contents and, after a confirmation, with all versions', async () => {
      await s.features.mkdir!(volume('/short-lived'))
      await put('/short-lived/a/b'); await put('/short-lived/c')
      const deleted: string[] = []
      await s.features.delete!.run([volume('/short-lived')], { onDeleted: i => deleted.push(i.path) })
      expect(deleted).toEqual(['/short-lived/a/b', '/short-lived/c', '/short-lived'])
      expect((await all('/')).map(i => i.name)).not.toContain('short-lived')
      const careful = await connect(peer.port, { confirm: false })
      const before = (await all('/versioned', true)).map(i => [i.path, i.versionId])
      await expect(careful.features.delete!.run([volume('/versioned')])).rejects.toMatchObject({ code: 'canceled' })
      expect((await all('/versioned', true)).map(i => [i.path, i.versionId])).toEqual(before)
      await careful.close()
      await s.features.delete!.run([volume('/versioned')])
      expect((await all('/')).map(i => i.name)).not.toContain('versioned')
      await expect(s.features.mkdir!(volume('/Not_Valid'))).rejects.toMatchObject({ code: 'invalid-filename' })
    })
  })

  it('respects object lock', async () => {
    await s.send({ method: 'PUT', bucket: 'locked-data', region: 'us-east-1', headers: { 'x-amz-bucket-object-lock-enabled': 'true' } })
    await s.send({ method: 'PUT', bucket: 'locked-data', query: { 'object-lock': '' }, body: '<ObjectLockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>1</Days></DefaultRetention></Rule></ObjectLockConfiguration>' })
    const p = file('/locked-data/a.bin')
    await put(p.path, 'small')
    await s.features.write!(p, bufferStream(Buffer.alloc(2 * MIB)), { size: 2 * MIB })
    await s.features.touch!(file('/locked-data/empty'))
    const until = new Date(Date.now() + 86_400_000 * 9).toISOString()
    await s.send({ method: 'PUT', bucket: 'locked-data', key: 'a.bin', query: { retention: '' }, ...xmlBody(`<Retention xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Mode>COMPLIANCE</Mode><RetainUntilDate>${until}</RetainUntilDate></Retention>`) })
    const { custom } = (await s.features.stat(p)).attributes
    expect(custom).toMatchObject({ 's3.lock.mode': 'COMPLIANCE' })
    await s.features.metadata!.set(p, { a: 'b' })
    const after = (await s.features.stat(p)).attributes
    expect(after.metadata).toMatchObject({ a: 'b' })
    expect(after.custom!['s3.lock.until']).toBe(custom!['s3.lock.until'])
    const [old] = await s.features.versioning!.versions(p)
    await expect(s.features.delete!.run([old!])).rejects.toMatchObject({ name: 'BackendError' })
  })

  it('restores archived files', async () => {
    const p = file('/work/archive/g.txt')
    await put(p.path, 'cold', { storageClass: 'GLACIER' })
    const item = await s.features.stat(p)
    expect(s.features.restore!.supported(item)).toBe(true)
    await expect(s.features.read(p)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('Restore') })
    await s.features.restore!.restore(p, 2)
    expect(await text(p)).toBe('cold')
    expect((await s.features.stat(p)).attributes.custom!['s3.restore']).toContain('expiry-date')
  })

  it('creates links that work without login', async () => {
    const p = '/work/share/ä b+c.txt'
    await put(p, 'shared')
    const item = await s.features.stat(file(p))
    const urls = await s.features.urls!(item)
    expect(urls.map(u => u.label)).toEqual(expect.arrayContaining(['HTTPS URL', 'HTTP URL', 'S3 URL', 'Pre-Signed URL (expires in 1 hour)', 'Pre-Signed URL (expires in 24 hours)', 'Pre-Signed URL (expires in 1 week)']))
    expect(urls.find(u => u.label === 'HTTPS URL')!.url).toBe('https://work.s3.eu-west-1.amazonaws.com/share/%C3%A4%20b%2Bc.txt')
    const get = async (url: string) => { const u = new URL(url); const { default: http } = await import('node:http'); return new Promise<[number, string]>((resolve, reject) => http.get({ host: '127.0.0.1', port: peer.port, path: u.pathname + u.search, headers: { host: u.host }, agent: false }, r => { let t = ''; r.on('data', d => { t += d }).on('end', () => resolve([r.statusCode!, t])) }).on('error', reject)) }
    for (const u of urls.filter(u => u.kind === 'signed')) expect(await get(u.url)).toEqual([200, 'shared'])
    const web = urls.find(u => u.kind === 'web')!.url
    expect((await get(web))[0]).toBe(403)
    const link = await s.features.share!.download!.create(item)
    expect(link.kind).toBe('share')
    expect(await get(link.url)).toEqual([200, 'shared'])
    const limited = await s.features.share!.download!.create(item, { expires: Date.now() + 600_000 })
    expect(await get(limited.url)).toEqual([200, 'shared'])
    const legacy = await connect(peer.port, { descriptor: { ...s3, authorization: 'AWS2' }, host: { region: 'eu-west-1' } })
    const old = (await legacy.features.urls!(item)).filter(u => u.kind === 'signed')
    expect(old.map(u => u.label)).toContain('Pre-Signed URL (expires in 1 month)')
    for (const u of old) expect(await get(u.url)).toEqual([200, 'shared'])
    await legacy.close()
  })
})
