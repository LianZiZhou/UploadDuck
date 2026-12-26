import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { MultipartUpload, Session, UploadedPart } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { conformance, file, folder } from '../../support/conformance.ts'
import { python, startSwift } from './real.ts'
import type { RealSwift } from './real.ts'
import { collect, volume } from './support.ts'

const MIB = 1024 ** 2
const md5 = (data: string | Buffer) => createHash('md5').update(data).digest('hex')
const swift = python ? await startSwift({ slo: { minimum_segment_size: 1 }, constraints: { container_listing_limit: 5, account_listing_limit: 4 } }) : undefined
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

  describe('versions', () => {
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
