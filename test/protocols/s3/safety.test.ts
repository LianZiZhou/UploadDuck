import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { PathRef, RemoteItem } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { S3Session } from '../../../src/protocols/s3/session.ts'
import type { AwsLogin } from '../../../src/protocols/s3/types.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { buckets, cleanup, fail, MIB, mock, plainBuckets, region, volume, xml } from './mock.ts'
import type { Answer, Handler, Seen } from './mock.ts'
import { plain, s3 } from './peer.ts'
import type { ConnectOptions } from './peer.ts'

/** A small object store for operations that consist of several requests. Everything is in the bucket `b`. */
function store(initial: Record<string, string>): { objects: Map<string, string>; handler: Handler } {
  const objects = new Map(Object.entries(initial))
  const handler: Handler = r => {
    if (!r.path.startsWith('/b')) return undefined
    const key = decodeURIComponent(r.path.slice(3))
    if (r.query.has('acl')) return fail(501, 'NotImplemented')
    if (r.query.has('delete')) {
      for (const m of r.body.toString().matchAll(/<Key>(.*?)<\/Key>/g)) objects.delete(m[1]!)
      return { body: xml('<DeleteResult/>') }
    }
    if (r.method === 'GET' && !key) {
      const prefix = r.query.get('prefix') ?? '', after = r.query.get('continuation-token') ?? '', max = Number(r.query.get('max-keys') ?? 1000)
      const found = [...objects.keys()].sort().filter(k => k.startsWith(prefix) && k > after)
      const page = found.slice(0, max)
      return { body: xml(`<ListBucketResult><IsTruncated>${found.length > max}</IsTruncated>${found.length > max ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ''}${page.map(k => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join('')}</ListBucketResult>`) }
    }
    const source = r.headers['x-amz-copy-source']
    if (r.method === 'PUT') {
      objects.set(key, source ? objects.get(decodeURIComponent(String(source)).replace(/^b\//, ''))! : r.body.toString())
      return { body: source ? xml('<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>') : '' }
    }
    if (r.method === 'DELETE') { objects.delete(key); return { status: 204 } }
    const content = objects.get(key)
    if (content === undefined) return fail(404, 'NoSuchKey')
    return r.method === 'HEAD' ? { headers: { 'content-length': String(content.length) } } : { body: content }
  }
  return { objects, handler }
}

describe('S3 keeps data', () => {
  it('refuses to merge a folder into a folder above it, which would overwrite files that are still to be moved', async () => {
    const initial = { 'a/a/x': 'upper', 'a/a/a/x': 'lower', 'a/a/a/a/x': 'lowest' }
    const { objects, handler } = store(initial)
    const s = await (await mock(plainBuckets, handler)).connect({ descriptor: plain })
    for (const feature of [s.features.move!, s.features.copy!]) {
      await expect(feature.run(folder('/b/a/a'), folder('/b/a'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
      expect(Object.fromEntries(objects)).toEqual(initial)
    }
  })
  it('does not take an older object of the same size for the result of a lost completion', async () => {
    const parts = [{ number: 1, size: 3, etag: '0cc175b9c0f1b6a831c399e269772661' }, { number: 2, size: 2, etag: '92eb5ffee6ae2fec3ad71c777531578f' }]
    const combined = createHash('md5').update(Buffer.from(parts.map(p => p.etag).join(''), 'hex')).digest('hex') + '-2'
    let found: Record<string, string> = {}
    const server = await mock(plainBuckets, r => r.query.has('uploads') ? { body: xml('<R><UploadId>u</UploadId></R>') } : r.query.has('uploadId') ? fail(404, 'NoSuchUpload') : r.method === 'HEAD' ? { headers: { 'content-length': '5', ...found } } : undefined)
    const s = await server.connect({ descriptor: plain })
    const mp = s.features.multipart!
    const upload = await mp.create(file('/b/x'), {})
    const day = 86_400_000
    found = { etag: '"ffffffffffffffffffffffffffffffff-2"', 'last-modified': new Date(Date.now() - day).toUTCString() }
    await expect(mp.complete(upload, parts)).rejects.toMatchObject({ code: 'not-found' })
    found = { etag: `"${combined}"`, 'last-modified': new Date(Date.now() - day).toUTCString() }
    expect((await mp.complete(upload, parts)).attributes).toMatchObject({ size: 5, etag: combined })
    // ETags of encrypted objects say nothing about their parts.
    found = { etag: '"ffffffffffffffffffffffffffffffff-2"', 'last-modified': new Date(Date.now() + 1000).toUTCString() }
    expect((await mp.complete(upload, parts)).attributes.size).toBe(5)
  })
  it('never returns an address of the bucket for a key without name', async () => {
    const keys = ['/top', 'a//b', 'a/../c', 'a/./d', 'a/ok', '../e', 'end ']
    const server = await mock(plainBuckets, r => {
      if (r.path !== '/b') return undefined
      const prefix = r.query.get('prefix') ?? ''
      const names = keys.filter(k => k.startsWith(prefix))
      const folders = r.query.has('delimiter') ? [...new Set(names.filter(k => k.slice(prefix.length).includes('/')).map(k => prefix + k.slice(prefix.length).split('/')[0] + '/'))] : []
      const files = r.query.has('delimiter') ? names.filter(k => !k.slice(prefix.length).includes('/')) : names
      return { body: xml(`<ListBucketResult>${files.map(k => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}${folders.map(p => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`) }
    })
    const s = await server.connect({ descriptor: plain })
    expect((await listAll(s, volume('/b'))).map(i => i.path).sort()).toEqual(['/b/a', '/b/end '])
    expect((await listAll(s, folder('/b/a'))).map(i => i.path)).toEqual(['/b/a/ok'])
    const found: RemoteItem[] = []
    for await (const items of s.features.search!(volume('/b'), '*')) found.push(...items)
    expect(found.map(i => i.path).sort()).toEqual(['/b/a', '/b/a/ok', '/b/end '])
  })
  it('deletes keys that no URL can address together with their folder', async () => {
    const { objects, handler } = store({ 'a/../c': 'x', 'b': 'x' })
    const s = await (await mock(plainBuckets, handler)).connect({ descriptor: plain })
    await s.features.delete!.run([folder('/b/a')])
    expect([...objects.keys()]).toEqual(['b'])
  })
  it('creates folders before their contents and deletes them afterwards, as stores on a file system need it', async () => {
    const { objects, handler } = store({ 'f/': '', 'f/a/': '', 'f/a/b/': '', 'f/a/b/1': 'x', 'f/2': 'x', 'f/a/3': 'x', 'f/z/': '' })
    const missing: string[] = []
    const server = await mock(plainBuckets, r => {
      const key = decodeURIComponent(r.path.slice(3))
      const parents = (k: string) => k.replace(/\/$/, '').split('/').slice(1, -1).map((_, i) => k.split('/').slice(0, i + 2).join('/') + '/').concat(k.replace(/\/$/, '').includes('/') ? [k.split('/')[0] + '/'] : [])
      if (r.method === 'PUT') missing.push(...parents(key).filter(p => !objects.has(p) && p !== 'g/x/').map(p => `${key} before ${p}`))
      if (r.query.has('delete')) for (const [, k] of r.body.toString().matchAll(/<Key>(.*?)<\/Key>/g)) { if ([...objects.keys()].some(o => o !== k && k!.endsWith('/') && o.startsWith(k!))) missing.push(`${k} deleted before its contents`); objects.delete(k!) }
      return r.method === 'PUT' && r.path.endsWith('/') ? { ...handler(r)!, delay: 30 } : handler(r)
    })
    const s = await server.connect({ descriptor: plain, options: { 's3.listing.chunksize': '2' } })
    await s.features.move!.run(folder('/b/f'), folder('/b/g'))
    expect([...objects.keys()].sort()).toEqual(['g/', 'g/2', 'g/a/', 'g/a/3', 'g/a/b/', 'g/a/b/1', 'g/z/'])
    await s.features.delete!.run([folder('/b/g')])
    expect([...objects.keys()]).toEqual([])
    expect(missing).toEqual([])
  })
  it('replaces folder placeholders that a store cannot copy, but never files', async () => {
    const { objects, handler } = store({ 'f/': '', 'f/x': 'x' })
    let content = ''
    const server = await mock(plainBuckets, r => r.headers['x-amz-copy-source'] === 'b/f/' ? fail(404, 'NoSuchKey') : r.method === 'HEAD' && r.path === '/b/f/' ? { headers: { 'content-length': String(content.length), 'content-type': 'application/x-directory', 'x-amz-meta-a': 'b' } } : undefined, handler)
    const s = await server.connect({ descriptor: plain })
    content = 'data'
    await expect(s.features.move!.run(folder('/b/f'), folder('/b/g'))).rejects.toMatchObject({ code: 'not-found' })
    expect([...objects.keys()]).toEqual(['f/', 'f/x'])
    content = ''
    await s.features.move!.run(folder('/b/f'), folder('/b/g'))
    expect(Object.fromEntries(objects)).toEqual({ 'g/': '', 'g/x': 'x' })
    expect(server.seen.findLast(r => r.method === 'PUT' && r.path === '/b/g/')!.headers).toMatchObject({ 'content-type': 'application/x-directory', 'x-amz-meta-a': 'b', 'content-length': '0' })
  })
  it('removes folders that a store still shows after their last file is gone, and nothing else', async () => {
    const requests = async (o: ConnectOptions, path: string, shown: string[]) => {
      const server = await mock(buckets, region('us-east-1'), plainBuckets, r => {
        if (r.query.has('delete')) return { body: xml('<DeleteResult/>') }
        const prefix = r.query.get('prefix') ?? ''
        if (r.query.has('delimiter')) return { body: xml(`<ListBucketResult>${shown.filter(k => k.startsWith(prefix) && /^[^/]+\/$/.test(k.slice(prefix.length))).map(k => `<CommonPrefixes><Prefix>${k}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`) }
        if (r.query.has('list-type')) return { body: xml('<ListBucketResult/>') }
        return r.method === 'HEAD' ? { status: shown.some(k => r.path.endsWith('/' + k)) ? 200 : 404 } : undefined
      })
      const s = await server.connect(o)
      await s.features.delete!.run([folder(path)])
      return server.seen.filter(r => r.method === 'DELETE' || r.method === 'POST').flatMap(r => [...r.body.toString().matchAll(/<Key>(.*?)<\/Key>/g)].map(m => m[1]))
    }
    expect(await requests({ descriptor: plain }, '/b/f', ['f/', 'f/a/', 'f/a/b/', 'g/'])).toEqual(['f/a/b/', 'f/a/', 'f/'])
    // A needless deletion would leave a delete marker in buckets with versions.
    expect(await requests({ descriptor: plain }, '/b/f', [])).toEqual([])
    expect(await requests({}, '/one/f', [])).toEqual([])
  })
  it('asks before it deletes a bucket with old versions, and leaves everything alone when declined', async () => {
    const versions = xml('<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>a</Key><VersionId>2</VersionId><IsLatest>true</IsLatest></Version><Version><Key>a</Key><VersionId>1</VersionId><IsLatest>false</IsLatest></Version><DeleteMarker><Key>z</Key><VersionId>null</VersionId><IsLatest>true</IsLatest></DeleteMarker></ListVersionsResult>')
    const handler: Handler = r => r.query.has('versioning') ? { body: xml('<VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>') } : r.query.has('versions') ? { body: versions }
      : r.query.has('delete') ? { body: xml('<DeleteResult/>') } : r.method === 'DELETE' ? { status: 204 } : undefined
    const server = await mock(plainBuckets, handler)
    for (const confirm of [false, true]) {
      const { session: s, context } = server.session({ descriptor: plain, confirm })
      cleanup.push(() => s.close())
      await s.connect()
      server.seen.length = 0
      const deletion = s.features.delete!.run([volume('/b')])
      if (!confirm) await expect(deletion).rejects.toMatchObject({ code: 'canceled' }); else await deletion
      expect(context.confirms).toHaveLength(1)
      const changes = server.seen.filter(r => r.method !== 'GET')
      expect(changes.map(r => r.method + ' ' + r.path)).toEqual(confirm ? ['POST /b', 'DELETE /b'] : [])
      if (confirm) expect([...changes[0]!.body.toString().matchAll(/<Key>(.*?)<\/Key><VersionId>(.*?)</g)].map(m => [m[1], m[2]])).toEqual([['a', '2'], ['a', '1'], ['z', 'null']])
    }
  })
  it('has every store verify the checksum of the caller', async () => {
    const server = await mock(plainBuckets, r => r.method === 'PUT' ? r.headers['x-amz-content-sha256'] === createHash('sha256').update(r.body).digest('hex') ? {} : fail(400, 'XAmzContentSHA256Mismatch') : undefined)
    const s = await server.connect({ descriptor: plain })
    for (const size of [10, 2 * MIB]) {
      const data = randomBytes(size)
      const write = (hash: string) => s.features.write!(file('/b/a'), bufferStream(data), { size, checksum: { algorithm: s.features.checksumAlgorithm!, hash } })
      await write(createHash('sha256').update(data).digest('hex'))
      await expect(write('00'.repeat(32))).rejects.toMatchObject({ code: 'checksum-mismatch' })
    }
  })
  it('passes on the checksum that Amazon calculates for the whole file', async () => {
    let type = 'FULL_OBJECT'
    const server = await mock(buckets, region('us-east-1'), r => r.query.has('uploadId') ? { body: xml(`<CompleteMultipartUploadResult><ETag>"x-1"</ETag><ChecksumCRC64NVME>AQIDBAUGBwg=</ChecksumCRC64NVME><ChecksumType>${type}</ChecksumType></CompleteMultipartUploadResult>`) } : undefined)
    const s = await server.connect()
    const complete = async () => (await s.features.multipart!.complete({ id: 'u', file: file('/one/a') }, [{ number: 1, size: 5, etag: 'x' }])).attributes.checksum
    expect(await complete()).toEqual({ algorithm: 'crc64nvme', hash: '0102030405060708' })
    type = 'COMPOSITE'
    expect(await complete()).toBeUndefined()
  })
  it('continues listings of old servers in the order of the server', async () => {
    // UTF-8 sorts U+FF5E before U+1F986, UTF-16 the other way round.
    const keys = ['\uff5e', '\u{1f986}', '\u{1f987}']
    const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
    const server = await mock(plainBuckets, r => {
      const rest = keys.filter(k => bytes(k, r.query.get('marker') ?? '') > 0)
      return { body: xml(`<ListBucketResult><IsTruncated>${rest.length > 2}</IsTruncated>${rest.slice(0, 2).map((k, i) => !i ? `<CommonPrefixes><Prefix>${k}/</Prefix></CommonPrefixes>` : `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`) }
    })
    const s = await server.connect({ descriptor: plain })
    const names = (await listAll(s, volume('/b'))).map(i => i.name)
    expect(names).toHaveLength(new Set(names).size)
    expect(names.sort()).toEqual([...keys].sort())
  })
  it('returns exactly the range that was asked for', async () => {
    const answers: Record<string, Answer> = {
      '/b/ignored': { body: '0123456789' }, '/b/other': { status: 206, headers: { 'content-range': 'bytes 0-2/10' }, body: '012' }, '/b/good': { status: 206, headers: { 'content-range': 'bytes 4-6/10' }, body: '456' },
    }
    const s = await (await mock(plainBuckets, r => answers[r.path])).connect({ descriptor: plain })
    const read = async (path: string, offset: number, length?: number) => (await readAll(await s.features.read(file(path), { offset, ...(length && { length }) }))).toString()
    expect(await read('/b/ignored', 0, 3)).toBe('012')
    expect(await read('/b/good', 4, 3)).toBe('456')
    // The engine starts over with the whole file after this code.
    await expect(read('/b/ignored', 4)).rejects.toMatchObject({ code: 'unsupported' })
    await expect(read('/b/other', 4, 3)).rejects.toMatchObject({ code: 'interoperability' })
  })
  it('changes nothing when the folder to move does not exist', async () => {
    const server = await mock(plainBuckets, r => r.query.has('delimiter') || r.method === 'HEAD' ? { body: xml('<ListBucketResult/>') } : r.query.has('list-type') ? { body: xml('<ListBucketResult/>') } : { status: 204 })
    const s = await server.connect({ descriptor: plain })
    await expect(s.features.move!.run(folder('/b/none'), folder('/b/new'))).rejects.toMatchObject({ code: 'not-found' })
    expect(server.seen.filter(r => r.method === 'DELETE' || r.method === 'POST')).toEqual([])
  })
  it('returns to host names of buckets after an outage of the name service', async () => {
    let offline = false
    const server = await mock(plainBuckets, r => r.path === '/b/a' || r.path === '/a' ? { body: 'x' } : undefined)
    const s = await server.connect({ descriptor: { ...plain, defaultHostname: 's3.store.example' }, unresolved: { test: () => offline } as unknown as RegExp })
    offline = true
    await server.drop()
    await expect(s.features.read(file('/bbb/a'))).rejects.toMatchObject({ code: 'resolve-failed' })
    offline = false
    await readAll(await s.features.read(file('/bbb/a')))
    expect(server.seen.at(-1)).toMatchObject({ path: '/a', host: expect.stringMatching(/^bbb\.s3\.store\.example/) })
  })
  it('keeps the protection of a file whose metadata change', async () => {
    let hold = 'ON'
    const server = await mock(...[buckets, region('us-east-1')], r => r.method === 'HEAD' ? { headers: { 'content-length': '1', 'x-amz-object-lock-mode': 'GOVERNANCE', 'x-amz-object-lock-retain-until-date': '2030-01-01T00:00:00Z', 'x-amz-object-lock-legal-hold': hold } } : r.headers['x-amz-copy-source'] ? { body: xml('<CopyObjectResult/>') } : undefined)
    const s = await server.connect()
    const sent = async () => { await s.features.metadata!.set(file('/one/a'), { a: 'b' }); const { headers } = server.seen.findLast(r => r.method === 'PUT')!; return [headers['x-amz-object-lock-mode'], headers['x-amz-object-lock-legal-hold']] }
    expect(await sent()).toEqual(['GOVERNANCE', 'ON'])
    // Naming this needs a permission of its own, although it changes nothing.
    hold = 'OFF'
    expect(await sent()).toEqual(['GOVERNANCE', undefined])
  })
  it('goes on after empty pages before it says that a folder is missing', async () => {
    const server = await mock(plainBuckets, r => r.method === 'HEAD' ? { status: 404 } : r.path === '/b' && r.query.has('list-type') ? { body: xml(r.query.has('continuation-token')
      ? '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>f/x</Key></Contents></ListBucketResult>' : '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken></ListBucketResult>') } : undefined)
    const s = await server.connect({ descriptor: plain })
    expect((await s.features.stat(folder('/b/f'))).type).toBe('directory')
    await expect(s.features.mkdir!(folder('/b/f'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('names MD5 checksums of parts, so that parts of another version of a file are noticed', async () => {
    const etag = '0cc175b9c0f1b6a831c399e269772661'
    let encrypted = false
    const server = await mock(plainBuckets, r => r.query.has('uploads') ? { headers: (encrypted ? { 'x-amz-server-side-encryption': 'aws:kms' } : {}) as Record<string, string>, body: xml('<R><UploadId>u</UploadId></R>') }
      : r.query.has('uploadId') ? { body: xml(`<ListPartsResult><Part><PartNumber>1</PartNumber><Size>5</Size><ETag>"${etag}"</ETag></Part></ListPartsResult>`) } : undefined)
    const s = await server.connect({ descriptor: plain })
    const mp = s.features.multipart!
    expect(await mp.listParts!(await mp.create(file('/b/x'), {}))).toEqual([{ number: 1, size: 5, etag, checksum: { algorithm: 'md5', hash: etag } }])
    encrypted = true
    expect(await mp.listParts!(await mp.create(file('/b/x'), {}))).toEqual([{ number: 1, size: 5, etag }])
  })
  it('waits for running part copies before it gives up the upload', async () => {
    const order: string[] = []
    let running = -1
    const server = await mock(plainBuckets, r => r.method === 'HEAD' ? { headers: { 'content-length': String(40 * MIB) } } : r.query.has('uploads') ? { body: xml('<R><UploadId>u</UploadId></R>') } : undefined,
      r => { if (!r.query.has('uploadId')) return undefined; order.push(r.method + ' ' + (r.query.get('partNumber') ?? '')); if (r.method === 'DELETE') { running = server.open() - 1; return { status: 204 } } return r.query.get('partNumber') === '1' ? fail(403, 'AccessDenied') : { delay: 300, body: xml('<CopyPartResult><ETag>"x"</ETag></CopyPartResult>') } })
    const s = await server.connect({ descriptor: plain, options: { 's3.copy.multipart.threshold': String(MIB), 's3.copy.multipart.size': String(5 * MIB) } })
    await expect(s.features.copy!.run(file('/b/x'), file('/b/y'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
    expect(order).toHaveLength(9)
    expect(order.at(-1)).toBe('DELETE ')
    expect(running).toBe(0)
  })
  it('repeats parts of a stream that are still in memory', async () => {
    let failures = 1
    const received: Buffer[] = []
    const server = await mock(plainBuckets, r => {
      if (r.query.has('uploads')) return { body: xml('<R><UploadId>u</UploadId></R>') }
      if (r.method === 'PUT') { if (r.query.get('partNumber') === '2' && failures-- > 0) return fail(503, 'SlowDown', '', { 'retry-after': '0' }); received.push(r.body); return { headers: { etag: `"${createHash('md5').update(r.body).digest('hex')}"` } } }
      return r.method === 'POST' ? { body: xml('<R><ETag>"x-3"</ETag></R>') } : undefined
    })
    const s = await server.connect({ descriptor: plain, options: { 's3.upload.multipart.size': String(5 * MIB), 'connection.retry': '1' } })
    const data = randomBytes(11 * MIB)
    await s.features.write!(file('/b/x'), Readable.from([data], { objectMode: false }), {})
    expect(Buffer.concat(received).equals(data)).toBe(true)
  })
  it('lets parts of endless streams grow, except where all must have the same size', async () => {
    const upload = async (hostname: string) => {
      const sizes: number[] = []
      const server = await mock(plainBuckets, r => r.query.has('uploads') ? { body: xml('<R><UploadId>u</UploadId></R>') } : r.method === 'PUT' ? (sizes.push(r.body.length / MIB), { headers: { etag: '"x"' } }) : r.method === 'POST' ? { body: xml('<R><ETag>"x-3"</ETag></R>') } : { status: 204 })
      const s = await server.connect({ descriptor: { ...plain, defaultHostname: hostname }, options: { 's3.upload.multipart.size': String(5 * MIB), 's3.upload.multipart.parts': '10' } })
      await s.features.write!(file('/b/x'), Readable.from(Array.from({ length: 21 }, () => Buffer.alloc(MIB)), { objectMode: false }), {})
      return sizes
    }
    expect(await upload('minio.example.com')).toEqual([5, 10, 6])
    expect(await upload('0123.r2.cloudflarestorage.com')).toEqual([5, 5, 5, 5, 1])
  })
  it('does not overrule the default encryption of another bucket', async () => {
    const server = await mock(plainBuckets, r => r.method === 'HEAD' ? { headers: { 'content-length': '5', 'x-amz-server-side-encryption': 'AES256' } } : r.query.has('acl') ? fail(501, 'NotImplemented') : r.headers['x-amz-copy-source'] ? { body: xml('<CopyObjectResult/>') } : undefined)
    const s = await server.connect({ descriptor: plain })
    const sent = async (target: PathRef) => { server.seen.length = 0; await s.features.copy!.run(file('/b/x'), target, { overwrite: true }); return server.seen.find(r => r.method === 'PUT')!.headers['x-amz-server-side-encryption'] }
    expect(await sent(file('/other/x'))).toBeUndefined()
    expect(await sent(file('/b/y'))).toBe('AES256')
  })
  it('keeps metadata that other programs stored as plain UTF-8', async () => {
    const server = await mock(plainBuckets, r => r.method === 'HEAD' ? { headers: { 'content-length': '5', 'x-amz-meta-title': Buffer.from('Grüße').toString('latin1'), 'x-amz-meta-old': 'caf\xe9' } } : r.query.has('acl') ? fail(501, 'NotImplemented') : r.headers['x-amz-copy-source'] ? { body: xml('<CopyObjectResult/>') } : undefined)
    const s = await server.connect({ descriptor: plain })
    expect(await s.features.metadata!.get(file('/b/x'))).toEqual({ title: 'Grüße', old: 'café' })
    await s.features.storageClass!.set(file('/b/x'), 'COLD')
    expect(server.seen.at(-1)!.headers['x-amz-meta-title']).toBe(`=?UTF-8?B?${Buffer.from('Grüße').toString('base64')}?=`)
  })
})

describe('S3 protects credentials', () => {
  class Temporary extends S3Session {
    expiresAt: number | undefined
    protected override login(): AwsLogin {
      return { interactive: false, prompt: { title: '', fields: {} }, complete: () => true, provider: () => ({ get: async () => ({ accessKeyId: 'ASIAEXAMPLE', secretAccessKey: 'x', sessionToken: 'session-token', ...(this.expiresAt && { expiresAt: this.expiresAt }) }) }) }
    }
  }
  const temporary = async (server: Awaited<ReturnType<typeof mock>>, o: Parameters<typeof server.session>[0] = {}) => {
    const { session, context } = server.session(o)
    const s = new Temporary(session.host, session.descriptor, context)
    cleanup.push(() => s.close())
    await s.connect()
    server.seen.length = 0
    return s
  }
  const redirect = (location: string): Answer => ({ status: 307, headers: { location }, body: xml('<Error><Code>TemporaryRedirect</Code></Error>') })
  it('does not sign requests for hosts of somebody else', async () => {
    let target = ''
    const server = await mock(r => r.host.startsWith('s3.fra.store.example') && r.path !== '/' ? redirect(target) : undefined, plainBuckets, r => ['GET', 'HEAD'].includes(r.method) ? { body: 'content' } : { status: 204 })
    const s = await temporary(server, { descriptor: { ...plain, defaultHostname: 's3.fra.store.example' }, options: { 's3.bucket.virtualhost.disable': 'true' } })
    const secrets = (r: Seen) => ['authorization', 'x-amz-security-token', 'x-amz-content-sha256'].filter(h => r.headers[h] !== undefined)
    // Another host of the same provider.
    target = 'http://s3.ams.fra.store.example/b/a'
    expect((await readAll(await s.features.read(file('/b/a')))).toString()).toBe('content')
    expect(server.seen.at(-1)!.host).toContain('ams')
    expect(secrets(server.seen.at(-1)!)).toHaveLength(3)
    // Downloads may be served elsewhere, uploads and changes may not.
    for (const host of ['cdn.example.net', 'store.example.evil.test', 'evilstore.example']) {
      target = `http://${host}/x?token=1`
      expect((await readAll(await s.features.read(file('/b/a')))).toString()).toBe('content')
      expect(server.seen.at(-1)).toMatchObject({ method: 'GET', path: '/x' })
      expect(server.seen.at(-1)!.host).toContain(host)
      expect(secrets(server.seen.at(-1)!)).toEqual([])
      const before = server.seen.length
      await expect(s.features.write!(file('/b/a'), bufferStream('secret'), { size: 6 })).rejects.toMatchObject({ code: 'interoperability' })
      await expect(s.features.delete!.run([file('/b/a')])).rejects.toMatchObject({ code: 'interoperability' })
      expect(server.seen.slice(before).every(r => r.host.startsWith('s3.fra.store.example'))).toBe(true)
    }
  })
  it('repeats the same request on the other host, whatever address the redirect names', async () => {
    let answer: Answer = {}
    const server = await mock(r => r.host.startsWith('s3.fra.store.example') && r.path !== '/' ? answer : undefined, plainBuckets, r => r.method === 'GET' ? { body: xml('<AccessControlPolicy><Owner><ID>me</ID></Owner></AccessControlPolicy>') } : { status: 204 })
    const s = await server.connect({ descriptor: { ...plain, defaultHostname: 's3.fra.store.example' }, options: { 's3.bucket.virtualhost.disable': 'true' } })
    const last = () => { const r = server.seen.at(-1)!; return [r.method, r.host.replace(/:\d+$/, ''), r.path, r.query.toString()] }
    // Without its query the first request would replace the file, and the second would delete the current version.
    answer = redirect('http://s3.ams.store.example/b/a')
    await s.features.acl!.set(file('/b/a'), { entries: [], canned: 'private' })
    expect(last()).toEqual(['PUT', 's3.ams.store.example', '/b/a', 'acl='])
    await s.features.delete!.run([{ ...file('/b/a'), versionId: 'v1' }])
    expect(last()).toEqual(['DELETE', 's3.ams.store.example', '/b/a', 'versionId=v1'])
    // The name of the bucket moves from the path to the host.
    answer = fail(307, 'TemporaryRedirect', '<Endpoint>b.s3.ams.store.example</Endpoint>')
    await s.features.delete!.run([file('/b/a')])
    expect(last()).toEqual(['DELETE', 'b.s3.ams.store.example', '/a', ''])
  })
  it('renews credentials also when the rejected upload cannot be repeated', async () => {
    const used: string[] = []
    let token = 'old'
    class Renewing extends S3Session {
      protected override login(): AwsLogin { return { interactive: false, prompt: { title: '', fields: {} }, complete: () => true, provider: () => ({ get: async () => ({ accessKeyId: 'A', secretAccessKey: 'x', sessionToken: token }), invalidate: c => { used.push(c!.sessionToken!); token = 'new' } }) } }
    }
    const server = await mock(plainBuckets, r => r.method === 'PUT' ? r.headers['x-amz-security-token'] === 'old' ? fail(400, 'ExpiredToken') : {} : undefined)
    const { session, context } = server.session({ descriptor: plain, options: { 's3.upload.expect-continue': 'false' } })
    const s = new Renewing(session.host, plain, context)
    cleanup.push(() => s.close())
    await s.connect()
    const write = () => s.features.write!(file('/b/a'), bufferStream(Buffer.alloc(2 * MIB)), { size: 2 * MIB })
    await expect(write()).rejects.toMatchObject({ code: 'expired-token' })
    await write()
    expect(used).toEqual(['old'])
  })
  it('stays within Amazon S3 when Amazon redirects', async () => {
    let target = ''
    const server = await mock(buckets, region('us-east-1'), r => r.path === '/a' && !r.host.includes('s3-1.') ? fail(307, 'TemporaryRedirect', `<Endpoint>${target}</Endpoint>`) : undefined)
    const s = await temporary(server)
    for (target of ['one.evil.example', 'ec2-1-2-3-4.compute-1.amazonaws.com', 'one.s3.amazonaws.com.evil.example']) {
      await expect(s.features.read(file('/one/a'))).rejects.toMatchObject({ code: 'interoperability' })
    }
    expect(server.seen.every(r => /\.s3[.\w-]*\.amazonaws\.com$/.test(r.host))).toBe(true)
  })
  it('does not build host names from invalid regions', async () => {
    const server = await mock(buckets, r => r.method === 'HEAD' && r.path === '/' ? { headers: { 'x-amz-bucket-region': 'evil.example#' } } : { body: 'x' })
    const s = await temporary(server)
    await expect(listAll(s, volume('/one'))).rejects.toMatchObject({ code: 'interoperability' })
    expect(server.seen.every(r => r.host.endsWith('.amazonaws.com'))).toBe(true)
  })
  it('tells the truth about links signed with temporary credentials', async () => {
    const server = await mock(buckets, region('us-east-1'))
    const s = await temporary(server)
    const item: RemoteItem = { path: '/one/a', type: 'file', name: 'a', attributes: {} }
    const signed = async () => (await s.features.urls!(item)).filter(u => u.kind === 'signed').map(u => [u.label, Number(new URL(u.url).searchParams.get('X-Amz-Expires'))] as const)
    expect((await signed()).at(-1)).toEqual(['Pre-Signed URL (expires in 7 days or with the session)', 604_800])
    s.expiresAt = Date.now() + 90.5 * 60_000
    const limited = await signed()
    expect(limited.map(l => l[0])).toEqual(['Pre-Signed URL (expires in 1 hour)', 'Pre-Signed URL (expires in 90 minutes)'])
    expect(limited[1]![1]).toBeLessThanOrEqual(90.5 * 60)
    const share = await s.features.share!.download!.create(item, { expires: Date.now() + 86_400_000 })
    expect(share.label).toContain('90 minutes')
    expect(share.expires).toBeLessThanOrEqual(s.expiresAt)
  })
})

describe('S3 listings', () => {
  it('end when a server repeats itself', async () => {
    const page = (name: string, next: string) => ({ body: xml(`<${name}><IsTruncated>true</IsTruncated>${next}</${name}>`) })
    const server = await mock(r => r.path === '/' ? r.query.get('continuation-token') === 'next' ? { body: xml('<R><Buckets><Bucket><Name>two</Name></Bucket></Buckets></R>') } : { body: xml('<R><Buckets><Bucket><Name>one</Name></Bucket></Buckets><ContinuationToken>next</ContinuationToken></R>') } : undefined,
      r => r.query.has('uploads') ? page('R', '<NextKeyMarker>k</NextKeyMarker><NextUploadIdMarker>u</NextUploadIdMarker>') : r.query.has('list-type') ? page('R', '<NextContinuationToken>t</NextContinuationToken>') : undefined)
    const s = await server.connect({ descriptor: plain })
    expect((await listAll(s, folder('/'))).map(i => i.name)).toEqual(['one', 'two'])
    await expect(listAll(s, volume('/b'))).rejects.toMatchObject({ code: 'interoperability' })
    await expect(s.features.multipart!.pending!(file('/b/k'))).rejects.toMatchObject({ code: 'interoperability' })
  })
  it('reports no checksum that may be wrong', async () => {
    const etag = '0123456789abcdef0123456789abcdef'
    const server = await mock(plainBuckets, r => r.query.has('list-type') ? { body: xml(`<ListBucketResult><Contents><Key>a</Key><ETag>"${etag}"</ETag></Contents></ListBucketResult>`) }
      : r.method === 'HEAD' ? { headers: { etag: `"${etag}"`, ...(r.path.endsWith('kms') && { 'x-amz-server-side-encryption': 'aws:kms' }) } } : undefined)
    const s = await server.connect({ descriptor: plain })
    // Nothing in a listing tells whether a file is encrypted with a key of KMS.
    expect((await listAll(s, volume('/b')))[0]!.attributes).toEqual({ etag })
    expect(await s.features.checksum!(file('/b/a'), 'md5')).toEqual({ algorithm: 'md5', hash: etag })
    expect((await s.features.stat(file('/b/kms'))).attributes.checksum).toBeUndefined()
  })
  it('shows the dates of the metadata on request', async () => {
    const modified = Date.UTC(2020, 1, 2, 3, 4, 5, 678), created = Date.UTC(2019, 1, 2)
    const stored: Record<string, string> = {}
    const server = await mock(plainBuckets, r => {
      if (r.method === 'PUT') { Object.assign(stored, Object.fromEntries(Object.entries(r.headers).filter(([k]) => k.startsWith('x-amz-meta-')))); return {} }
      if (r.query.has('uploads')) return { body: xml('<R/>') }
      const file = '<Key>a</Key><LastModified>2024-01-03T00:00:00.000Z</LastModified><Size>1</Size>'
      if (r.query.has('versions')) return { body: xml(`<ListVersionsResult><DeleteMarker><Key>gone</Key><VersionId>9</VersionId><IsLatest>true</IsLatest></DeleteMarker><Version>${file}<VersionId>2</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`) }
      return r.query.has('list-type') ? { body: xml(`<ListBucketResult><Contents>${file}</Contents></ListBucketResult>`) } : r.method === 'HEAD' && r.path === '/b/a' ? { headers: { ...stored, 'content-length': '1', 'last-modified': 'Wed, 03 Jan 2024 00:00:00 GMT' } } : undefined
    })
    const s = await server.connect({ descriptor: { ...plain, properties: {} }, options: { 's3.listing.metadata.enable': 'true' } })
    await s.features.write!(file('/b/a'), bufferStream('x'), { size: 1, modified, created })
    expect(stored).toEqual({ 'x-amz-meta-mtime': String(modified / 1000), 'x-amz-meta-btime': String(created / 1000) })
    expect((await listAll(s, volume('/b')))[0]!.attributes).toMatchObject({ modified, created, size: 1 })
    const versions: RemoteItem[] = []
    for await (const items of s.features.list(volume('/b'), { versions: true })) versions.push(...items)
    expect(versions.map(i => [i.name, i.attributes.modified])).toEqual([['gone', undefined], ['a', modified]])
    const other = await server.connect({ descriptor: plain })
    expect((await listAll(other, volume('/b')))[0]!.attributes.modified).toBe(Date.UTC(2024, 0, 3))
  })
})

describe('S3 details of Amazon', () => {
  const amazon: Handler[] = [buckets, region('us-east-1')]
  it('copies through access points by their ARN and names the service in signatures', async () => {
    const server = await mock(r => r.method === 'HEAD' ? { headers: { 'content-length': '5' } } : r.headers['x-amz-copy-source'] ? { body: xml('<CopyObjectResult/>') } : r.query.has('list-type') ? { body: xml('<ListBucketResult/>') } : undefined)
    const scope = (r: Seen) => /Credential=[^/]+\/\d+\/([^,]+)\/aws4_request/.exec(String(r.headers.authorization))![1]
    const cases = [
      ['data-123456789012.s3-accesspoint.eu-west-1.amazonaws.com', 's3', 'arn:aws:s3:eu-west-1:123456789012:accesspoint/data/object/x%20y'],
      ['data-123456789012.s3-accesspoint-fips.dualstack.us-gov-west-1.amazonaws.com', 's3', 'arn:aws-us-gov:s3:us-gov-west-1:123456789012:accesspoint/data/object/x%20y'],
      ['data-123456789012.accesspoint.vpce-1a2b-3c.s3.cn-north-1.vpce.amazonaws.com.cn', 's3', 'arn:aws-cn:s3:cn-north-1:123456789012:accesspoint/data/object/x%20y'],
      ['data-123456789012.op-0123.s3-outposts.eu-west-1.amazonaws.com', 's3-outposts', 'arn:aws:s3-outposts:eu-west-1:123456789012:outpost/op-0123/object/x%20y'],
      ['data-123456789012.s3-object-lambda.eu-west-1.amazonaws.com', 's3-object-lambda', undefined],
      ['bucket.s3.eusc-de-east-1.amazonaws.eu', 's3', 'bucket/x%20y'],
    ] as const
    for (const [hostname, service, source] of cases) {
      const s = await server.connect({ host: { hostname } })
      const { path } = await s.features.home()
      expect(s.aws).toBe(true)
      if (source) await s.features.copy!.run(file(path + '/x y'), file(path + '/z'), { overwrite: true })
      else await s.features.stat(file(path + '/x y'))
      const sent = server.seen.find(r => source ? r.method === 'PUT' : r.path !== '/')!
      expect(sent.host.replace('dualstack.', '')).toBe(hostname.replace('dualstack.', ''))
      expect(scope(sent)!.split('/')[1]).toBe(service)
      if (source) expect(decodeURIComponent(String(sent.headers['x-amz-copy-source']))).toBe(decodeURIComponent(source))
    }
  })
  it('shows files whose checksum needs a key that the user may not use', async () => {
    const server = await mock(...amazon, r => r.path !== '/a' ? undefined : r.headers['x-amz-checksum-mode'] ? { status: 403 } : r.method === 'HEAD' ? { headers: { 'content-length': '7' } } : fail(403, 'AccessDenied'))
    const s = await server.connect()
    expect((await s.features.stat(file('/one/a'))).attributes.size).toBe(7)
    expect(await s.features.checksum!(file('/one/a'))).toBeUndefined()
  })
  it('signs links to buckets that charge the requester accordingly', async () => {
    const server = await mock(...amazon, r => r.path === '/a' ? { headers: { 'x-amz-request-charged': 'requester' }, body: 'x' } : undefined)
    const s = await server.connect()
    const url = async () => new URL((await s.features.urls!({ path: '/one/a', type: 'file', name: 'a', attributes: {} })).find(u => u.kind === 'signed')!.url)
    expect((await url()).searchParams.get('x-amz-request-payer')).toBeNull()
    await readAll(await s.features.read(file('/one/a')))
    expect((await url()).searchParams.get('x-amz-request-payer')).toBe('requester')
  })
  it('goes on without acceleration when the bucket has it no longer', async () => {
    const server = await mock(...amazon, r => r.query.has('accelerate') ? { body: xml('<AccelerateConfiguration><Status>Enabled</Status></AccelerateConfiguration>') } : r.path !== '/a' ? undefined
      : r.host.includes('accelerate') ? { status: 400, body: xml('<Error><Code>InvalidRequest</Code><Message>S3 Transfer Acceleration is disabled on this bucket</Message></Error>') } : { body: 'x' })
    const s = await server.connect()
    for (let i = 0; i < 2; i++) expect((await readAll(await s.features.read(file('/one/a')))).toString()).toBe('x')
    expect(server.seen.filter(r => r.path === '/a').map(r => r.host.includes('accelerate'))).toEqual([true, false, false])
  })
  it('compares ETags where Amazon receives no checksum', async () => {
    const server = await mock(...amazon, r => r.method === 'PUT' ? { headers: { etag: '"d41d8cd98f00b204e9800998ecf8427e"' } } : undefined)
    const s = await server.connect({ descriptor: { ...s3, authorization: 'AWS2' } })
    await expect(s.features.write!(file('/one/a'), bufferStream(Buffer.alloc(2 * MIB)), { size: 2 * MIB })).rejects.toMatchObject({ code: 'checksum-mismatch' })
  })
  it('keeps the settings of a lifecycle configuration that it does not show', async () => {
    let stored = '<Rule><ID>UploadDuck</ID><Filter><Prefix></Prefix></Filter><Status>Disabled</Status><Expiration><Days>9</Days></Expiration></Rule>'
    const server = await mock(...amazon, r => { if (!r.query.has('lifecycle')) return undefined; if (r.method === 'PUT') { stored = r.body.toString(); return {} } return { headers: { 'x-amz-transition-default-minimum-object-size': 'varies_by_storage_class' }, body: xml(`<LifecycleConfiguration>${stored}</LifecycleConfiguration>`) } })
    const s = await server.connect()
    await s.features.lifecycle!.set(volume('/one'), { expirationDays: 5 })
    expect(server.seen.at(-1)!.headers['x-amz-transition-default-minimum-object-size']).toBe('varies_by_storage_class')
    expect(stored.match(/<Rule>/g)).toHaveLength(2)
    expect(stored.match(/<ID>UploadDuck<\/ID>/g)).toHaveLength(1)
  })
  it('changes only what was asked for in the settings for access logs', async () => {
    const others = '<TargetGrants><Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="Group"><URI>http://acs.amazonaws.com/groups/global/AuthenticatedUsers</URI></Grantee><Permission>READ</Permission></Grant></TargetGrants><TargetObjectKeyFormat><PartitionedPrefix><PartitionDateSource>EventTime</PartitionDateSource></PartitionedPrefix></TargetObjectKeyFormat>'
    const server = await mock(...amazon, r => !r.query.has('logging') ? undefined : r.method === 'PUT' ? {} : { body: xml(`<BucketLoggingStatus xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LoggingEnabled><TargetBucket>logs</TargetBucket><TargetPrefix/>${others}</LoggingEnabled></BucketLoggingStatus>`) })
    const { logging } = (await server.connect()).features
    const current = await logging!.get(volume('/one'))
    expect(current).toEqual({ enabled: true, target: 'logs', prefix: '' })
    const sent = () => server.seen.at(-1)!.body.toString()
    await logging!.set(volume('/one'), { ...current, target: 'other' })
    expect(sent()).toContain('<TargetBucket>other</TargetBucket><TargetPrefix></TargetPrefix><TargetGrants>')
    expect(sent()).toContain('xsi:type="Group"><URI>http://acs.amazonaws.com/groups/global/AuthenticatedUsers</URI>')
    expect(sent()).toContain('<PartitionDateSource>EventTime</PartitionDateSource>')
    await logging!.set(volume('/one'), { enabled: true, target: 'logs' })
    expect(sent()).toContain('<TargetPrefix>logs/</TargetPrefix>')
    await logging!.set(volume('/one'), { enabled: false })
    expect(sent()).not.toContain('LoggingEnabled')
  })
  it('restores files from the archive tiers of Intelligent-Tiering', async () => {
    let storageClass = 'INTELLIGENT_TIERING'
    const server = await mock(...amazon, r => r.path !== '/a' ? undefined : r.method === 'HEAD' ? { headers: { 'x-amz-storage-class': storageClass, 'x-amz-archive-status': 'ARCHIVE_ACCESS' } } : { status: 202 })
    const s = await server.connect()
    const item = await s.features.stat(file('/one/a'))
    expect(s.features.restore!.supported(item)).toBe(true)
    await s.features.restore!.restore(item, 2)
    expect(server.seen.at(-1)!.body.toString()).not.toContain('<Days>')
    storageClass = 'GLACIER'
    await s.features.restore!.restore(item, 2)
    expect(server.seen.at(-1)!.body.toString()).toContain('<Days>2</Days>')
  })
  it('accepts a bucket that a lost request has created', async () => {
    let created = false
    const server = await mock(...amazon, r => { if (r.method !== 'PUT') return undefined; if (created) return fail(409, 'BucketAlreadyOwnedByYou'); created = true; return fail(503, 'SlowDown', '', { 'retry-after': '0' }) })
    const s = await server.connect({ options: { 'connection.retry': '1' } })
    expect((await s.features.mkdir!(volume('/new-bucket'))).path).toBe('/new-bucket')
    await expect(s.features.mkdir!(volume('/new-bucket'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('lets every caller of a shared lookup leave on its own', async () => {
    const server = await mock(buckets, r => r.method === 'HEAD' && r.path === '/' ? { delay: 400, headers: { 'x-amz-bucket-region': 'eu-west-1' } } : { body: 'x' })
    const s = await server.connect()
    const abort = new AbortController()
    const first = s.features.read(file('/one/a')).then(readAll)
    const second = s.features.read(file('/one/a'), { signal: abort.signal })
    const started = Date.now()
    setTimeout(() => abort.abort(), 50)
    await expect(second).rejects.toMatchObject({ code: 'canceled' })
    expect(Date.now() - started).toBeLessThan(300)
    expect((await first).toString()).toBe('x')
  })
})

describe('S3 properties of folders and buckets', () => {
  it('changes nothing for folders that exist only as part of names', async () => {
    const server = await mock(plainBuckets, r => r.method === 'HEAD' ? { status: 404 } : r.query.has('acl') || r.path.startsWith('/b/f') ? fail(404, 'NoSuchKey') : undefined)
    const s = await server.connect({ descriptor: plain })
    await s.features.metadata!.set(folder('/b/f'), { a: 'b' })
    await s.features.acl!.set(folder('/b/f'), { entries: [{ kind: 'owner', identifier: '', role: 'FULL_CONTROL' }] })
    await expect(s.features.metadata!.set(file('/b/f'), { a: 'b' })).rejects.toMatchObject({ code: 'not-found' })
    expect(s.features.storageClass!.options(volume('/b'))).toEqual([])
  })
  it('shares files with a canned ACL where that means the same, and keeps other grants', async () => {
    let grants = '<Grant><Grantee><ID>me</ID></Grantee><Permission>FULL_CONTROL</Permission></Grant>'
    const server = await mock(plainBuckets, r => !r.query.has('acl') ? undefined : r.method === 'PUT' ? {} : { body: xml(`<AccessControlPolicy><Owner><ID>me</ID></Owner><AccessControlList>${grants}</AccessControlList></AccessControlPolicy>`) })
    const s = await server.connect({ descriptor: plain })
    await s.features.share!.download!.create(file('/b/x'))
    expect([server.seen.at(-1)!.headers['x-amz-acl'], server.seen.at(-1)!.body.length]).toEqual(['public-read', 0])
    grants += '<Grant><Grantee><ID>friend</ID></Grantee><Permission>READ</Permission></Grant>'
    await s.features.share!.download!.create(file('/b/x'))
    expect(server.seen.at(-1)!.headers['x-amz-acl']).toBeUndefined()
    expect(server.seen.at(-1)!.body.toString()).toMatch(/friend.*AllUsers/)
  })
  it('refuses files that no number of parts can hold', async () => {
    const s = await (await mock(plainBuckets)).connect({ descriptor: plain })
    const mp = s.features.multipart!
    expect(mp.partSize(50_000 * 1024 * MIB)).toBe(5 * 1024 * MIB)
    await expect(mp.create(file('/b/x'), { size: 50_001 * 1024 * MIB })).rejects.toMatchObject({ code: 'invalid-argument' })
  })
})

describe('S3 uploads in parts that are canceled while they are opened', () => {
  /** Keeps uploads until they are completed or aborted. `opening` runs before one is created, `delay` holds back the answer. */
  const uploads = async (opening: () => void, delay = 0) => {
    const open = new Set<string>()
    let id = 0
    const server = await mock(plainBuckets, r => {
      if (r.method === 'POST' && r.query.has('uploads')) {
        opening()
        open.add(`u${++id}`)
        return { delay, body: xml(`<InitiateMultipartUploadResult><UploadId>u${id}</UploadId></InitiateMultipartUploadResult>`) }
      }
      if (r.method === 'DELETE' && r.query.has('uploadId')) return open.delete(r.query.get('uploadId')!) ? { status: 204 } : fail(404, 'NoSuchUpload')
      return undefined
    })
    return { server, open, aborted: () => server.seen.filter(r => r.method === 'DELETE').length }
  }
  it('are removed from the server', async () => {
    let abort = new AbortController()
    const { server, open, aborted } = await uploads(() => abort.abort())
    const s = await server.connect({ descriptor: plain })
    for (const [i, start] of [
      (signal: AbortSignal) => s.features.multipart!.create(file('/b/x'), { signal }),
      (signal: AbortSignal) => s.features.write!(file('/b/x'), bufferStream(randomBytes(11 * MIB)), { signal }),
    ].entries()) {
      abort = new AbortController()
      await expect(start(abort.signal)).rejects.toMatchObject({ code: 'canceled' })
      await expect.poll(aborted).toBe(i + 1)
      expect(open.size).toBe(0)
    }
  })
  it('are removed even when the session is closed right afterwards', async () => {
    const abort = new AbortController()
    const { server, open } = await uploads(() => abort.abort(), 300)
    const s = await server.connect({ descriptor: plain })
    await expect(s.features.multipart!.create(file('/b/x'), { signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
    await s.close()
    expect([server.seen.map(r => r.method), open.size]).toEqual([['POST', 'DELETE'], 0])
  })
  it('are given a few seconds when the session is closed', async () => {
    const abort = new AbortController()
    const { server } = await uploads(() => abort.abort(), 7000)
    const s = await server.connect({ descriptor: plain })
    await expect(s.features.multipart!.create(file('/b/x'), { signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
    const started = Date.now()
    await s.close()
    expect(Date.now() - started).toBeGreaterThan(1000)
    expect(Date.now() - started).toBeLessThan(5000)
  }, 10_000)
  it('do not delay closing otherwise', async () => {
    const { server } = await uploads(() => {})
    const s = await server.connect({ descriptor: plain })
    await s.features.multipart!.create(file('/b/x'), {})
    const started = Date.now()
    await s.close()
    expect(Date.now() - started).toBeLessThan(500)
  })
})
