import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder } from '../../support/conformance.ts'
import { SwiftMock } from './server.ts'
import { collect, open, volume } from './support.ts'

let mock: SwiftMock, s: Session
beforeEach(async () => { mock = await SwiftMock.start(); mock.addContainer('c'); s = (await open(mock)).session })
afterEach(async () => { await s.close(); await mock.stop(); expect(mock.violations).toEqual([]) })
const names = async (path: string) => (await collect(s.features.list(path.lastIndexOf('/') === 0 && path !== '/' ? volume(path) : folder(path)))).map(i => i.name)
const text = async (path: string) => (await readAll(await s.features.read(file(path)))).toString()
const requests = (method: string) => mock.log.filter(l => l.method === method)

describe('containers', () => {
  it('are created with a storage policy, inspected and deleted', async () => {
    await s.features.mkdir!(volume('/new'), { storageClass: 'silver' })
    expect(mock.container('new').policy).toBe('silver')
    const item = await s.features.stat(volume('/new'))
    expect(item).toMatchObject({ type: 'volume', name: 'new', region: 'RegionOne', attributes: { storageClass: 'silver', size: 0 } })
    await expect(s.features.mkdir!(volume('/new'))).rejects.toMatchObject({ code: 'conflict' })
    expect(s.features.storageClass!.options()).toEqual([{ id: 'gold', label: 'gold' }, { id: 'silver', label: 'silver' }])
    expect(await s.features.storageClass!.get(file('/new/x'))).toBe('silver')
    await expect(s.features.storageClass!.set(volume('/new'), 'gold')).rejects.toMatchObject({ code: 'unsupported' })
    await s.features.delete!.run([volume('/new')])
    await expect(s.features.stat(volume('/new'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('are deleted with contents in bulk requests', async () => {
    mock.region().info.bulk_delete.max_deletes_per_request = 100
    mock.region().info.swift.container_listing_limit = 120
    await s.close(); s = (await open(mock)).session
    for (let i = 0; i < 250; i++) mock.addObject('c', `dir ${i % 7}/ü ${i}.txt`, 'x')
    await s.features.delete!.run([volume('/c')])
    expect(mock.region().containers.has('c')).toBe(false)
    expect(requests('POST').length).toBeLessThan(10)
  })
  it('report files that a bulk request could not delete', async () => {
    mock.addObject('c', 'a'); mock.addObject('c', 'b')
    mock.fail = r => r.method === 'DELETE' && r.path === '/c/b' ? 403 : undefined
    const deleted: string[] = []
    await expect(s.features.delete!.run([file('/c/a'), file('/c/b')], { onDeleted: i => deleted.push(i.path) })).rejects.toMatchObject({ code: 'access-denied', path: '/c/b' })
    expect(deleted).toEqual(['/c/a'])
  })
  it('report a bulk request that failed as a whole', async () => {
    mock.addObject('c', 'a'); mock.addObject('c', 'b')
    mock.bulkStatus = '503 Service Unavailable'
    await expect(s.features.delete!.run([file('/c/a'), file('/c/b')])).rejects.toMatchObject({ code: 'retriable', message: 'Backend is not available' })
    expect(mock.keys('c')).toEqual(['a', 'b'])
  })
})

describe('folders', () => {
  it('merges placeholders and common prefixes of all kinds', async () => {
    mock.addObject('c', 'a', '', { type: 'application/directory' }); mock.addObject('c', 'a-1.txt', '1'); mock.addObject('c', 'a/x.txt', '1')
    mock.addObject('c', 'horizon/', '', { type: 'application/pseudo-folder' }); mock.addObject('c', 'old', '', { type: 'text/directory' }); mock.addObject('c', 'virtual/deep/y.txt', 'y')
    mock.addObject('c', 'directory.txt', 'content', { type: 'application/directory' }); mock.addObject('c', 'double//slash', 'z')
    const items = await collect(s.features.list(volume('/c')))
    expect(items.map(i => [i.name, i.type]).sort()).toEqual([['a', 'directory'], ['a-1.txt', 'file'], ['directory.txt', 'file'], ['double', 'directory'], ['horizon', 'directory'], ['old', 'directory'], ['virtual', 'directory']])
    expect(await names('/c/horizon')).toEqual([])
    expect(await names('/c/a')).toEqual(['x.txt'])
    expect(await names('/c/old')).toEqual([])
    await expect(names('/c/missing')).rejects.toMatchObject({ code: 'not-found', path: '/c/missing' })
    await expect(names('/c/a-1.txt')).rejects.toMatchObject({ code: 'not-found' })
    expect((await s.features.stat(folder('/c/virtual/deep'))).type).toBe('directory')
    expect((await s.features.stat(file('/c/a'))).type).toBe('directory')
  })
  it('lists page by page', async () => {
    mock.region().info.swift.container_listing_limit = 2
    await s.close(); s = (await open(mock)).session
    for (const key of ['b', 'b.txt', 'b/1', 'b/2', 'b/3', 'c', 'd/1', 'd/2', 'e']) mock.addObject('c', key, key === 'b' ? '' : key, key === 'b' ? { type: 'application/directory' } : {})
    expect((await names('/c')).sort()).toEqual(['b', 'b.txt', 'c', 'd', 'e'])
  })
  it('lists and deletes more entries than fit into one answer', async () => {
    for (let i = 0; i < 20_500; i++) mock.addObject('c', `many/${String(i).padStart(5, '0')} ü`, '')
    for (let i = 0; i < 10_200; i++) mock.addContainer(`k${i}`)
    mock.region().info.swift.account_listing_limit = 1000
    await s.close(); s = (await open(mock)).session
    expect(new Set(await names('/c/many')).size).toBe(20_500)
    expect(new Set(await names('/')).size).toBe(10_201)
    await s.features.delete!.run([folder('/c/many')])
    expect(mock.keys('c')).toEqual([])
  }, 60_000)
  it('never overwrites a file with a placeholder', async () => {
    mock.addObject('c', 'name', 'precious')
    await expect(s.features.mkdir!(folder('/c/name'))).rejects.toMatchObject({ code: 'conflict' })
    expect(await text('/c/name')).toBe('precious')
    await s.features.mkdir!(folder('/c/dir'))
    expect(mock.container('c').objects.get('dir')).toMatchObject({ type: 'application/directory' })
  })
  it('deletes a folder but not a file of the same name or its neighbours', async () => {
    for (const key of ['n', 'n/1', 'n/sub/2', 'n-other', 'n2/3']) mock.addObject('c', key, 'data')
    await s.features.delete!.run([folder('/c/n')])
    expect(mock.keys('c')).toEqual(['n', 'n-other', 'n2/3'])
  })
  it('moves folders without touching unrelated files', async () => {
    mock.addObject('c', 'src', '', { type: 'application/directory' })
    for (const key of ['src/1', 'src/sub/2', 'src-old/3']) mock.addObject('c', key, key)
    await expect(s.features.move!.run(folder('/c/src'), folder('/c/src/inner'))).rejects.toMatchObject({ code: 'invalid-argument' })
    await s.features.copy!.run(folder('/c/src'), folder('/c/copy'))
    await expect(s.features.move!.run(folder('/c/src'), folder('/c/copy'))).rejects.toMatchObject({ code: 'conflict' })
    await s.features.move!.run(folder('/c/src'), folder('/c/dst'))
    expect(mock.keys('c')).toEqual(['copy', 'copy/1', 'copy/sub/2', 'dst', 'dst/1', 'dst/sub/2', 'src-old/3'])
    await expect(s.features.move!.run(folder('/c/nothing'), folder('/c/x'))).rejects.toMatchObject({ code: 'not-found' })
  })
})

describe('files', () => {
  it('are checked against the ETag in both directions', async () => {
    const data = randomBytes(5000), hash = createHash('md5').update(data).digest('hex')
    const written = await s.features.write!(file('/c/f'), bufferStream(data), { size: data.length, checksum: { algorithm: 'md5', hash } })
    expect(written.attributes).toMatchObject({ size: 5000, checksum: { algorithm: 'md5', hash } })
    expect(requests('PUT').at(-1)!.headers.etag).toBe(hash)
    expect(await s.features.checksum!(file('/c/f'))).toEqual({ algorithm: 'md5', hash })
    await expect(s.features.write!(file('/c/g'), bufferStream('x'), { size: 1, checksum: { algorithm: 'md5', hash } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    expect(mock.keys('c')).toEqual(['f'])
    mock.corrupt = true
    await expect(s.features.write!(file('/c/g'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'checksum-mismatch', path: '/c/g' })
    mock.container('c').objects.get('f')!.data[17]! ^= 1
    await expect(readAll(await s.features.read(file('/c/f')))).rejects.toMatchObject({ code: 'checksum-mismatch' })
  })
  it('fail when the source is shorter or longer than announced', async () => {
    for (const size of [3, 50]) await expect(s.features.write!(file('/c/f'), bufferStream('0123456789'), { size })).rejects.toMatchObject({ name: 'BackendError', code: 'interoperability' })
    expect(mock.keys('c')).toEqual([])
  })
  it('are uploaded without knowing the size', async () => {
    await s.features.write!(file('/c/f'), Readable.from([Buffer.from('un'), Buffer.from('known')]), {})
    await s.features.write!(file('/c/empty'), Readable.from([]), {})
    expect(await text('/c/f')).toBe('unknown')
    expect(mock.container('c').objects.get('empty')!.data).toHaveLength(0)
    expect(mock.container('c').objects.get('f')!.slo).toBeUndefined()
  })
  it('are read in ranges up to and beyond the end', async () => {
    mock.addObject('c', 'r', '0123456789')
    const read = async (offset: number, length?: number) => (await readAll(await s.features.read(file('/c/r'), { offset, ...(length !== undefined && { length }) }))).toString()
    expect(await read(8, 100)).toBe('89')
    expect(await read(10)).toBe('')
    expect(await read(3, 0)).toBe('')
    await expect(read(11)).rejects.toMatchObject({ code: 'invalid-argument' })
    mock.shiftRange = 1
    await expect(read(3)).rejects.toMatchObject({ code: 'interoperability' })
  })
  it('are canceled in the middle of a transfer', async () => {
    const abort = new AbortController()
    const endless = Readable.from((async function* () { for (let i = 0; ; i++) { if (i === 5) abort.abort(); await new Promise(r => setTimeout(r, 1)); yield Buffer.alloc(1000) } })(), { objectMode: false })
    await expect(s.features.write!(file('/c/f'), endless, { size: 1e9, signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
    expect(endless.destroyed).toBe(true)
    mock.addObject('c', 'big', Buffer.alloc(20e6))
    const reading = new AbortController()
    const stream = await s.features.read(file('/c/big'), { signal: reading.signal })
    await expect((async () => { for await (const _ of stream) reading.abort() })()).rejects.toMatchObject({ code: 'canceled' })
  })
  it('are never confused with those that a normalised URL would address', async () => {
    mock.addObject('c', 'a/b', 'precious')
    for (const path of ['/c/a/x/../b', '/c/a/./b', '/c/../c/a/b']) {
      await expect(s.features.read(file(path))).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(s.features.delete!.run([file(path)])).rejects.toMatchObject({ name: 'BackendError' })
    }
    expect(mock.keys('c')).toEqual(['a/b'])
  })
  it('explain quota, size and permission problems', async () => {
    mock.container('c').meta['quota-bytes'] = '3'
    await expect(s.features.write!(file('/c/f'), bufferStream('0123'), { size: 4 })).rejects.toMatchObject({ code: 'quota-exceeded', message: 'Upload exceeds quota.', path: '/c/f' })
    mock.fail = () => 403
    await expect(s.features.stat(file('/c/f'))).rejects.toMatchObject({ code: 'access-denied', status: 403 })
  })
  it('are copied and moved on the server with their metadata', async () => {
    mock.addObject('c', 'ä &%20.txt', 'data', { type: 'text/plain', meta: { color: 'red' } }); mock.addContainer('d')
    await s.features.copy!.run(file('/c/ä &%20.txt'), file('/d/ß.txt'))
    expect(mock.container('d').objects.get('ß.txt')).toMatchObject({ type: 'text/plain', meta: { color: 'red' } })
    await expect(s.features.copy!.run(file('/c/ä &%20.txt'), file('/d/ß.txt'))).rejects.toMatchObject({ code: 'conflict' })
    await expect(s.features.move!.run(file('/c/ä &%20.txt'), file('/c/ä &%20.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'invalid-argument' })
    await s.features.move!.run(file('/c/ä &%20.txt'), file('/d/ß.txt'), { overwrite: true })
    expect(mock.keys('c')).toEqual([])
    expect(s.features.move!.supported(volume('/c'), volume('/d'))).toBe(false)
  })
})

describe('metadata', () => {
  it('replaces that of files and keeps what belongs to the server', async () => {
    mock.addObject('c', 'f', 'x', { type: 'text/plain', meta: { old: '1' }, system: { 'content-disposition': 'inline' } })
    expect(await s.features.metadata!.get(file('/c/f'))).toEqual({ 'Content-Type': 'text/plain', 'Content-Disposition': 'inline', Old: '1' })
    const expires = Math.floor(Date.now() / 1000) + 5000
    const wanted = { 'Content-Type': 'text/html', 'New-Key': 'grün 100% a%20b', 'X-Object-Meta-Second': 'x', 'X-Delete-At': new Date(expires * 1000).toISOString() }
    await s.features.metadata!.set(file('/c/f'), wanted)
    const stored = mock.container('c').objects.get('f')!
    expect(stored).toMatchObject({ type: 'text/html', system: { 'x-delete-at': String(expires) } })
    expect(stored.meta).toEqual({ 'new-key': 'gr%C3%BCn 100% a%2520b', second: 'x' })
    expect(await s.features.metadata!.get(file('/c/f'))).toEqual({ 'Content-Type': 'text/html', 'New-Key': 'grün 100% a%20b', Second: 'x', 'X-Delete-At': String(expires) })
    await s.features.metadata!.set(file('/c/f'), {})
    expect(await s.features.metadata!.get(file('/c/f'))).toEqual({ 'Content-Type': 'text/html' })
    await expect(s.features.metadata!.set(file('/c/f'), { 'X-Delete-At': 'soon' })).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(s.features.metadata!.get(file('/c/none'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('is stored with uploads, including the expiry date', async () => {
    const expires = String(Math.floor(Date.now() / 1000) + 100)
    await s.features.write!(file('/c/f'), bufferStream('x'), { size: 1, contentType: 'image/png', metadata: { Artist: 'me', 'x-delete-at': expires, 'Cache-Control': 'no-cache' } })
    expect(mock.container('c').objects.get('f')).toMatchObject({ type: 'image/png', meta: { artist: 'me' }, system: { 'x-delete-at': expires, 'cache-control': 'no-cache' } })
    expect((await s.features.stat(file('/c/f'))).attributes).toMatchObject({ contentType: 'image/png', metadata: { Artist: 'me', 'X-Delete-At': expires } })
  })
  it('of uploads has the defaults of openstack.metadata.default', async () => {
    await s.close()
    s = (await open(mock, { options: { 'openstack.metadata.default': 'Cache-Control=public,max-age=86400 Creator=Cyberduck' } })).session
    await s.features.write!(file('/c/f'), bufferStream('x'), { size: 1, metadata: { creator: 'me' } })
    expect(mock.container('c').objects.get('f')).toMatchObject({ meta: { creator: 'me' }, system: { 'cache-control': 'public,max-age=86400' } })
    const mp = s.features.multipart!, upload = await mp.create(file('/c/g'), { size: 1 })
    await mp.complete(upload, [await mp.uploadPart(upload, 1, bufferStream('x'), { offset: 0, size: 1 })])
    expect(mock.container('c').objects.get('g')).toMatchObject({ meta: { creator: 'Cyberduck' }, system: { 'cache-control': 'public,max-age=86400' } })
  })
  it('changes single items of containers and of the account', async () => {
    mock.container('c').meta = { 'web-index': 'index.html', stale: '1' }
    await s.features.metadata!.set(volume('/c'), { 'Web-Index': 'home.html', Added: 'yes' })
    expect(mock.container('c').meta).toEqual({ 'web-index': 'home.html', added: 'yes' })
    await s.features.metadata!.set(folder('/'), { 'Temp-Url-Key': 'k', Book: 'Moby' })
    expect(await s.features.metadata!.get(folder('/'))).toEqual({ 'Temp-Url-Key': 'k', Book: 'Moby' })
    await s.features.metadata!.set(folder('/'), { Book: 'Dick' })
    expect(mock.region().meta).toEqual({ book: 'Dick' })
  })
})

describe('access control and quota', () => {
  it('reads and writes the lists of a container', async () => {
    Object.assign(mock.container('c'), { read: '.r:*,.rlistings,proj:user,.r:example.net,admin', write: 'proj:*' })
    const acl = await s.features.acl!.get(volume('/c'))
    expect(acl.entries.map(e => [e.kind, e.identifier, e.role])).toEqual([['group', '.r:*', 'READ'], ['other', '.rlistings', 'READ'], ['user', 'proj:user', 'READ'], ['domain', '.r:example.net', 'READ'], ['group', 'admin', 'READ'], ['user', 'proj:*', 'WRITE']])
    expect((await s.features.stat(volume('/c'))).attributes.acl).toEqual(acl)
    expect((await s.features.acl!.get(file('/c/f'))).entries.every(e => e.editable === false)).toBe(true)
    await s.features.acl!.set(volume('/c'), { entries: [{ kind: 'user', identifier: 'proj:user', role: 'READ' }] })
    expect(mock.container('c')).toMatchObject({ read: 'proj:user', write: '' })
    await expect(s.features.acl!.set(volume('/c'), { entries: [{ kind: 'group', identifier: '.r:*', role: 'WRITE' }] })).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(s.features.acl!.set(file('/c/f'), { entries: [] })).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('reports the quota of the account and of a container', async () => {
    mock.addObject('c', 'f', '12345')
    expect(await s.features.quota!()).toEqual({ used: 5 })
    mock.region().meta['quota-bytes'] = '100'
    expect(await s.features.quota!()).toEqual({ used: 5, available: 95 })
    mock.container('c').meta['quota-bytes'] = '7'
    expect(await s.features.quota!({ path: file('/c/f') })).toEqual({ used: 5, available: 2 })
  })
})
