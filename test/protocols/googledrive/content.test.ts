import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { WriteOptions } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { ApiError } from './schema.ts'
import { UNIT } from './server.ts'
import { find, fixture, list, text } from './support.ts'

const f = fixture()
const MIB = 1024 * 1024
const file = (path: string) => ({ path, type: 'file' as const })
const md5 = (data: Buffer) => createHash('md5').update(data).digest('hex')
const stored = (name: string) => f.server.child(name)!.revisions.at(-1)!.data
const put = (path: string, data: Buffer | string, options: WriteOptions = {}) => f.s.features.write!(file(path), bufferStream(data), { size: data.length, ...options })
const throttled = () => new ApiError(403, 'userRateLimitExceeded', 'User Rate Limit Exceeded', { 'retry-after': '0' })

describe('downloads', () => {
  it('reads ranges and nothing beyond the end', async () => {
    const item = { ...file('/My Drive/a.txt'), fileId: f.server.file('a.txt', '0123456789').id }
    f.since()
    expect(await text(f.s, item, { offset: 2, length: 3 })).toBe('234')
    expect(await text(f.s, item, { offset: 8, length: 100 })).toBe('89')
    expect(await text(f.s, item, { offset: 10 })).toBe('')
    expect(await text(f.s, item, { length: 0 })).toBe('')
    expect(f.since().filter(r => r.query.alt === 'media').map(r => r.headers.range)).toEqual(['bytes=2-4', 'bytes=8-107', 'bytes=10-'])
  })
  it('asks once before downloading malware', async () => {
    const item = { ...file('/My Drive/virus.exe'), fileId: f.server.file('virus.exe', '0123456789', undefined, { abusive: true }).id }
    expect((await Promise.all([0, 5].map(offset => text(f.s, item, { offset, length: 5 })))).join('')).toBe('0123456789')
    expect(await text(f.s, item)).toBe('0123456789')
    expect(f.context.confirms).toHaveLength(1)
    const careful = await f.open({ confirm: false })
    for (let i = 1; i <= 2; i++) {
      await expect(text(careful, item)).rejects.toMatchObject({ code: 'access-denied', path: item.path })
      expect(f.context.confirms).toHaveLength(i)
    }
  })
  it('reports a download that breaks off', async () => {
    const item = { ...file('/My Drive/a.bin'), fileId: f.server.file('a.bin', randomBytes(MIB)).id }
    f.server.truncate = 1000
    await expect(text(f.s, item)).rejects.toMatchObject({ name: 'BackendError', code: 'connection-lost', path: item.path })
  })
  it('cancels and releases the connection', async () => {
    const item = { ...file('/My Drive/big.bin'), fileId: f.server.file('big.bin', randomBytes(8 * MIB)).id }
    const abort = new AbortController()
    const stream = await f.s.features.read(item, { signal: abort.signal })
    setTimeout(() => abort.abort(), 5)
    await expect((async () => { for await (const _ of stream) await new Promise(r => setTimeout(r, 5)) })()).rejects.toMatchObject({ code: 'canceled' })
    const unread = await f.s.features.read(item)
    unread.destroy()
    expect((await readAll(await f.s.features.read(item, { offset: 1 }))).length).toBe(8 * MIB - 1)
  })
  it('gives up a stalled download', async () => {
    const item = { ...file('/My Drive/a.bin'), fileId: f.server.file('a.bin', randomBytes(MIB)).id }
    f.server.stall = 1000
    const stream = await f.s.features.read(item)
    for await (const _ of stream) break
    await expect.poll(() => f.server.abandoned).toBe(1)
    f.server.stall = 1000
    const waiting = await f.s.features.read(item)
    setTimeout(() => waiting.destroy(), 50)
    await new Promise<void>(r => { waiting.on('data', () => {}).once('close', r) })
    await expect.poll(() => f.server.abandoned).toBe(2)
    f.server.stall = 1000
    await expect(text(f.s, item, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: 'canceled' })
    await expect.poll(() => f.server.abandoned).toBe(3)
  }, 5000)
})

describe('Google documents', () => {
  const create = () => { for (const [name, type] of [['Letter', 'document'], ['Budget.xlsx', 'spreadsheet'], ['Talk', 'presentation'], ['Survey', 'form']] as const) f.server.document(name, type, name) }
  it('shows links by default', async () => {
    create()
    const s = await f.open({ options: { 'googledrive.docs.link.format': 'url' } })
    const items = await list(s, '/My Drive')
    expect(items.map(i => i.name).sort()).toEqual(['Budget.xlsx.url', 'Letter.url', 'Survey.url', 'Talk.url'])
    for (const i of items) { expect(i.attributes.size).toBeUndefined(); expect(i.attributes.writable).toBe(false) }
    const id = f.server.child('Letter')!.id
    expect(await text(s, file('/My Drive/Letter.url'))).toBe(`[InternetShortcut]\r\nURL=https://drive.google.com/file/d/${id}/view?usp=drivesdk\r\n`)
    expect(await text(s, file('/My Drive/Letter.url'), { offset: 1, length: 8 })).toBe('Internet')
    const mac = await f.open({ options: { 'googledrive.docs.link.format': 'webloc' } })
    expect(await text(mac, file('/My Drive/Letter.webloc'))).toContain(`<key>URL</key><string>https://drive.google.com/file/d/${id}/view?usp=drivesdk</string>`)
    const linux = await f.open({ options: { 'googledrive.docs.link.format': 'desktop' } })
    expect(await text(linux, file('/My Drive/Letter.desktop'))).toContain('Type=Link\nName=Letter\nURL=https://')
  })
  it('exports in the selected formats', async () => {
    create()
    const s = await f.open({ options: { 'googledrive.docs.export': 'true', 'googledrive.docs.presentation': 'pdf', 'googledrive.docs.link.format': 'url' } })
    const items = await list(s, '/My Drive')
    expect(items.map(i => i.name).sort()).toEqual(['Budget.xlsx', 'Letter.docx', 'Survey.url', 'Talk.pdf'])
    expect(items.find(i => i.name === 'Talk.pdf')!.attributes).toMatchObject({ contentType: 'application/pdf' })
    expect(items.every(i => i.attributes.size === undefined)).toBe(true)
    expect(await text(s, file('/My Drive/Letter.docx'))).toBe('docx:Letter')
    expect(await text(s, file('/My Drive/Budget.xlsx'), { offset: 5, length: 3 })).toBe('Bud')
    expect(await text(s, file('/My Drive/Talk.pdf'))).toBe('pdf:Talk')
    f.server.child('Letter')!.largeExport = true
    expect(await text(s, file('/My Drive/Letter.docx'))).toBe('docx:Letter')
    // The extension belongs to the view and not to the name.
    const moved = await s.features.move!.run(file('/My Drive/Letter.docx'), file('/My Drive/Reply.docx'))
    expect(moved.path).toBe('/My Drive/Reply.docx')
    expect(f.server.child('Reply')).toBeDefined()
    await expect(s.features.write!(file('/My Drive/Reply.docx'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'unsupported' })
  })
})

describe('uploads', () => {
  it('sends small files with their metadata in one request', async () => {
    f.since()
    const modified = Date.UTC(2020, 1, 2, 3, 4, 5), created = Date.UTC(2019, 1, 2)
    const result = await put('/My Drive/page.html', '<p>\u00fc</p>', { size: 9, modified, created, metadata: { key: 'v\u00e4lue' }, checksum: { algorithm: 'md5', hash: md5(Buffer.from('<p>\u00fc</p>')) } })
    expect(f.since().map(r => r.name)).toEqual(['files.list', 'files.generateIds', 'files.create'])
    const node = f.server.child('page.html')!
    expect(node).toMatchObject({ mimeType: 'text/html', modifiedTime: new Date(modified).toISOString(), createdTime: new Date(created).toISOString(), properties: { key: 'v\u00e4lue' } })
    expect(result).toMatchObject({ ref: { path: '/My Drive/page.html', type: 'file', fileId: node.id }, attributes: { size: 9, modified, created } })
  })
  it('keeps the id when a file is overwritten', async () => {
    const { ref } = await put('/My Drive/a.txt', 'one')
    const again = await put('/My Drive/a.txt', 'two', { created: 0, modified: 1000 })
    expect(again.ref.fileId).toBe(ref.fileId)
    const large = randomBytes(9 * MIB)
    expect((await put('/My Drive/a.txt', large)).ref.fileId).toBe(ref.fileId)
    expect(await find(f.s, '/My Drive/a.txt')).toHaveLength(1)
    expect(f.server.child('a.txt')!.revisions).toHaveLength(3)
  })
  it('splits large files, also of unknown size', async () => {
    for (const size of [8 * MIB, 16 * MIB, 17 * MIB + 3]) for (const known of [true, false]) {
      const data = randomBytes(size)
      f.since()
      await f.s.features.write!(file('/My Drive/large.bin'), bufferStream(data), known ? { size } : {})
      expect(md5(stored('large.bin'))).toBe(md5(data))
      const ranges = f.since().filter(r => r.method === 'PUT').map(r => r.headers['content-range'])
      const total = (last: boolean) => last ? size : '*'
      expect(ranges).toEqual([0, 8 * MIB, 16 * MIB].filter(o => o < size).map((o, i, all) => `bytes ${o}-${Math.min(o + 8 * MIB, size) - 1}/${total(i === all.length - 1)}`))
    }
  })
  it('does not send credentials to or reveal the session URI', async () => {
    f.since()
    await put('/My Drive/large.bin', randomBytes(9 * MIB))
    expect(f.since().filter(r => r.method === 'PUT').every(r => r.headers.authorization === undefined)).toBe(true)
    const log = JSON.stringify(f.context.lines)
    expect(log).toContain('upload_id=********')
    expect(log).not.toMatch(/ABP|test-token/)
  })
  it('continues after a lost connection and after an incomplete confirmation', async () => {
    const data = randomBytes(17 * MIB)
    const s = await f.open({ options: { 'connection.retry': '1' } })
    for (const [name, interruption] of [['a.bin', { stored: 3 * UNIT, reset: true }], ['b.bin', { stored: 5 * UNIT, reset: false }], ['c.bin', { stored: 8 * MIB, reset: true }]] as const) {
      f.server.interruptUpload = interruption
      f.since()
      await s.features.write!(file(`/My Drive/${name}`), bufferStream(data), { size: data.length })
      expect(md5(stored(name))).toBe(md5(data))
      expect(f.since().filter(r => r.method === 'PUT').some(r => r.headers['content-range'] === `bytes */*`)).toBe(interruption.reset)
    }
  }, 20_000)
  it('finds out that the last chunk had arrived', async () => {
    const data = randomBytes(8 * MIB + 5)
    const s = await f.open({ options: { 'connection.retry': '1' } })
    f.server.intercept = r => { if (r.headers['content-range'] !== `bytes ${8 * MIB}-${data.length - 1}/${data.length}`) return undefined; f.server.intercept = undefined; return { after: 'reset' } }
    await s.features.write!(file('/My Drive/a.bin'), bufferStream(data), { size: data.length })
    expect(await find(s, '/My Drive/a.bin')).toHaveLength(1)
    expect(md5(stored('a.bin'))).toBe(md5(data))
  }, 20_000)
  it('waits when throttled and reports an expired session as repeatable', async () => {
    let count = 0
    f.server.intercept = r => r.method === 'PUT' && r.body.length && count++ < 2 ? throttled() : undefined
    await put('/My Drive/a.bin', randomBytes(9 * MIB))
    expect(count).toBeGreaterThan(2)
    f.server.intercept = r => { if (r.method === 'PUT') f.server.uploads.clear(); return undefined }
    await expect(put('/My Drive/b.bin', randomBytes(9 * MIB))).rejects.toMatchObject({ code: 'connection-lost', retriable: true })
  })
  it('cancels while the source is stuck', async () => {
    for (const size of [1, 17 * MIB]) {
      const stuck = Readable.from((async function* () { yield randomBytes(size); await new Promise(() => {}) })(), { objectMode: false })
      const started = Date.now()
      await expect(f.s.features.write!(file('/My Drive/a.bin'), stuck, { signal: AbortSignal.timeout(500) })).rejects.toMatchObject({ code: 'canceled' })
      expect(Date.now() - started).toBeLessThan(2000)
    }
    await expect.poll(() => f.server.uploads.size).toBe(0)
  }, 5000)
  it('discards the session after failures and cancellation', async () => {
    const failing = Readable.from((async function* () { yield randomBytes(17 * MIB); throw Object.assign(new Error('disk'), { code: 'EIO' }) })(), { objectMode: false })
    await expect(f.s.features.write!(file('/My Drive/a.bin'), failing, {})).rejects.toMatchObject({ code: 'local-io' })
    const abort = new AbortController()
    const stalled = Readable.from((async function* () { yield randomBytes(17 * MIB); setTimeout(() => abort.abort(), 20); await new Promise(() => {}) })(), { objectMode: false })
    await expect(f.s.features.write!(file('/My Drive/a.bin'), stalled, { signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
    await expect(f.s.features.write!(file('/My Drive/a.bin'), bufferStream(randomBytes(9 * MIB)), { size: 10 * MIB })).rejects.toMatchObject({ code: 'interoperability' })
    await expect.poll(() => f.server.uploads.size).toBe(0)
    expect(f.server.child('a.bin')).toBeUndefined()
  })
  it('discards a session that was opened while the upload was canceled', async () => {
    const abort = new AbortController()
    // The server carries out the request, but nobody waits for the address of the session anymore.
    f.server.intercept = r => { if (r.method === 'POST' && r.path.startsWith('/upload')) abort.abort(); return undefined }
    const { write, multipart } = f.s.features
    await expect(write!(file('/My Drive/a.bin'), bufferStream(randomBytes(9 * MIB)), { size: 9 * MIB, signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
    const deleted = () => f.server.requests.filter(r => r.method === 'DELETE').length
    await expect.poll(deleted).toBe(1)
    const second = new AbortController()
    f.server.intercept = r => { if (r.method === 'POST' && r.path.startsWith('/upload')) second.abort(); return undefined }
    await expect(multipart!.create(file('/My Drive/a.bin'), { size: 9 * MIB, signal: second.signal })).rejects.toMatchObject({ code: 'canceled' })
    await expect.poll(deleted).toBe(2)
    expect(f.server.uploads.size).toBe(0)
  })
  it('compares checksums', async () => {
    for (const algorithm of ['md5', 'sha1', 'sha256'] as const) {
      const hash = createHash(algorithm).update('data').digest('hex')
      await put('/My Drive/a.txt', 'data', { checksum: { algorithm, hash } })
      await expect(put('/My Drive/a.txt', 'date', { checksum: { algorithm, hash } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      await put('/My Drive/a.txt', 'data')
      expect(await f.s.features.checksum!(file('/My Drive/a.txt'), algorithm)).toEqual({ algorithm, hash })
    }
    expect(await f.s.features.checksum!(file('/My Drive/a.txt'), 'crc32')).toBeUndefined()
  })
  it('reports exhausted storage', async () => {
    f.server.intercept = r => r.name === undefined && r.path.startsWith('/upload') ? new ApiError(403, 'storageQuotaExceeded', "The user's Drive storage quota has been exceeded.") : undefined
    await expect(put('/My Drive/a.txt', 'x')).rejects.toMatchObject({ code: 'quota-exceeded', path: '/My Drive/a.txt' })
  })
})

describe('uploads in parts', () => {
  const part = (data: Buffer, offset: number, size: number) => ({ source: bufferStream(data.subarray(offset, offset + size)), options: { offset, size: Math.min(size, data.length - offset) } })
  it('continues in another session', async () => {
    const data = randomBytes(4 * UNIT + 7)
    const hash = md5(data)
    const mp = f.s.features.multipart!
    const first = part(data, 0, 2 * UNIT)
    const upload = JSON.parse(JSON.stringify(await mp.create(file('/My Drive/a.bin'), { size: data.length, checksum: { algorithm: 'md5', hash } })))
    // The URI grants access and must only be part of the state.
    expect(JSON.stringify({ ...upload, state: undefined })).not.toContain('upload_id')
    await mp.uploadPart(upload, 1, first.source, first.options)
    f.server.interruptUpload = { stored: UNIT, reset: true }
    const lost = part(data, 2 * UNIT, 2 * UNIT)
    await expect(mp.uploadPart(upload, 2, lost.source, lost.options)).rejects.toMatchObject({ retriable: true, path: '/My Drive/a.bin' })
    await f.s.close()

    const later = (await f.open()).features.multipart!
    f.since()
    const again = part(data, 2 * UNIT, 2 * UNIT)
    expect(await later.uploadPart(upload, 2, again.source, again.options)).toEqual({ number: 2, size: 2 * UNIT })
    // Only what is missing is sent.
    expect(f.since().map(r => r.headers['content-range'])).toEqual([`bytes */${data.length}`, `bytes ${3 * UNIT}-${4 * UNIT - 1}/${data.length}`])
    await expect(later.complete(upload, [])).rejects.toMatchObject({ code: 'interoperability' })
    const last = part(data, 4 * UNIT, 7)
    await later.uploadPart(upload, 3, last.source, last.options)
    // The result is also available to a connection that did not send the last part.
    const result = await (await f.open()).features.multipart!.complete(upload, [])
    expect(result).toMatchObject({ ref: { path: '/My Drive/a.bin' }, attributes: { size: data.length, checksum: { hash } } })
    expect(md5(stored('a.bin'))).toBe(hash)
  })
  it('declares limits that the API accepts', async () => {
    const mp = f.s.features.multipart!
    expect(mp).toMatchObject({ parallel: false, partMultiple: UNIT })
    for (const size of [mp.threshold, 2 ** 40, 5497558138880]) {
      expect(mp.partSize(size) % UNIT).toBe(0)
      expect(Math.ceil(size / mp.partSize(size))).toBeLessThanOrEqual(mp.maxParts)
    }
  })
  it('discards sessions, and reports expired ones and parts out of order', async () => {
    const mp = f.s.features.multipart!
    const data = randomBytes(2 * UNIT)
    const upload = await mp.create(file('/My Drive/a.bin'), { size: data.length })
    const second = part(data, UNIT, UNIT)
    await expect(mp.uploadPart(upload, 2, second.source, second.options)).rejects.toMatchObject({ code: 'interoperability' })
    await mp.abort(upload)
    expect(f.server.uploads.size).toBe(0)
    const first = part(data, 0, UNIT)
    await expect(mp.uploadPart(upload, 1, first.source, first.options)).rejects.toMatchObject({ code: 'not-found', message: expect.stringContaining('session has expired') })
  })
})

describe('versions', () => {
  it('lists, reads and deletes previous revisions', async () => {
    for (const content of ['one', 'two!', 'three']) await put('/My Drive/a.txt', content)
    f.server.maxPage = 1
    const { versioning, checksum, delete: remove } = f.s.features
    const versions = await versioning!.versions(file('/My Drive/a.txt'))
    expect(versions.map(v => v.attributes.size)).toEqual([4, 3])
    expect(versions[0]).toMatchObject({ path: '/My Drive/a.txt', attributes: { previousVersion: true, owner: 'me@example.com' } })
    expect(versioning!.revert).toBeUndefined()
    expect(await text(f.s, versions[1]!)).toBe('one')
    expect(await text(f.s, versions[0]!, { offset: 1, length: 2 })).toBe('wo')
    expect(await checksum!(versions[1]!)).toEqual({ algorithm: 'md5', hash: md5(Buffer.from('one')) })
    expect((await f.s.features.stat(versions[1]!)).versionId).toBe(versions[1]!.versionId)
    // A version cannot be trashed; the file itself stays.
    await remove!.trash!([versions[1]!])
    expect((await versioning!.versions(file('/My Drive/a.txt'))).map(v => v.versionId)).toEqual([versions[0]!.versionId])
    expect(await text(f.s, file('/My Drive/a.txt'))).toBe('three')
    await expect(text(f.s, versions[1]!)).rejects.toMatchObject({ code: 'not-found' })
  })
  it('exports revisions of documents', async () => {
    const doc = f.server.document('Letter', 'document', 'first')
    doc.revisions.push({ id: '2', data: Buffer.from('second'), modifiedTime: f.server.now() })
    expect(await f.s.features.versioning!.versions({ path: '/My Drive/Letter', type: 'file', fileId: doc.id })).toEqual([])
    const s = await f.open({ options: { 'googledrive.docs.export': 'true' } })
    const versions = await s.features.versioning!.versions(file('/My Drive/Letter.docx'))
    expect(versions).toHaveLength(1)
    expect(await text(s, versions[0]!)).toBe('docx:first')
  })
})
