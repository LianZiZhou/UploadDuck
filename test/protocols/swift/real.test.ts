import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { MultipartUpload, Session, UploadedPart } from '../../../src/core/contracts/index.ts'
import { encodePath } from '../../../src/core/util/paths.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { signUrl } from '../../../src/protocols/swift/signed.ts'
import { conformance, file, folder } from '../../support/conformance.ts'
import { python, startSwift } from './real.ts'
import type { RealSwift } from './real.ts'
import { collect, volume } from './support.ts'

const MIB = 1024 ** 2
const md5 = (data: string | Buffer) => createHash('md5').update(data).digest('hex')
const swift = python ? await startSwift({ slo: { minimum_segment_size: 1 }, bulk: { max_failed_deletes: 2 }, constraints: { container_listing_limit: 5, account_listing_limit: 4 } }) : undefined
if (swift) conformance('OpenStack Swift', { root: '/conformance', connect: async () => {
  const { session } = await swift.open()
  await session.features.mkdir!(volume('/conformance')).catch(() => undefined)
  return session
} })

describe.skipIf(!swift)('OpenStack Swift', () => {
  const real = swift as RealSwift
  let s: Session, c = '', n = 0
  beforeAll(async () => { s = (await real.open()).session })
  afterAll(async () => { await s?.close(); await real?.stop() })
  beforeEach(async () => { c = `test${++n}`; await s.features.mkdir!(volume('/' + c)) })
  const put = async (key: string, data: string | Buffer, options = {}) => s.features.write!(file(`/${c}/${key}`), bufferStream(data), { size: Buffer.byteLength(data), ...options })
  const content = async (path: string) => readAll(await s.features.read(file(path)))
  const names = async (path: string) => (await collect(s.features.list(path.lastIndexOf('/') ? folder(path) : volume(path)))).map(i => i.name)
  /** All object names below a container, as the server knows them. */
  const keys = async (container = c) => { const out: string[] = []; for (;;) { const page = (await real.raw('GET', `/${container}?format=json&marker=${encodeURIComponent(out.at(-1) ?? '')}`)).body.toString(); const rows = page ? JSON.parse(page) as { name: string }[] | object : []; if (!Array.isArray(rows) || !rows.length) return out; out.push(...rows.map(r => r.name)) } }
  const segments = () => keys(`.${c}-segments`)
  async function upload(path: string, data: Buffer): Promise<{ upload: MultipartUpload; parts: UploadedPart[] }> {
    const mp = s.features.multipart!, half = Math.ceil(data.length / 2)
    const created = await mp.create(file(path), { size: data.length, contentType: 'video/mp4', metadata: { Title: 'Fílm' } })
    const parts = [await mp.uploadPart(created, 1, bufferStream(data.subarray(0, half)), { offset: 0, size: half }), await mp.uploadPart(created, 2, bufferStream(data.subarray(half)), { offset: half, size: data.length - half })]
    return { upload: created, parts }
  }
  async function large(key: string, data = randomBytes(1000)) { const u = await upload(`/${c}/${key}`, data); await s.features.multipart!.complete(u.upload, u.parts); return { data, ...u } }
  const manifestCopy = (from: string, to: string, container = c) => real.raw('COPY', `/${c}/${encodeURIComponent(from)}?multipart-manifest=get`, { destination: `/${container}/${encodeURIComponent(to)}` })

  describe('large objects', () => {
    it('survive a rename that is repeated after an interruption', async () => {
      const { data } = await large('ö%41 old')
      // The first attempt copied the manifest, but could not delete the old one.
      expect((await manifestCopy('ö%41 old', 'new')).status).toBe(201)
      await s.features.move!.run(file(`/${c}/ö%41 old`), file(`/${c}/new`), { overwrite: true })
      expect(await keys()).toEqual(['new'])
      expect((await content(`/${c}/new`)).equals(data)).toBe(true)
    })
    it('keep segments that another manifest needs, whatever happens to the first one', async () => {
      for (const act of ['delete', 'folder', 'overwrite', 'replace', 'move']) {
        const { data } = await large(`${act}/old`)
        expect((await manifestCopy(`${act}/old`, `new ${act}`)).status).toBe(201)
        if (act === 'delete') await s.features.delete!.run([file(`/${c}/${act}/old`)])
        if (act === 'folder') await s.features.delete!.run([folder(`/${c}/${act}`)])
        if (act === 'overwrite') await put(`${act}/old`, 'small', { exists: true })
        if (act === 'replace') await large(`${act}/old`)
        if (act === 'move') { await put('other', 'x'); await s.features.move!.run(file(`/${c}/other`), file(`/${c}/${act}/old`), { overwrite: true }) }
        expect((await content(`/${c}/new ${act}`)).equals(data), act).toBe(true)
        await s.features.delete!.run([file(`/${c}/new ${act}`)])
        if (act !== 'replace') expect(await segments(), act).toEqual([])
        else await s.features.delete!.run([file(`/${c}/${act}/old`)])
      }
    })
    it('are deleted with their segments when all files that share them go together', async () => {
      await large('a/1'); await manifestCopy('a/1', 'a/2')
      await s.features.delete!.run([folder(`/${c}/a`)])
      expect([await keys(), await segments()]).toEqual([[], []])
      await large('b1'); await manifestCopy('b1', 'b2')
      await s.features.delete!.run([file(`/${c}/b1`), file(`/${c}/b2`)])
      expect([await keys(), await segments()]).toEqual([[], []])
    })
    it('are not destroyed by aborting an upload that has been completed', async () => {
      const { data, upload: done } = await large('f')
      await s.features.multipart!.abort(done)
      expect((await content(`/${c}/f`)).equals(data)).toBe(true)
      const open = await upload(`/${c}/f`, randomBytes(10))
      await s.features.multipart!.abort(open.upload)
      expect(await segments()).toHaveLength(2)
      expect((await content(`/${c}/f`)).equals(data)).toBe(true)
    })
    it('keep their segments when the server gives up deleting before it reaches them', async () => {
      const { data } = await large('z')
      await s.features.mkdir!(volume(`/${c}-closed`))
      for (const n of [1, 2, 3, 4, 5, 6]) await real.raw('PUT', `/${c}-closed/${n}`, {}, 'x')
      for (const name of [c, `.${c}-segments`]) await real.raw('POST', '/' + name, { 'x-container-read': 'test:reader', 'x-container-write': 'test:reader' })
      const reader = (await real.open({ username: 'test:reader', password: 'reading' })).session, deleted: string[] = []
      await expect(reader.features.delete!.run([...[1, 2, 3, 4, 5, 6].map(n => file(`/${c}-closed/${n}`)), file(`/${c}/z`)], { onDeleted: i => deleted.push(i.path) })).rejects.toMatchObject({ name: 'BackendError' })
      await reader.close()
      expect([deleted, await keys()]).toEqual([[], ['z']])
      expect((await content(`/${c}/z`)).equals(data)).toBe(true)
    })
    it('are only completed with all of their parts', async () => {
      const data = randomBytes(1000), { upload: u, parts } = await upload(`/${c}/f`, data)
      await expect(s.features.multipart!.complete(u, parts.slice(0, 1))).rejects.toMatchObject({ name: 'BackendError' })
      await expect(s.features.multipart!.complete(u, parts.slice(1))).rejects.toMatchObject({ name: 'BackendError' })
      expect(await keys()).toEqual([])
      await s.features.multipart!.complete(u, parts)
      expect((await content(`/${c}/f`)).equals(data)).toBe(true)
    })
    it('are read in ranges and listed with size and ETag', async () => {
      const { data, parts } = await large('dir/fílm%20.mp4')
      expect((await readAll(await s.features.read(file(`/${c}/dir/fílm%20.mp4`), { offset: 490, length: 20 }))).equals(data.subarray(490, 510))).toBe(true)
      const etag = md5(parts.map(p => p.etag).join(''))
      const [item] = await collect(s.features.list(folder(`/${c}/dir`)))
      expect(item!.attributes).toMatchObject({ size: 1000, etag })
      expect(item!.attributes.checksum).toBeUndefined()
      expect((await s.features.stat(item!)).attributes).toMatchObject({ size: 1000, etag, contentType: 'video/mp4', metadata: { Title: 'Fílm' }, custom: { 'swift.largeObject': 'static' } })
    })
    it('keep being large objects when their metadata changes', async () => {
      const { data } = await large('f')
      await s.features.metadata!.set(file(`/${c}/f`), { 'Content-Type': 'text/plain', Color: 'grün' })
      expect((await content(`/${c}/f`)).equals(data)).toBe(true)
      expect(await s.features.metadata!.get(file(`/${c}/f`))).toEqual({ 'Content-Type': 'text/plain', Color: 'grün' })
      expect((await s.features.stat(file(`/${c}/f`))).attributes.custom).toEqual({ 'swift.largeObject': 'static' })
    })
    it('can be renamed with their folder, copied and resumed', async () => {
      const { data } = await large('a/f')
      await s.features.copy!.run(folder(`/${c}/a`), folder(`/${c}/b`))
      await s.features.move!.run(folder(`/${c}/a`), folder(`/${c}/ü ?`))
      expect(await keys()).toEqual(['b/f', 'ü ?/f'])
      await s.features.delete!.run([folder(`/${c}/b`)])
      expect((await content(`/${c}/ü ?/f`)).equals(data)).toBe(true)
      const u = await upload(`/${c}/g`, data)
      const [pending] = await s.features.multipart!.pending!(file(`/${c}/g`))
      const listed = await s.features.multipart!.listParts!(pending!)
      expect(listed.map(p => [p.number, p.size, p.etag])).toEqual(u.parts.map(p => [p.number, p.size, p.etag]))
      await s.features.multipart!.complete(pending!, listed)
      expect((await content(`/${c}/g`)).equals(data)).toBe(true)
      expect(await s.features.multipart!.pending!(file(`/${c}/g`))).toEqual([])
    })
  })

  describe('links and manifests that lead nowhere', () => {
    beforeEach(async () => {
      await put('target', 'content', { contentType: 'text/plain' })
      for (const [name, target] of [['link', 'target'], ['loop1', 'loop2'], ['loop2', 'loop1'], ['dangling', 'none']]) await real.raw('PUT', `/${c}/${name}`, { 'x-symlink-target': `${c}/${target}` }, '')
      await real.raw('PUT', `/${c}/dlo`, { 'x-object-manifest': 'nowhere/x' }, '')
    })
    it('do not keep the rest of the container from being listed', async () => {
      const items = await collect(s.features.list(volume('/' + c)))
      expect(items.map(i => [i.name, i.attributes.size])).toEqual([['dangling', 0], ['dlo', 0], ['link', 7], ['loop1', 0], ['loop2', 0], ['target', 7]])
    })
    it('stay links when they are renamed, alone or with their folder', async () => {
      await s.features.move!.run(file(`/${c}/link`), file(`/${c}/d/link`))
      await s.features.move!.run(file(`/${c}/loop1`), file(`/${c}/d/loop`))
      await s.features.move!.run(folder(`/${c}/d`), folder(`/${c}/e`))
      const target = async (name: string) => (await real.raw('HEAD', `/${c}/${name}?symlink=get`)).headers.get('x-symlink-target')
      expect([await target('e/link'), await target('e/loop')]).toEqual([`${c}/target`, `${c}/loop2`])
      expect((await content(`/${c}/e/link`)).toString()).toBe('content')
      await s.features.delete!.run([folder(`/${c}/e`)])
      expect((await content(`/${c}/target`)).toString()).toBe('content')
    })
  })

  describe('metadata', () => {
    it('of files disappears completely', async () => {
      await put('f', 'x', { contentType: 'text/plain', metadata: { 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache', 'Content-Disposition': 'inline', Color: 'red' } })
      await s.features.metadata!.set(file(`/${c}/f`), { 'Content-Type': 'text/plain', 'Cache-Control': 'no-cache' })
      const { headers } = await real.raw('HEAD', `/${c}/f`)
      expect([headers.has('content-encoding'), headers.has('content-disposition'), headers.has('x-object-meta-color'), headers.get('cache-control')]).toEqual([false, false, false, 'no-cache'])
    })
    it('of an account with a quota can be changed by its owner', async () => {
      await real.raw('POST', '', { 'x-account-meta-quota-bytes': '1000000000', 'x-account-meta-old': '1' })
      const current = await s.features.metadata!.get(folder('/'))
      expect(current).toMatchObject({ 'Quota-Bytes': '1000000000', Old: '1' })
      const { Old: _, ...rest } = current
      await s.features.metadata!.set(folder('/'), { ...rest, Book: 'Möby' })
      expect(await s.features.metadata!.get(folder('/'))).toEqual({ ...rest, Book: 'Möby' })
      await real.raw('POST', '', { 'x-remove-account-meta-quota-bytes': 'x', 'x-remove-account-meta-book': 'x' })
    })
  })

  describe('names and pages', () => {
    const odd = ['100%', 'a%2Fb', 'a?b#c&d=e+f', 'dir/ünï/文件 .txt', 'dir/ünï/z', 'dir/x', 'e\u0301', '\u00e9', "quote'\"<>", 'tab\tnew\nline', '\u{1F986}/duck', 'back\\slash', ' leading', 'trailing ', '~', '%25', 'dots../x..', '...']
    it('are listed completely, whatever the page size', async () => {
      for (const name of odd) await put(name, name)
      await s.features.mkdir!(folder(`/${c}/dir/ünï`))
      const top = [...new Set(odd.map(n => n.split('/')[0]!))]
      expect((await names('/' + c)).sort()).toEqual(top.sort())
      expect((await names(`/${c}/dir`)).sort()).toEqual(['x', 'ünï'])
      for (const name of odd) expect((await content(`/${c}/${name}`)).toString()).toBe(name)
      const listed = await collect(s.features.list({ path: '/', type: 'directory' }))
      expect(listed.length).toBeGreaterThan(4)
      expect(new Set(listed.map(i => i.name)).size).toBe(listed.length)
    })
    it('are copied, renamed and deleted one by one and together', async () => {
      for (const name of odd) await put(`from %/${name}`, name)
      await put('from %-neighbour', 'n'); await real.raw('PUT', `/${c}/from%20%25/slash/`, {}, 'data of a name with a slash at the end'); await real.raw('PUT', `/${c}/from%20%25//double`, {}, 'd')
      const before = await keys()
      await s.features.copy!.run(folder(`/${c}/from %`), folder(`/${c}/copy`))
      await s.features.move!.run(folder(`/${c}/from %`), folder(`/${c}/tö`))
      const below = (list: string[], prefix: string) => list.filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)).sort()
      const after = await keys()
      expect(below(after, 'copy/')).toEqual(below(before, 'from %/')); expect(below(after, 'tö/')).toEqual(below(before, 'from %/'))
      expect((await real.raw('GET', `/${c}/${encodeURIComponent('tö')}/slash/`)).body.toString()).toBe('data of a name with a slash at the end')
      await s.features.move!.run(file(`/${c}/tö/100%`), file(`/${c}/tö/a%2Fb`), { overwrite: true })
      expect((await content(`/${c}/tö/a%2Fb`)).toString()).toBe('100%')
      await s.features.delete!.run(['a%2Fb', 'tab\tnew\nline', ' leading', 'trailing '].map(n => file(`/${c}/tö/${n}`)))
      expect(below(await keys(), 'tö/')).toHaveLength(below(before, 'from %/').length - 5)
      await s.features.delete!.run([folder(`/${c}/tö`), folder(`/${c}/copy`)])
      expect(await keys()).toEqual(['from %-neighbour'])
    })
  })

  describe('access', () => {
    it('is granted to other users including the segments of large files', async () => {
      const { data } = await large('f')
      await put('small', 'x')
      const reader = (await real.open({ username: 'test:reader', password: 'reading' })).session
      await expect(reader.features.read(file(`/${c}/small`))).rejects.toMatchObject({ code: 'access-denied' })
      await s.features.acl!.set(volume('/' + c), { entries: [{ kind: 'user', identifier: 'test:reader', role: 'READ' }, { kind: 'group', identifier: '.r:*', role: 'READ' }, { kind: 'other', identifier: '.rlistings', role: 'READ' }] })
      expect((await readAll(await reader.features.read(file(`/${c}/f`)))).equals(data)).toBe(true)
      await expect(reader.features.write!(file(`/${c}/new`), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'access-denied' })
      const anonymous = await fetch(`${real.url}/v1/AUTH_test/${c}/f`)
      expect(Buffer.from(await anonymous.arrayBuffer()).equals(data)).toBe(true)
      await s.features.acl!.set(volume('/' + c), { entries: [{ kind: 'user', identifier: 'test:reader', role: 'WRITE' }] })
      expect((await fetch(`${real.url}/v1/AUTH_test/${c}/f`)).status).toBe(401)
      expect((await real.raw('HEAD', `/.${c}-segments`)).headers.has('x-container-read')).toBe(false)
      expect(await s.features.acl!.get(volume('/' + c))).toEqual({ entries: [{ kind: 'user', identifier: 'test:reader', role: 'WRITE' }] })
      await reader.features.write!(file(`/${c}/new`), bufferStream('x'), { size: 1 })
      await s.features.acl!.set(volume('/' + c), { entries: [] })
      await expect(reader.features.write!(file(`/${c}/new2`), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'access-denied' })
      await reader.close()
    })
    it('goes on with a new token in the middle of an upload', async () => {
      const data = randomBytes(3 * MIB)
      await real.expire()
      await s.features.write!(file(`/${c}/one`), bufferStream(data), { size: data.length })
      const mp = s.features.multipart!, u = await mp.create(file(`/${c}/parts`), { size: data.length }), parts = []
      for (const i of [0, 1, 2]) { await real.expire(); parts.push(await mp.uploadPart(u, i + 1, bufferStream(data.subarray(i * MIB, (i + 1) * MIB)), { offset: i * MIB, size: MIB })) }
      await real.expire()
      await mp.complete(u, parts)
      for (const name of ['one', 'parts']) { await real.expire(); expect((await content(`/${c}/${name}`)).equals(data)).toBe(true) }
    })
    it('is possible with temporary URLs of every digest, for large files, too', async () => {
      const { data } = await large('dir/ä %2F?.bin')
      const [item] = await collect(s.features.list(folder(`/${c}/dir`)))
      const signed = async (session: Session) => (await session.features.urls!(item!)).filter(u => u.kind === 'signed')
      expect(await signed(s)).toEqual([])
      for (const [owner, path] of [['account', ''], ['container', '/' + c]] as const) {
        await real.raw('POST', path, { [`x-${owner}-meta-temp-url-key`]: 'sécret %20'.normalize('NFD').replace(/[^\x20-\x7e]/g, '') })
        const { session } = await real.open()
        const [url] = await signed(session)
        // The key of a container would not open the segments.
        if (owner === 'container') { expect(url).toBeUndefined(); await put('small', 'x'); const [small] = await collect(session.features.list(volume('/' + c))).then(items => items.filter(i => i.name === 'small')); const own = (await session.features.urls!(small!)).find(u => u.kind === 'signed'); expect(await (await fetch(own!.url)).text()).toBe('x'); await session.close(); continue }
        const response = await fetch(url!.url)
        expect([response.status, Buffer.from(await response.arrayBuffer()).equals(data)], owner).toEqual([200, true])
        expect((await fetch(url!.url, { method: 'DELETE' })).status).toBe(401)
        expect((await fetch(url!.url.replace(/temp_url_expires=\d/, 'temp_url_expires=9'))).status).toBe(401)
        await session.close()
        await real.raw('POST', path, { [`x-remove-${owner}-meta-temp-url-key`]: 'x' })
      }
      const path = `/v1/AUTH_test/${c}/dir/ä %2F?.bin`, expires = Math.floor(Date.now() / 1000) + 60
      await real.raw('POST', '', { 'x-account-meta-temp-url-key': 'k' })
      for (const digest of ['sha256', 'sha512'] as const) {
        const url = signUrl(real.url + encodePath(path), { method: 'GET', expires, key: 'k', digest })
        expect((await fetch(url)).status, digest).toBe(200)
      }
      await real.raw('POST', '', { 'x-remove-account-meta-temp-url-key': 'x' })
    })
    it('ends at the quota of a container', async () => {
      await s.features.metadata!.set(volume('/' + c), { 'Quota-Bytes': '10' })
      await expect(put('f', randomBytes(11))).rejects.toMatchObject({ code: 'quota-exceeded' })
      expect(await keys()).toEqual([])
      await put('f', '1234')
      expect(await s.features.quota!({ path: file(`/${c}/f`) })).toMatchObject({ used: 4, available: 6 })
    })
  })

  // python-swiftclient, the client of the OpenStack project.
  describe('the official client', () => {
    const work = '.tmp/swift/cli'
    beforeAll(async () => { await mkdir(work, { recursive: true }) })
    afterAll(async () => { await rm(work, { recursive: true, force: true }) })
    const cli = async (...args: string[]) => (await promisify(execFile)(python!, ['-m', 'swiftclient.shell', '-A', real.url + '/auth/v1.0', '-U', 'test:tester', '-K', 'testing', ...args], { env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } })).stdout
    const data = randomBytes(1000)
    it.each([['--use-slo', 'static'], ['--use-dlo', 'dynamic']])('writes large files with %s that can be read, renamed and deleted', async (format, kind) => {
      await writeFile(work + '/data', data)
      const name = 'dir/ä 100%25 file', files = [name, name + ' 2']
      for (const f of files) await cli('upload', c, work + '/data', '--object-name', f, '-S', '300', format)
      expect(await keys(c + '_segments')).toHaveLength(8)
      const items = await collect(s.features.list(folder(`/${c}/dir`)))
      expect(items.map(i => i.attributes.size)).toEqual([1000, 1000])
      expect((await s.features.stat(items[0]!)).attributes.custom).toEqual({ 'swift.largeObject': kind })
      expect((await content(`/${c}/${name}`)).equals(data)).toBe(true)
      await s.features.metadata!.set(items[0]!, { Color: 'red' })
      await s.features.move!.run(items[0]!, file(`/${c}/renamed`))
      expect((await content(`/${c}/renamed`)).equals(data)).toBe(true)
      expect((await readAll(await s.features.read(file(`/${c}/renamed`), { offset: 299, length: 3 }))).equals(data.subarray(299, 302))).toBe(true)
      await s.features.delete!.run([items[1]!])
      expect((await content(`/${c}/renamed`)).equals(data)).toBe(true)
      expect(await keys(c + '_segments')).toHaveLength(4)
      await put('renamed', 'small')
      expect(await keys(c + '_segments')).toEqual([])
    })
    it('reads, verifies and deletes our large files', async () => {
      const { data: ours } = await large('ö/our %file')
      await put('plain', 'text', { metadata: { Title: 'Tïtle' } })
      await cli('download', c, 'ö/our %file', '-o', work + '/copy')
      expect((await readFile(work + '/copy')).equals(ours)).toBe(true)
      expect(await cli('stat', c, 'ö/our %file')).toMatch(/Content Length: 1000\s/)
      expect((await cli('list', c)).trim().split(/\r?\n/)).toEqual(['plain', 'ö/our %file'])
      await cli('delete', c, 'ö/our %file')
      expect([await keys(), await segments()]).toEqual([['plain'], []])
    })
  })

  describe('versions', () => {
    it('work with X-Versions-Enabled, for large files, too', async () => {
      const v = s.features.versioning!, f = file(`/${c}/ä/f`)
      await v.config!.set(volume('/' + c), { enabled: true })
      expect(await v.config!.get(volume('/' + c))).toEqual({ enabled: true })
      const { data } = await large('ä/f')
      for (const text of ['one', 'two', 'three', 'four', 'five', 'six', 'seven']) await put('ä/f', text, { exists: true })
      const texts = async () => Promise.all((await v.versions(f)).filter(i => !i.attributes.deleteMarker).map(async i => { const b = await readAll(await s.features.read(i)); return b.equals(data) ? 'large' : b.toString() }))
      expect(await texts()).toEqual(['six', 'five', 'four', 'three', 'two', 'one', 'large'])
      const oldest = (await v.versions(f)).at(-1)!
      await v.revert!(oldest)
      expect((await content(`/${c}/ä/f`)).equals(data)).toBe(true)
      await s.features.delete!.run([oldest])
      expect((await content(`/${c}/ä/f`)).equals(data)).toBe(true)
      await s.features.delete!.run([f])
      expect((await v.versions(f))[0]!.attributes.deleteMarker).toBe(true)
      expect(await texts()).toEqual(['large', 'seven', 'six', 'five', 'four', 'three', 'two', 'one'])
      await v.config!.set(volume('/' + c), { enabled: false })
      expect(await v.config!.get(volume('/' + c))).toEqual({ enabled: false })
      await s.features.delete!.run([volume('/' + c)])
      expect((await names('/')).filter(n => n.includes(c + '-') || n === c)).toEqual([])
    })
    it('do not get in the way of renaming files, links and folders', async () => {
      await s.features.versioning!.config!.set(volume('/' + c), { enabled: true })
      await put('d/plain', 'hello'); await put('d/empty', ''); await real.raw('PUT', `/${c}/d/link`, { 'x-symlink-target': `${c}/d/plain` }, '')
      const { data } = await large('d/large')
      await s.features.move!.run(folder(`/${c}/d`), folder(`/${c}/e`))
      for (const name of ['plain', 'empty', 'large']) await s.features.move!.run(file(`/${c}/e/${name}`), file(`/${c}/${name}`))
      await s.features.move!.run(file(`/${c}/e/link`), file(`/${c}/link`))
      expect((await real.raw('GET', `/${c}?format=json`)).body.toString().match(/"name": "[^"]*/g)!.map(n => n.slice(9))).toEqual(['empty', 'large', 'link', 'plain'])
      expect([(await content(`/${c}/plain`)).toString(), (await content(`/${c}/empty`)).toString(), (await content(`/${c}/large`)).equals(data)]).toEqual(['hello', '', true])
      const { headers } = await real.raw('HEAD', `/${c}/link?symlink=get&version-id=${(await real.raw('HEAD', `/${c}/link?symlink=get`)).headers.get('x-object-version-id')}`)
      expect(headers.get('x-symlink-target')).toBe(`${c}/d/plain`)
      await s.features.delete!.run([volume('/' + c)])
    })
    it('work with an archive container', async () => {
      const f = file(`/${c}/ä/f`)
      const old = (await real.open()).session
      await real.raw('PUT', `/.${c}-versions`); await real.raw('POST', `/${c}`, { 'x-versions-location': `.${c}-versions` })
      const v = old.features.versioning!
      const write = (text: string) => old.features.write!(f, bufferStream(text), { size: text.length, exists: true })
      for (const text of ['one', 'two', 'three']) await write(text)
      const versions = await v.versions(f)
      expect(await Promise.all(versions.map(async i => (await readAll(await old.features.read(i))).toString()))).toEqual(['two', 'one'])
      await v.revert!(versions[1]!)
      expect((await content(f.path)).toString()).toBe('one')
      await old.features.delete!.run([versions[0]!])
      expect(await v.versions(f)).toHaveLength(2)
      await v.config!.set(volume('/' + c), { enabled: false })
      expect(await v.config!.get(volume('/' + c))).toEqual({ enabled: false })
      await old.close()
    })
    it('of large files keep their segments when their container goes, but its archive stays', async () => {
      await real.raw('PUT', '/archive'); await real.raw('POST', `/${c}`, { 'x-versions-location': 'archive' })
      const { data } = await large('f')
      await put('f', 'small', { exists: true })
      const [version] = await s.features.versioning!.versions(file(`/${c}/f`))
      expect((await readAll(await s.features.read(version!))).equals(data)).toBe(true)
      await s.features.delete!.run([volume('/' + c)])
      const [archived] = await keys('archive')
      expect((await content('/archive/' + archived)).equals(data)).toBe(true)
      await real.raw('DELETE', '/archive/' + encodeURIComponent(archived!)); await real.raw('DELETE', '/archive')
    })
  })
})
