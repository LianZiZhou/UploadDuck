import { createHash, randomBytes } from 'node:crypto'
import https from 'node:https'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PathRef, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { hmac, parseSas, sasTime, serviceSas } from '../../../src/protocols/azure/auth.ts'
import { AzureClient } from '../../../src/protocols/azure/client.ts'
import { blockId, newUploadId } from '../../../src/protocols/azure/multipart.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext } from '../../support/context.ts'
import { ACCOUNT, azuriteInstalled, connect, KEY, startAzurite, vendor } from './azurite.ts'
import type { Azurite } from './azurite.ts'

const MIB = 1024 * 1024
const volume = (name: string): PathRef => ({ path: `/${name}`, type: 'volume' })
const md5 = (data: Uint8Array) => createHash('md5').update(data).digest('hex')
/** Yields `data` in uneven chunks. */
const stream = (data: Buffer) => Readable.from((function* () { for (let i = 0, n = 1; i < data.length; i += n, n = n * 7 % 65521 + 1) yield data.subarray(i, i + n) })(), { objectMode: false })
const put = (s: Session, path: string, data: string | Buffer, o = {}) => s.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data as string), ...o })
const text = async (s: Session, ref: PathRef, o = {}) => (await readAll(await s.features.read(ref, o))).toString()
const collect = async (list: AsyncIterable<RemoteItem[]>) => { const out: RemoteItem[] = []; for await (const items of list) out.push(...items); return out }

describe.skipIf(!azuriteInstalled)('Azurite', () => {
  let server: Azurite, versioned: Azurite, s: Session, v: Session
  /** Plain REST access for preparing states that the session cannot create. */
  let raw: AzureClient

  beforeAll(async () => {
    [server, versioned] = await Promise.all([startAzurite(), startAzurite({ versioning: true })])
    s = (await connect(server)).session
    v = (await connect(versioned)).session
    // Azurite closes connections that were idle for some seconds.
    raw = new AzureClient(createTestContext({ options: { 'connection.retry': '2' } }), { account: ACCOUNT, blob: `http://127.0.0.1:${server.port}/${ACCOUNT}` }, { kind: 'key', account: ACCOUNT, key: Buffer.from(KEY, 'base64') })
    await s.features.mkdir!(folder('/data'))
    await v.features.mkdir!(folder('/data'))
  })
  afterAll(async () => { raw?.close(); await s?.close(); await v?.close(); await server?.stop(); await versioned?.stop() })

  describe('login', () => {
    it('asks again after a wrong key and reports access keys that are none', async () => {
      const wrong = { username: ACCOUNT, password: Buffer.from('wrong').toString('base64') }
      const { context, session } = await connect(server, { credentials: wrong, answers: [{ username: ACCOUNT, password: 'not a key!' }, { username: ACCOUNT, password: KEY }] })
      expect(context.prompts).toHaveLength(2)
      expect(context.prompts[1]!.reason).toMatch(/neither an access key nor/)
      expect(context.saved).toEqual([{ username: ACCOUNT, password: KEY }])
      await session.close()
      await expect(session.connected).toBe(false)
    })
    it('keeps keys and signatures out of the transcript', async () => {
      const { context, session } = await connect(server)
      await put(session, '/data/secret.txt', 'x')
      await session.features.copy!.run(file('/data/secret.txt'), file('/data/secret2.txt'))
      const log = context.lines.map(l => l.line).join('\n')
      expect(log).toMatch(/PUT \/devstoreaccount1\/data\/secret.txt/)
      expect(log).not.toMatch(/SharedKey|sig=(?!\*)/)
      expect(log).not.toContain(KEY)
      await session.close()
    })
    it('logs in with an account SAS', async () => {
      const fields = { sp: 'rwdlacup', ss: 'b', srt: 'sco', st: '', se: sasTime(Date.now() + 3_600_000), sip: '', spr: 'https,http', sv: '2023-11-03', ses: '' }
      // String-to-sign of account signatures, version 2020-12-06 and later.
      const sig = hmac(Buffer.from(KEY, 'base64'), [ACCOUNT, ...Object.values(fields), ''].join('\n'))
      const token = '?' + new URLSearchParams({ sv: fields.sv, ss: fields.ss, srt: fields.srt, sp: fields.sp, se: fields.se, spr: fields.spr, sig })
      const { session, context } = await connect(server, { credentials: { password: token } })
      expect((await listAll(session, folder('/'))).map(i => i.name)).toContain('data')
      await session.features.mkdir!(folder('/by-sas'))
      await put(session, '/by-sas/a b+c.txt', 'signed')
      await session.features.copy!.run(file('/by-sas/a b+c.txt'), file('/by-sas/copy.txt'))
      expect(await text(session, file('/by-sas/copy.txt'))).toBe('signed')
      await session.features.delete!.run([file('/by-sas/a b+c.txt'), file('/by-sas/copy.txt')])
      expect(await listAll(session, folder('/by-sas'))).toEqual([])
      expect(context.lines.map(l => l.line).join('\n')).not.toContain(encodeURIComponent(sig))
      await session.close()
    })
    it('logs in with a service SAS for one container', async () => {
      const sas = (permissions: string) => serviceSas(Buffer.from(KEY, 'base64'), { account: ACCOUNT, container: 'data', permissions, expires: Date.now() + 3_600_000, https: false })
      await put(s, '/data/one.txt', 'one')
      const reader = (await connect(server, { credentials: { password: sas('rl') }, host: { defaultPath: '/data' } })).session
      expect(await listAll(reader, folder('/'))).toMatchObject([{ name: 'data', type: 'volume' }])
      // Uploads look at the parent folder first.
      expect(await reader.features.stat(volume('data'))).toMatchObject({ name: 'data', type: 'volume' })
      await expect(reader.features.stat(volume('other'))).rejects.toMatchObject({ name: 'BackendError' })
      expect((await listAll(reader, folder('/data'))).map(i => i.name)).toContain('one.txt')
      expect(await text(reader, file('/data/one.txt'))).toBe('one')
      expect(reader.features).not.toHaveProperty('write')
      expect(reader.features).not.toHaveProperty('delete')
      await reader.close()
      const writer = (await connect(server, { credentials: { password: sas('cw') }, host: { defaultPath: '/data' } })).session
      await put(writer, '/data/blind.txt', 'written without reading')
      const upload = await writer.features.multipart!.create(file('/data/blind.bin'), { size: 3 })
      const part = await writer.features.multipart!.uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 3 })
      await writer.features.multipart!.complete(upload, [part])
      expect(await text(s, file('/data/blind.bin'))).toBe('abc')
      await writer.close()
    })
    it('rejects expired and forged signatures', async () => {
      const expired = serviceSas(Buffer.from(KEY, 'base64'), { account: ACCOUNT, container: 'data', permissions: 'r', expires: Date.now() - 1000, https: false })
      await expect(connect(server, { credentials: { password: expired } })).rejects.toMatchObject({ code: 'login-canceled' })
      const forged = serviceSas(Buffer.from('other key'), { account: ACCOUNT, container: 'data', permissions: 'rl', expires: Date.now() + 60_000, https: false })
      await expect(connect(server, { credentials: { password: forged }, host: { defaultPath: '/data' } })).rejects.toMatchObject({ code: 'login-canceled' })
    })
    it('reads public containers anonymously', async () => {
      await s.features.mkdir!(folder('/public'))
      await s.features.acl!.set(volume('public'), { entries: [{ kind: 'group', identifier: 'Everyone', role: 'LIST' }] })
      await put(s, '/public/folder/open.txt', 'open')
      const { session } = await connect(server, { credentials: { anonymous: true }, host: { defaultPath: '/public' } })
      expect(await listAll(session, folder('/public'))).toMatchObject([{ name: 'folder', type: 'directory' }])
      expect(await text(session, file('/public/folder/open.txt'))).toBe('open')
      expect(session.features).not.toHaveProperty('write')
      expect(await listAll(session, folder('/'))).toMatchObject([{ name: 'public' }])
      await session.close()
      const nowhere = (await connect(server, { credentials: { anonymous: true } })).session
      await expect(listAll(nowhere, folder('/'))).rejects.toMatchObject({ code: 'access-denied' })
      await nowhere.close()
    })
  })

  describe('containers', () => {
    it('creates, describes and deletes them', async () => {
      const made = await s.features.mkdir!(folder('/new-container'))
      expect(made).toMatchObject({ path: '/new-container', type: 'volume' })
      await expect(s.features.mkdir!(folder('/new-container'))).rejects.toMatchObject({ code: 'conflict' })
      await s.features.metadata!.set(made, { Department: 'IT', cost_center1: '7' })
      expect(await s.features.metadata!.get(made)).toEqual({ Department: 'IT', cost_center1: '7' })
      await put(s, '/new-container/x/y.txt', 'y')
      await s.features.delete!.run([made])
      expect((await listAll(s, folder('/'))).map(i => i.name)).not.toContain('new-container')
      await expect(s.features.mkdir!(folder('/Bad_Name'))).rejects.toMatchObject({ code: 'invalid-filename' })
    })
    it('changes public access without losing stored access policies', async () => {
      await s.features.mkdir!(folder('/shared'))
      const query = { restype: 'container', comp: 'acl' }
      const policy = '<SignedIdentifiers><SignedIdentifier><Id>reader &amp; co</Id><AccessPolicy><Start>2024-01-01T00:00:00.0000000Z</Start><Expiry>2099-01-01T00:00:00.0000000Z</Expiry><Permission>r</Permission></AccessPolicy></SignedIdentifier></SignedIdentifiers>'
      await raw.send({ method: 'PUT', container: 'shared', query, headers: { 'content-type': 'application/xml' }, body: policy })
      const acl = s.features.acl!
      expect(await acl.get(volume('shared'))).toEqual({ entries: [] })
      await acl.set(volume('shared'), { entries: [{ kind: 'group', identifier: 'Everyone', role: 'READ' }] })
      expect(await acl.get(volume('shared'))).toMatchObject({ entries: [{ role: 'READ' }] })
      const stored = await (await raw.open({ container: 'shared', query })).text()
      expect(stored).toContain('<Id>reader &amp; co</Id>')
      expect(stored).toContain('<Permission>r</Permission>')
      await acl.set(volume('shared'), { entries: [] })
      expect(await acl.get(volume('shared'))).toEqual({ entries: [] })
      await expect(acl.set(file('/shared/x'), { entries: [] })).rejects.toMatchObject({ code: 'unsupported' })
      await expect(acl.set(volume('shared'), { entries: [{ kind: 'user', identifier: 'someone', role: 'READ' }] })).rejects.toMatchObject({ code: 'invalid-argument' })
    })
    it('switches logging of the account', async () => {
      const logging = s.features.logging!
      expect(logging.account).toBe(true)
      await logging.set(volume('data'), { enabled: true })
      expect(await logging.get(volume('data'))).toEqual({ enabled: true, target: '$logs' })
      await logging.set(volume('data'), { enabled: false })
      expect(await logging.get(volume('data'))).toMatchObject({ enabled: false })
    })
  })

  describe('files', () => {
    it('lists more entries than fit on one page', async () => {
      await s.features.mkdir!(folder('/pages'))
      const names = Array.from({ length: 300 }, (_, i) => `f${String(i).padStart(4, '0')}`)
      await Promise.all(names.map(n => put(s, `/pages/many/${n}`, n)))
      const page = await raw.xml({ container: 'pages', query: { restype: 'container', comp: 'list', maxresults: 10 } })
      expect(page.children.find(c => c.name === 'NextMarker')!.text).not.toBe('')
      expect((await listAll(s, folder('/pages/many'))).map(i => i.name)).toEqual(names)
      const deleted: string[] = []
      const refs = names.slice(0, 280).map(n => file(`/pages/many/${n}`))
      await s.features.delete!.run(refs, { onDeleted: i => deleted.push(i.path) })
      expect(deleted).toEqual(refs.map(r => r.path))
      await expect(s.features.delete!.run([file('/pages/many/f0290'), file('/pages/many/gone'), file('/pages/many/f0291')])).rejects.toMatchObject({ code: 'not-found', path: '/pages/many/gone' })
      expect(await listAll(s, folder('/pages/many'))).toHaveLength(18)
      await s.features.delete!.run([folder('/pages/many')])
      await expect(listAll(s, folder('/pages/many'))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('uses batches for deletions', async () => {
      const { session, context } = await connect(server)
      for (const n of ['1', '2', '3']) await put(session, `/data/batch/ü ${n}`, n)
      context.lines.length = 0
      await session.features.delete!.run(['1', '2', '3'].map(n => file(`/data/batch/ü ${n}`)))
      const requests = context.lines.filter(l => l.kind === 'request' && / HTTP\/1.1$/.test(l.line)).map(l => l.line)
      expect(requests).toEqual(['POST /devstoreaccount1/data?restype=container&comp=batch HTTP/1.1'])
      await session.close()
    })
    it('understands both placeholder conventions of folders', async () => {
      const marker = { 'x-ms-blob-type': 'BlockBlob', 'x-ms-meta-hdi_isfolder': 'true' }
      await raw.send({ method: 'PUT', container: 'data', key: 'hadoop/dir', headers: marker })
      await put(s, '/data/hadoop/dir/f.txt', 'f')
      await raw.send({ method: 'PUT', container: 'data', key: 'hadoop/empty', headers: marker })
      await s.features.mkdir!(folder('/data/hadoop/slash'))
      const items = await listAll(s, folder('/data/hadoop'))
      expect(items.map(i => [i.name, i.type])).toEqual([['dir', 'directory'], ['empty', 'directory'], ['slash', 'directory']])
      expect(await listAll(s, folder('/data/hadoop/empty'))).toEqual([])
      expect((await s.features.stat(file('/data/hadoop/empty'))).type).toBe('directory')
      await s.features.delete!.run([folder('/data/hadoop/dir'), folder('/data/hadoop/empty'), folder('/data/hadoop/slash')])
      await expect(listAll(s, folder('/data/hadoop'))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('stores metadata, content headers and dates', async () => {
      const modified = Date.UTC(2021, 5, 6, 7, 8, 9)
      const result = await put(s, '/data/meta.html', '<p>', { modified, metadata: { 'Cache-Control': 'max-age=60', Author: 'Me  &  you', a1: '1', a_: '2', aB: '3' } })
      expect(result.attributes).toMatchObject({ size: 3, modified, contentType: 'text/html', checksum: { algorithm: 'md5', hash: md5(Buffer.from('<p>')) } })
      const item = await s.features.stat(file('/data/meta.html'))
      expect(item.attributes).toMatchObject({ modified, contentType: 'text/html', checksum: result.attributes.checksum, metadata: { Author: 'Me  &  you' } })
      const metadata = await s.features.metadata!.get(item)
      expect(metadata).toMatchObject({ 'Cache-Control': 'max-age=60', 'Content-Type': 'text/html', Author: 'Me  &  you', a1: '1', a_: '2', aB: '3' })
      await s.features.metadata!.set(item, { ...metadata, 'Content-Disposition': 'attachment', Author: 'You' })
      const changed = await s.features.stat(item)
      expect(changed.attributes.checksum).toEqual(result.attributes.checksum)
      expect(await s.features.metadata!.get(item)).toMatchObject({ 'Cache-Control': 'max-age=60', 'Content-Disposition': 'attachment', Author: 'You' })
      const listed = (await listAll(s, folder('/data'))).find(i => i.name === 'meta.html')
      expect(listed?.attributes).toMatchObject({ modified, metadata: { Author: 'You' } })
      await expect(s.features.metadata!.set(item, { 'my-name': 'x' })).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(s.features.metadata!.set(item, { name: 'ü' })).rejects.toMatchObject({ code: 'invalid-argument' })
    })
    it('shows names with empty segments, and moves folders with them', async () => {
      for (const n of ['odd//deep', 'odd/plain', 'odd/file/']) await raw.send({ method: 'PUT', container: 'data', key: n, headers: { 'x-ms-blob-type': 'BlockBlob' }, body: Buffer.from(n) })
      const list = async (path: string) => (await listAll(s, folder(path))).map(i => [i.name, i.type]).sort()
      expect(await list('/data/odd')).toEqual([['file', 'directory'], ['plain', 'file'], ['∅', 'directory']])
      expect(await list('/data/odd/∅')).toEqual([['deep', 'file']])
      expect(await list('/data/odd/file')).toEqual([['∅', 'file']])
      expect(await text(s, file('/data/odd/∅/deep'))).toBe('odd//deep')
      expect(await text(s, file('/data/odd/file/∅'))).toBe('odd/file/')
      await s.features.copy!.run(file('/data/odd/∅/deep'), file('/data/even/deep'))
      expect(await text(s, file('/data/even/deep'))).toBe('odd//deep')
      await s.features.delete!.run([file('/data/odd/∅/deep')])
      expect(await list('/data/odd')).toEqual([['file', 'directory'], ['plain', 'file']])
    })
    it('does not append when the source ends early', async () => {
      await put(s, '/data/grow.txt', 'abc')
      for (const data of ['d', 'defgh']) await expect(s.features.write!(file('/data/grow.txt'), bufferStream(data), { append: true, offset: 3, size: 3 })).rejects.toMatchObject({ code: 'invalid-argument' })
      expect(await text(s, file('/data/grow.txt'))).toBe('abc')
    })
    it('applies default metadata', async () => {
      const { session } = await connect(server, { options: { 'azure.metadata.default': 'Cache-Control=public,max-age=86400 Creator=UploadDuck' } })
      await put(session, '/data/defaults.txt', 'x', { metadata: { creator: 'Somebody' } })
      expect(await session.features.metadata!.get(file('/data/defaults.txt'))).toMatchObject({ 'Cache-Control': 'public,max-age=86400', creator: 'Somebody' })
      await session.close()
    })
    it('has the server verify checksums', async () => {
      const wrong = { algorithm: 'md5' as const, hash: md5(Buffer.from('other')) }
      await expect(put(s, '/data/damaged.txt', 'data', { checksum: wrong })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      await expect(s.features.stat(file('/data/damaged.txt'))).rejects.toMatchObject({ code: 'not-found' })
      const mp = s.features.multipart!
      const upload = await mp.create(file('/data/damaged.bin'), {})
      await expect(mp.uploadPart(upload, 1, bufferStream('data'), { offset: 0, size: 4, checksum: wrong })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    })
    it('rejects sources of the wrong length', async () => {
      await expect(s.features.write!(file('/data/short'), bufferStream('abc'), { size: 5 })).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(s.features.write!(file('/data/long'), bufferStream('abcdef'), { size: 5 })).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(s.features.write!(file('/data/nonempty'), bufferStream('a'), { size: 0 })).rejects.toMatchObject({ code: 'invalid-argument' })
      for (const n of ['short', 'long', 'nonempty']) await expect(s.features.stat(file(`/data/${n}`))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('reads at and behind the end', async () => {
      await put(s, '/data/end.txt', '12345')
      expect(await text(s, file('/data/end.txt'), { offset: 5 })).toBe('')
      expect(await text(s, file('/data/end.txt'), { offset: 3, length: 100 })).toBe('45')
      await expect(s.features.read(file('/data/end.txt'), { offset: 6 })).rejects.toMatchObject({ code: 'invalid-argument' })
      await put(s, '/data/zero.txt', '')
      expect(await text(s, file('/data/zero.txt'), { offset: 0, length: 10 })).toBe('')
    })
    it('writes files of unknown size in blocks', async () => {
      const data = randomBytes(18 * MIB + 12_345)
      const { ref, attributes } = await s.features.write!(file('/data/unknown.bin'), stream(data), {})
      expect(attributes).toMatchObject({ size: data.length, checksum: { algorithm: 'md5', hash: md5(data) } })
      const blocks = await raw.xml({ container: 'data', key: 'unknown.bin', query: { comp: 'blocklist' } })
      expect(blocks.children.find(c => c.name === 'CommittedBlocks')!.children).toHaveLength(3)
      expect(md5(await readAll(await s.features.read(ref)))).toBe(md5(data))
      expect((await s.features.stat(ref)).attributes.checksum).toEqual({ algorithm: 'md5', hash: md5(data) })
      await s.features.write!(file('/data/unknown.txt'), stream(Buffer.from('small')), {})
      expect(await text(s, file('/data/unknown.txt'))).toBe('small')
    })
    it('stages large files in blocks without holding them in memory', async () => {
      const chunk = randomBytes(MIB), count = 300, hash = createHash('md5')
      let peak = 0
      const source = Readable.from((function* () { for (let i = 0; i < count; i++) { hash.update(chunk); peak = Math.max(peak, process.memoryUsage().arrayBuffers); yield chunk } })(), { objectMode: false })
      const before = process.memoryUsage().arrayBuffers
      const { attributes } = await s.features.write!(file('/data/large.bin'), source, { size: count * MIB })
      expect(attributes).toMatchObject({ size: count * MIB, checksum: { hash: hash.digest('hex') } })
      expect(peak - before).toBeLessThan(200 * MIB)
      expect((await s.features.stat(file('/data/large.bin'))).attributes).toMatchObject({ size: count * MIB, checksum: attributes.checksum })
      await s.features.delete!.run([file('/data/large.bin')])
    }, 60_000)
    it('stops transfers that are canceled', async () => {
      const abort = new AbortController()
      let produced = 0
      const endless = Readable.from((async function* () { for (;;) { yield randomBytes(256 * 1024); if (++produced === 50) abort.abort(); await new Promise(r => setImmediate(r)) } })(), { objectMode: false })
      await expect(s.features.write!(file('/data/endless.bin'), endless, { signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(endless.destroyed).toBe(true)
      await expect(s.features.stat(file('/data/endless.bin'))).rejects.toMatchObject({ code: 'not-found' })
      await put(s, '/data/big.bin', randomBytes(20 * MIB))
      const reading = new AbortController()
      const source = await s.features.read(file('/data/big.bin'), { signal: reading.signal })
      const consume = async () => { for await (const _ of source) reading.abort() }
      await expect(consume()).rejects.toMatchObject({ code: 'canceled' })
    })
    it('reports failures of the source', async () => {
      const broken = () => Readable.from((async function* () { yield Buffer.alloc(100); throw new Error('disk error') })(), { objectMode: false })
      await expect(s.features.write!(file('/data/broken'), broken(), { size: 1000 })).rejects.toMatchObject({ name: 'BackendError', message: 'disk error' })
      await expect(s.features.write!(file('/data/broken'), broken(), {})).rejects.toThrow('disk error')
      await expect(s.features.stat(file('/data/broken'))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('continues files', async () => {
      await put(s, '/data/resume.txt', 'hello ', { metadata: { Kept: 'yes', 'Content-Language': 'en' } })
      await s.features.write!(file('/data/resume.txt'), bufferStream('wide '), { append: true, offset: 6, size: 5 })
      await s.features.write!(file('/data/resume.txt'), bufferStream('world'), { append: true, offset: 11, size: 5 })
      expect(await text(s, file('/data/resume.txt'))).toBe('hello wide world')
      expect(await s.features.metadata!.get(file('/data/resume.txt'))).toMatchObject({ Kept: 'yes', 'Content-Language': 'en', 'Content-Type': 'text/plain' })
      await expect(s.features.write!(file('/data/resume.txt'), bufferStream('x'), { append: true, offset: 3, size: 1 })).rejects.toMatchObject({ code: 'conflict' })
    })
    it('does not continue a file that was replaced meanwhile', async () => {
      const target = file('/data/moving.txt')
      await put(s, target.path, 'first ')
      const source = Readable.from((async function* () { await put(s, target.path, 'other '); yield Buffer.from('end') })(), { objectMode: false })
      await expect(s.features.write!(target, source, { append: true, offset: 6, size: 3 })).rejects.toMatchObject({ code: 'conflict' })
      expect(await text(s, target)).toBe('other ')
    })
    it('notices data behind the announced end', async () => {
      const chunk = Buffer.alloc(MIB), longer = () => Readable.from((function* () { for (let i = 0; i < 265; i++) yield chunk })(), { objectMode: false })
      await expect(s.features.write!(file('/data/longer.bin'), longer(), { size: 264 * MIB })).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('more data') })
      await expect(s.features.stat(file('/data/longer.bin'))).rejects.toMatchObject({ code: 'not-found' })
    }, 60_000)
    it('does not replace a file with a new empty one', async () => {
      await put(s, '/data/taken.txt', 'content')
      await expect(s.features.touch!(file('/data/taken.txt'))).rejects.toMatchObject({ code: 'conflict' })
      expect(await text(s, file('/data/taken.txt'))).toBe('content')
    })
    it('stores what it can of metadata from other servers', async () => {
      await put(s, '/data/foreign-meta.txt', 'x', { metadata: { 'my-name': 'a', '1st': 'b', Title: 'Zürich', hdi_isfolder: 'true', 'Cache-Control': 'no-store' } })
      expect((await s.features.stat(file('/data/foreign-meta.txt'))).type).toBe('file')
      expect(await s.features.metadata!.get(file('/data/foreign-meta.txt'))).toMatchObject({ my_name: 'a', _1st: 'b', Title: 'Z%C3%BCrich', 'Cache-Control': 'no-store' })
    })
    it('keeps index tags when copying', async () => {
      await put(s, '/data/tagged.txt', 'x')
      await raw.send({ method: 'PUT', container: 'data', key: 'tagged.txt', query: { comp: 'tags' }, headers: { 'content-type': 'application/xml' }, body: '<?xml version="1.0" encoding="utf-8"?><Tags><TagSet><Tag><Key>state</Key><Value>a + b</Value></Tag></TagSet></Tags>' })
      await s.features.copy!.run(file('/data/tagged.txt'), file('/data/tagged2.txt'))
      const tags = await (await raw.open({ container: 'data', key: 'tagged2.txt', query: { comp: 'tags' } })).text()
      expect(tags).toContain('<Value>a + b</Value>')
    })
    it('refuses to copy a file onto itself', async () => {
      await put(s, '/data/self.txt', 'x')
      await expect(s.features.copy!.run(file('/data/self.txt'), file('/data/self.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
      expect(await text(s, file('/data/self.txt'))).toBe('x')
    })
    it('stores append blobs and continues them', async () => {
      const { session } = await connect(server, { options: { 'azure.upload.blobtype': 'APPEND_BLOB' } })
      expect(session.features.multipart).toBeUndefined()
      const data = randomBytes(9 * MIB)
      const { attributes } = await session.features.write!(file('/data/append.bin'), stream(data.subarray(0, 5 * MIB)), { size: 5 * MIB, metadata: { a: 'b' }, storageClass: 'Cool' })
      expect(attributes.size).toBe(5 * MIB)
      await session.features.write!(file('/data/append.bin'), stream(data.subarray(5 * MIB)), { append: true, offset: 5 * MIB, size: 4 * MIB })
      const item = await session.features.stat(file('/data/append.bin'))
      expect(item.attributes).toMatchObject({ size: data.length, metadata: { a: 'b' }, custom: { 'azure.blobType': 'AppendBlob' } })
      expect(md5(await readAll(await session.features.read(item)))).toBe(md5(data))
      // Asynchronous copy: the synchronous one only takes block blobs.
      await session.features.copy!.run(item, file('/data/append-copy.bin'))
      expect((await session.features.stat(file('/data/append-copy.bin'))).attributes.custom).toMatchObject({ 'azure.blobType': 'AppendBlob' })
      await session.close()
      // Parts replace an append blob.
      const mp = s.features.multipart!
      const upload = await mp.create(file('/data/append.bin'), {})
      await mp.complete(upload, [await mp.uploadPart(upload, 1, bufferStream('block'), { offset: 0, size: 5 })])
      expect(await text(s, file('/data/append.bin'))).toBe('block')
    })
    it('stores and reads page blobs', async () => {
      const { session } = await connect(server, { options: { 'azure.upload.blobtype': 'PAGE_BLOB' } })
      const data = Buffer.concat([randomBytes(4 * MIB), Buffer.alloc(4 * MIB), randomBytes(1024)])
      await session.features.write!(file('/data/disk.vhd'), stream(data), { size: data.length })
      const item = await session.features.stat(file('/data/disk.vhd'))
      expect(item.attributes).toMatchObject({ size: data.length, custom: { 'azure.blobType': 'PageBlob' } })
      expect(md5(await readAll(await session.features.read(item)))).toBe(md5(data))
      expect((await readAll(await session.features.read(item, { offset: 8 * MIB, length: 100 }))).equals(data.subarray(8 * MIB, 8 * MIB + 100))).toBe(true)
      await expect(put(session, '/data/uneven.vhd', 'x')).rejects.toMatchObject({ code: 'invalid-argument' })
      await session.close()
    })
    it('refuses to copy over existing files unless told to', async () => {
      await put(s, '/data/c1', 'one', { metadata: { m: '1' }, storageClass: 'Cool' }); await put(s, '/data/c2', 'two')
      const { run } = s.features.copy!
      await expect(run(file('/data/c1'), file('/data/c2'))).rejects.toMatchObject({ code: 'conflict' })
      expect(await text(s, file('/data/c2'))).toBe('two')
      const copied = await run(file('/data/c1'), file('/data/c2'), { overwrite: true })
      expect(copied.attributes).toMatchObject({ metadata: { m: '1' }, storageClass: 'Cool' })
      expect(await text(s, file('/data/c2'))).toBe('one')
      await expect(run(file('/data/missing'), file('/data/c3'))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('changes tiers and restores from the archive', async () => {
      await put(s, '/data/tier.txt', 'cold')
      const { storageClass, restore } = s.features
      expect(await storageClass!.get(file('/data/tier.txt'))).toBe('Hot')
      await storageClass!.set(file('/data/tier.txt'), 'Archive')
      const archived = await s.features.stat(file('/data/tier.txt'))
      expect(archived.attributes.storageClass).toBe('Archive')
      expect(restore!.supported(archived)).toBe(true)
      await expect(s.features.read(archived)).rejects.toMatchObject({ code: 'access-denied', message: expect.stringMatching(/Restore it first/) })
      await restore!.restore(archived, 1)
      const restored = await s.features.stat(archived)
      expect(restore!.supported(restored)).toBe(false)
      expect(await text(s, restored)).toBe('cold')
    })
  })

  describe('multipart uploads', () => {
    it('resume with what the server has', async () => {
      const mp = s.features.multipart!
      const target = file('/data/resumed.bin')
      const data = randomBytes(3 * MIB + 77)
      const sizes = [MIB + 5, MIB, MIB + 72]
      const offsets = [0, MIB + 5, 2 * MIB + 5]
      const part = (n: number) => data.subarray(offsets[n - 1], offsets[n - 1]! + sizes[n - 1]!)
      const upload = await mp.create(target, { size: data.length, metadata: { Tag: 'T' }, contentType: 'text/x-test', checksum: { algorithm: 'md5', hash: md5(data) } })
      for (const n of [3, 1]) await mp.uploadPart(upload, n, stream(part(n)), { offset: offsets[n - 1]!, size: sizes[n - 1]! })
      expect((await listAll(s, folder('/data'))).map(i => i.name)).not.toContain('resumed.bin')
      expect((await collect(s.features.list(folder('/data'), { versions: true }))).find(i => i.name === 'resumed.bin')?.attributes.incompleteUpload).toBe(true)
      // A new session, as after a restart of the application.
      const other = (await connect(server)).session.features.multipart!
      const done = await other.listParts!(upload)
      expect(done.map(p => [p.number, p.size])).toEqual([[1, sizes[0]], [3, sizes[2]]])
      done.push(await other.uploadPart(upload, 2, stream(part(2)), { offset: offsets[1]!, size: sizes[1]! }))
      const { attributes } = await other.complete(structuredClone(upload), done)
      // The answer to the last request has the checksum of the block list, which is not that of the file.
      expect(attributes).toMatchObject({ size: data.length, checksum: { algorithm: 'md5', hash: md5(data) } })
      // Committing again must not harm when the first answer was lost.
      await other.complete(upload, done)
      const item = await s.features.stat(target)
      expect(item.attributes).toMatchObject({ contentType: 'text/x-test', metadata: { Tag: 'T' }, checksum: { hash: md5(data) } })
      expect(md5(await readAll(await s.features.read(item)))).toBe(md5(data))
      expect(await other.listParts!(upload)).toEqual([])
    })
    it('abort without touching committed files', async () => {
      const mp = s.features.multipart!
      const fresh = await mp.create(file('/data/aborted.bin'), {})
      await mp.uploadPart(fresh, 1, bufferStream('abc'), { offset: 0, size: 3 })
      await mp.abort(fresh)
      expect(await mp.listParts!(fresh)).toEqual([])
      expect((await collect(s.features.list(folder('/data'), { versions: true }))).map(i => i.name)).not.toContain('aborted.bin')
      await put(s, '/data/kept.bin', 'kept')
      const second = await mp.create(file('/data/kept.bin'), {})
      await mp.uploadPart(second, 1, bufferStream('abc'), { offset: 0, size: 3 })
      await mp.abort(second)
      expect(await text(s, file('/data/kept.bin'))).toBe('kept')
    })
    it('replaces append blobs only when the new file is complete', async () => {
      const appending = (await connect(server, { options: { 'azure.upload.blobtype': 'APPEND_BLOB' } })).session
      const mp = s.features.multipart!, target = file('/data/logs/app.log')
      await put(appending, target.path, 'precious log')
      const failed = await mp.create(target, {})
      await mp.uploadPart(failed, 1, bufferStream('new'), { offset: 0, size: 3 })
      expect(await text(s, target)).toBe('precious log')
      await mp.abort(failed)
      const broken = Readable.from((async function* () { yield randomBytes(9 * MIB); throw new Error('disk error') })(), { objectMode: false })
      await expect(s.features.write!(target, broken, {})).rejects.toThrow('disk error')
      expect(await text(s, target)).toBe('precious log')
      const data = randomBytes(9 * MIB)
      const { attributes } = await s.features.write!(target, stream(data), {})
      expect(attributes.checksum?.hash).toBe(md5(data))
      expect((await s.features.stat(target)).attributes).toMatchObject({ size: data.length, custom: { 'azure.blobType': 'BlockBlob' } })
      expect(md5(await readAll(await s.features.read(target)))).toBe(md5(data))
      expect((await collect(s.features.list(folder('/data/logs'), { versions: true }))).map(i => i.name)).toEqual(['app.log'])
      await appending.close()
    })
    it('tells when only the temporary copy is left over', async () => {
      const sas = serviceSas(Buffer.from(KEY, 'base64'), { account: ACCOUNT, container: 'data', permissions: 'rcw', expires: Date.now() + 3_600_000, https: false })
      const { session } = await connect(server, { credentials: { password: sas }, host: { defaultPath: '/data' } })
      await raw.send({ method: 'PUT', container: 'data', key: 'left/x.log', headers: { 'x-ms-blob-type': 'AppendBlob' } })
      const mp = session.features.multipart!, upload = await mp.create(file('/data/left/x.log'), {})
      const part = await mp.uploadPart(upload, 1, bufferStream('new'), { offset: 0, size: 3 })
      await expect(mp.complete(upload, [part])).rejects.toMatchObject({ code: 'access-denied', message: expect.stringMatching(/upload is complete, but its temporary copy left\/\.ud\w+ could not be deleted/) })
      expect(await text(s, file('/data/left/x.log'))).toBe('new')
      await session.close()
    })
    it('replaces a file for which another program has staged blocks', async () => {
      await put(s, '/data/shared.bin', 'old')
      await raw.send({ method: 'PUT', container: 'data', key: 'shared.bin', query: { comp: 'block', blockid: Buffer.from('0001').toString('base64') }, body: Buffer.from('x') })
      const mp = s.features.multipart!
      const upload = await mp.create(file('/data/shared.bin'), { contentType: 'text/x-mine', metadata: { By: 'me' } })
      const parts = [await mp.uploadPart(upload, 1, bufferStream('mine'), { offset: 0, size: 4 })]
      expect(await text(s, file('/data/shared.bin'))).toBe('old')
      await mp.complete(upload, parts)
      expect(await text(s, file('/data/shared.bin'))).toBe('mine')
      expect((await s.features.stat(file('/data/shared.bin'))).attributes).toMatchObject({ contentType: 'text/x-mine', metadata: { By: 'me' } })
    })
    it('tells that parts are gone when another upload was faster', async () => {
      const mp = s.features.multipart!, target = file('/data/race.bin')
      const slow = await mp.create(target, {}), fast = await mp.create(target, {})
      const part = await mp.uploadPart(slow, 1, bufferStream('slow'), { offset: 0, size: 4 })
      await mp.complete(fast, [await mp.uploadPart(fast, 1, bufferStream('fast'), { offset: 0, size: 4 })])
      await expect(mp.complete(slow, [part])).rejects.toMatchObject({ code: 'not-found', message: expect.stringContaining('another upload') })
      await mp.abort(slow)
      expect(await text(s, target)).toBe('fast')
    })
    it('starts files over that only have blocks of other programs', async () => {
      await raw.send({ method: 'PUT', container: 'data', key: 'foreign.bin', query: { comp: 'block', blockid: Buffer.from('0001').toString('base64') }, body: Buffer.from('x') })
      const mp = s.features.multipart!
      const upload = await mp.create(file('/data/foreign.bin'), {})
      const stored = await mp.complete(upload, [await mp.uploadPart(upload, 1, bufferStream('mine'), { offset: 0, size: 4 })])
      expect(stored.attributes.checksum).toBeUndefined()
      expect(await text(s, file('/data/foreign.bin'))).toBe('mine')
    })
    it('stay within the limits of the service', () => {
      const mp = s.features.multipart!
      for (const size of [1, 100 * MIB, 1024 ** 4, 190 * 1024 ** 4]) {
        expect(Math.ceil(size / mp.partSize(size))).toBeLessThanOrEqual(50_000)
        expect(mp.partSize(size)).toBeLessThanOrEqual(4000 * MIB)
      }
      expect(Buffer.from(blockId(newUploadId(), 50_000), 'base64')).toHaveLength(36)
    })
  })

  describe('versions', () => {
    it('lists, reads, reverts and deletes previous versions', async () => {
      const { versioning } = v.features
      const target = file('/data/v.txt')
      const first = await put(v, target.path, 'first', { metadata: { n: '1' } })
      expect(first.ref.versionId).toBeTruthy()
      expect(await v.features.stat(first.ref)).not.toHaveProperty('versionId')
      await put(v, target.path, 'second')
      await put(v, target.path, 'third')
      await put(v, '/data/v.txt.other', 'unrelated')
      const versions = await versioning!.versions(target)
      expect(await Promise.all(versions.map(i => text(v, i)))).toEqual(['second', 'first'])
      expect(versions[1]).toMatchObject({ versionId: first.ref.versionId, attributes: { previousVersion: true, size: 5 } })
      expect((await v.features.stat(versions[1]!)).attributes.metadata).toEqual({ n: '1' })
      const all = await collect(v.features.list(folder('/data'), { versions: true }))
      expect(all.filter(i => i.name === 'v.txt')).toHaveLength(3)
      await versioning!.revert!(versions[1]!)
      expect(await text(v, target)).toBe('first')
      expect(await versioning!.versions(target)).toHaveLength(3)
      await expect(v.features.timestamps!.set(versions[0]!, { modified: 0 })).rejects.toMatchObject({ code: 'unsupported' })
      await v.features.delete!.run([versions[0]!])
      expect((await versioning!.versions(target)).map(i => i.versionId)).not.toContain(versions[0]!.versionId)
      // Deleting the file keeps its versions, and the last one brings it back.
      await v.features.delete!.run([target])
      await expect(v.features.stat(target)).rejects.toMatchObject({ code: 'not-found' })
      const [latest] = await versioning!.versions(target)
      await versioning!.revert!(latest!)
      expect(await text(v, target)).toBe('first')
    })
    it('changes and deletes the version that an upload returned', async () => {
      const { ref } = await put(v, '/data/current.txt', 'x')
      await v.features.timestamps!.set(ref, { modified: 86_400_000 })
      expect((await v.features.stat(file('/data/current.txt'))).attributes.modified).toBe(86_400_000)
      const last = (await put(v, '/data/current.txt', 'y')).ref
      await v.features.delete!.run([last])
      await expect(v.features.stat(file('/data/current.txt'))).rejects.toMatchObject({ code: 'not-found' })
      expect((await v.features.versioning!.versions(file('/data/current.txt'))).map(i => i.versionId)).not.toContain(last.versionId)
    })
    it('treats snapshots as versions', async () => {
      const target = file('/data/snap.txt')
      await put(s, target.path, 'before')
      await raw.send({ method: 'PUT', container: 'data', key: 'snap.txt', query: { comp: 'snapshot' } })
      await put(s, target.path, 'after')
      const [snapshot, ...more] = await s.features.versioning!.versions(target)
      expect(more).toEqual([])
      expect(snapshot!.versionId).toMatch(/^snapshot:\d{4}-/)
      expect(await text(s, snapshot!)).toBe('before')
      await s.features.versioning!.revert!(snapshot!)
      expect(await text(s, target)).toBe('before')
      await s.features.delete!.run([snapshot!])
      expect(await s.features.versioning!.versions(target)).toEqual([])
      await raw.send({ method: 'PUT', container: 'data', key: 'snap.txt', query: { comp: 'snapshot' } })
      await s.features.delete!.run([target])
      await expect(s.features.stat(target)).rejects.toMatchObject({ code: 'not-found' })
    })
  })

  describe('signed URLs', () => {
    it('open the file without login until they are tampered with', async () => {
      await put(s, '/data/sign me/ä+b.txt', 'shared')
      const item = await s.features.stat(file('/data/sign me/ä+b.txt'))
      const entries = await s.features.urls!(item)
      expect(entries.map(e => e.kind)).toEqual(['provider', 'signed', 'signed', 'signed', 'signed', 'signed'])
      expect(entries.map(e => e.label)).toContain('Pre-Signed URL (expires in 24 hours)')
      expect((await fetch(entries[0]!.url)).status).not.toBe(200)
      for (const entry of entries.slice(1)) {
        const response = await fetch(entry.url)
        expect([response.status, await response.text()]).toEqual([200, 'shared'])
        expect(parseSas(entry.url)!.expires).toBe(Math.floor(entry.expires! / 1000) * 1000)
      }
      expect((await fetch(entries[1]!.url.replace('ä'.normalize(), 'x').replace('%C3%A4', 'x'))).status).toBe(403)
      expect(await s.features.urls!(await s.features.stat(volume('data')))).toHaveLength(1)
    })
    it('address snapshots', async () => {
      await put(s, '/data/url.txt', 'old')
      await raw.send({ method: 'PUT', container: 'data', key: 'url.txt', query: { comp: 'snapshot' } })
      await put(s, '/data/url.txt', 'new')
      const [snapshot] = await s.features.versioning!.versions(file('/data/url.txt'))
      const [, signed] = await s.features.urls!(snapshot!)
      expect(await (await fetch(signed!.url)).text()).toBe('old')
    })
  })

  describe('Microsoft Entra ID', () => {
    let secure: Azurite
    beforeAll(async () => { secure = await startAzurite({ https: true }) })
    afterAll(async () => { await secure?.stop() })
    const jwt = (lifetime = 3600) => {
      const now = Math.floor(Date.now() / 1000), tenant = 'ab1f708d-50f6-404c-a006-d71b2ac7a606'
      const claims = { aud: 'https://storage.azure.com', iss: `https://sts.windows.net/${tenant}/`, iat: now - 10, nbf: now - 10, exp: now + lifetime, oid: '11059fcc-5514-4800-b5f8-49808b9cfab6', tid: tenant }
      return ['{"alg":"HS256","typ":"JWT"}', JSON.stringify(claims), 'signature'].map(p => Buffer.from(p).toString('base64url')).join('.')
    }
    it('works with files and renews rejected tokens', async () => {
      let refreshed = 0
      const { session, context } = await connect(secure, {
        descriptor: vendor('entra'), tokens: { accessToken: jwt() },
        oauth: { refresh: async () => { refreshed++; return { accessToken: jwt(), expiresAt: Date.now() + 3_600_000 } }, authorize: async () => ({ accessToken: jwt(), expiresAt: Date.now() + 1000 }) },
      })
      expect(refreshed).toBe(1)
      await session.features.mkdir!(folder('/entra'))
      await put(session, '/entra/a.txt', 'token'); await put(session, '/entra/b.txt', 'token')
      await session.features.copy!.run(file('/entra/a.txt'), file('/entra/c.txt'))
      expect(await text(session, file('/entra/c.txt'))).toBe('token')
      await session.features.delete!.run([file('/entra/a.txt'), file('/entra/b.txt')])
      expect((await listAll(session, folder('/entra'))).map(i => i.name)).toEqual(['c.txt'])
      expect(context.lines.map(l => l.line).join('\n')).not.toMatch(/eyJ|Bearer ey/)
      await session.close()
    })
    it('signs URLs with a user delegation key', async () => {
      const { session } = await connect(secure, { descriptor: vendor('entra'), tokens: { accessToken: jwt() } })
      await session.features.mkdir!(folder('/delegated'))
      await put(session, '/delegated/file 1.txt', 'by delegation')
      const entries = await session.features.urls!(await session.features.stat(file('/delegated/file 1.txt')))
      expect(entries.map(e => e.kind)).toEqual(['provider', 'signed', 'signed', 'signed'])
      const get = (url: string) => new Promise<[number, string]>((resolve, reject) => https.get(url, { rejectUnauthorized: false }, r => { readAll(r).then(b => resolve([r.statusCode!, b.toString()]), reject) }).once('error', reject))
      for (const entry of entries.slice(1)) expect(await get(entry.url)).toEqual([200, 'by delegation'])
      expect((await get(entries[1]!.url.replace(/sig=(.)/, (_, c) => `sig=${c === 'x' ? 'y' : 'x'}`)))[0]).toBe(403)
      await session.close()
    })
  })
})
