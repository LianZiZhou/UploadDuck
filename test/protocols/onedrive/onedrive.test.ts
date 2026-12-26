import { randomBytes } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PathRef, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/onedrive/descriptor.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { GraphMock } from './mock.ts'
import { connect } from './support.ts'

const UNIT = 327_680
const open: { mock: GraphMock; sessions: Session[] }[] = []
afterEach(async () => { for (const { mock, sessions } of open.splice(0)) { for (const s of sessions) await s.close(); await mock.stop() } })

async function setup(type: 'personal' | 'business' = 'business', prepare?: (mock: GraphMock) => void, options?: TestContextOptions) {
  const mock = await new GraphMock(type).start()
  prepare?.(mock)
  const { session, context } = await connect(mock, 'onedrive', options)
  const entry = { mock, sessions: [session] }
  open.push(entry)
  const another = async () => { const c = await connect(mock); entry.sessions.push(c.session); return c.session }
  return { mock, session, f: session.features, context, another, root: mock.me.root }
}
const names = (items: RemoteItem[]) => items.map(i => i.name).sort()
const text = async (s: Session, ref: PathRef, o = {}) => (await readAll(await s.features.read(ref, o))).toString()
const put = (s: Session, path: string, data: string | Buffer, o = {}) => s.features.write!(file(path), bufferStream(Buffer.from(data as string)), { size: Buffer.byteLength(data), ...o })

describe('descriptors', () => {
  it('use the common endpoint with PKCE and refresh tokens', () => {
    expect(descriptors.map(d => d.id)).toEqual(['onedrive', 'sharepoint', 'sharepoint-site'])
    for (const { oauth, secure } of descriptors) {
      expect(secure).toBe(true)
      expect(oauth).toMatchObject({ authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', pkce: true })
      expect(oauth!.scopes).toContain('offline_access')
      expect(oauth).not.toHaveProperty('clientSecret')
    }
    expect(descriptors.slice(0, 2).every(d => d.defaultHostname === 'graph.microsoft.com')).toBe(true)
  })
})

describe('login', () => {
  it('stores the account and keeps secrets out of the transcript', async () => {
    const { session, context, mock, root } = await setup()
    expect(context.saved).toMatchObject([{ username: 'megan@contoso.com', oauth: { accessToken: mock.token } }])
    mock.add(root, 'a.txt', 'secret?')
    expect(await text(session, file('/My Files/a.txt'), { offset: 1 })).toBe('ecret?')
    await put(session, '/My Files/b.txt', 'b', { modified: 1 })
    const lines = context.lines.map(l => l.line).join('\n')
    for (const secret of [mock.token, 'secret-download', 'secret-upload', '/download/', '/up/']) expect(lines).not.toContain(secret)
  })
  it('never sends the token to the hosts that store the content', async () => {
    const { session, mock, root, f } = await setup()
    mock.add(root, 'a.txt', 'a')
    await text(session, file('/My Files/a.txt'))
    await put(session, '/My Files/b.txt', 'b', { modified: 1 })
    await f.copy!.run(file('/My Files/a.txt'), file('/My Files/c.txt'))
    const external = mock.log.filter(r => r.origin === 'files')
    expect(external.length).toBeGreaterThanOrEqual(3)
    expect(external.every(r => r.headers.authorization === undefined)).toBe(true)
  })
  it('shares one refresh between requests that were refused', async () => {
    let refreshes = 0
    const { mock, f } = await setup('business', undefined, { oauth: { refresh: async () => { refreshes++; await new Promise(r => setTimeout(r, 50)); return { accessToken: 'graph-token-2' } } } })
    mock.acceptedToken = 'graph-token-2'
    await Promise.all([f.quota!(), f.quota!(), f.stat(folder('/My Files'))])
    expect(refreshes).toBe(1)
  })
  it('renews a token before it expires', async () => {
    const { mock } = await setup('business', m => { m.acceptedToken = 'graph-token-2' }, {
      tokens: { accessToken: 'graph-token-1', expiresAt: Date.now() + 5000 }, oauth: { refresh: async () => ({ accessToken: 'graph-token-2', expiresAt: Date.now() + 3_600_000 }) },
    })
    expect(mock.log.every(r => r.headers.authorization === 'Bearer graph-token-2')).toBe(true)
  })
  it('explains accounts without OneDrive and refused tokens', async () => {
    const mock = await new GraphMock().start()
    open.push({ mock, sessions: [] })
    mock.intercept = r => r.path.startsWith('/v1.0/me/drive') ? { status: 404, body: { error: { code: 'ResourceNotFound', message: 'x' } } } : undefined
    await expect(connect(mock)).rejects.toMatchObject({ code: 'access-denied' })
    mock.intercept = undefined
    mock.acceptedToken = 'other'
    await expect(connect(mock)).rejects.toMatchObject({ code: 'login-failure' })
  })
})

describe('virtual folders', () => {
  it('shows the only documented folder without asking for the retired list of shared items', async () => {
    const { session, f, mock } = await setup()
    expect(await listAll(session, folder('/'))).toMatchObject([{ name: 'My Files', type: 'volume' }])
    await expect(f.stat(folder('/Shared'))).rejects.toMatchObject({ code: 'not-found' })
    expect(mock.requests(/sharedWithMe/)).toEqual([])
  })
  it('refuses changes to virtual folders', async () => {
    const { session, f, root } = await setup()
    await expect(f.mkdir!(folder('/New'))).rejects.toMatchObject({ code: 'unsupported' })
    await expect(put(session, '/x.txt', 'x')).rejects.toMatchObject({ code: 'unsupported' })
    await expect(put(session, '/My Files', 'x')).rejects.toMatchObject({ code: 'unsupported' })
    await expect(f.delete!.run([await f.stat(folder('/My Files'))])).rejects.toMatchObject({ code: 'unsupported' })
    await expect(f.stat(folder('/Nope'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(listAll(session, folder('/Nope/deeper'))).rejects.toMatchObject({ code: 'not-found' })
    expect(root.drive.items.has(root.id)).toBe(true)
  })
})

describe('shortcuts to other drives', () => {
  const prepare = (mock: GraphMock) => {
    const target = mock.add(mock.addDrive('Library').root, 'Original')
    mock.add(mock.add(target, 'sub'), 'deep.txt', 'deep')
    mock.shortcut(mock.add(mock.me.root, 'links'), 'Project', target)
    return target
  }
  it('leads paths through them', async () => {
    let target!: ReturnType<typeof prepare>
    const { session, f, mock, another } = await setup('business', m => { target = prepare(m) })
    expect(await text(session, file('/My Files/links/Project/sub/deep.txt'))).toBe('deep')
    const item = (await listAll(await another(), folder('/My Files/links')))[0]!
    expect(item).toMatchObject({ name: 'Project', type: 'directory', attributes: { custom: { 'onedrive.remote': 'true' } } })
    expect(names(await listAll(session, item))).toEqual(['sub'])
    await f.mkdir!(folder('/My Files/links/Project/made'))
    expect(mock.find(target.drive, 'Original/made')).toBeDefined()
    await expect(f.stat(file('/My Files/links/Project/sub/none.txt'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('removes and renames the shortcut and not its target', async () => {
    let target!: ReturnType<typeof prepare>
    const { f, mock, root } = await setup('business', m => { target = prepare(m) })
    const moved = await f.move!.run(await f.stat(folder('/My Files/links/Project')), folder('/My Files/Renamed'))
    expect(moved).toMatchObject({ path: '/My Files/Renamed', type: 'directory' })
    expect(target.name).toBe('Original')
    await f.delete!.run([moved])
    expect(mock.find(root.drive, 'Renamed')).toBeUndefined()
    expect(mock.find(target.drive, 'Original/sub/deep.txt')).toBeDefined()
  })
  it('moves into them by copying', async () => {
    let target!: ReturnType<typeof prepare>
    const { f, session, mock, root } = await setup('business', m => { target = prepare(m); m.add(m.me.root, 'a.txt', 'a') })
    const moved = await f.move!.run(file('/My Files/a.txt'), file('/My Files/links/Project/b.txt'))
    expect(await text(session, moved)).toBe('a')
    expect(mock.find(target.drive, 'Original/b.txt')).toBeDefined()
    expect(mock.find(root.drive, 'a.txt')).toBeUndefined()
  })
  it('updates the target of a file shortcut and keeps the reference to the shortcut', async () => {
    const { f, session, mock, root } = await setup()
    const target = mock.add(mock.addDrive('Library').root, 'real.txt', 'old')
    mock.shortcut(root, 'link.txt', target)
    const before = await f.stat(file('/My Files/link.txt'))
    const { ref } = await f.write!(before, bufferStream('new'), { size: 3, exists: true })
    expect(target.data.toString()).toBe('new')
    expect(ref).toMatchObject({ path: '/My Files/link.txt', fileId: before.fileId })
    expect(names(await listAll(session, folder('/My Files')))).toEqual(['link.txt'])
  })
})

describe('broken entries', () => {
  it('reports a shortcut whose target is gone instead of trying forever', async () => {
    const { session, f, mock, root } = await setup()
    const library = mock.addDrive('Library')
    const target = mock.add(library.root, 'Original')
    mock.shortcut(root, 'Project', target)
    const [item] = await listAll(session, folder('/My Files'))
    library.items.delete(target.id)
    mock.log.length = 0
    await expect(listAll(session, item!)).rejects.toMatchObject({ code: 'not-found' })
    await expect(listAll(session, folder('/My Files/Project'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(f.stat(folder('/My Files/Project/sub'))).rejects.toMatchObject({ code: 'not-found' })
    expect(mock.log.length).toBeLessThan(20)
  }, 5000)
  it('writes to the folder that has the name now, although another session has renamed the one it knows', async () => {
    const { session, f, mock, root, another } = await setup()
    mock.add(root, 'dir')
    await listAll(session, folder('/My Files'))
    const { features: other } = await another()
    await other.move!.run(folder('/My Files/dir'), folder('/My Files/dir (old)'))
    await other.mkdir!(folder('/My Files/dir'))
    const later = Date.now() + 15_000
    vi.spyOn(Date, 'now').mockImplementation(() => later)
    try {
      await put(session, '/My Files/dir/a.txt', 'a')
      await f.mkdir!(folder('/My Files/dir/sub'))
    } finally { vi.restoreAllMocks() }
    expect(mock.find(root.drive, 'dir/a.txt')).toBeDefined()
    expect(mock.find(root.drive, 'dir/sub')).toBeDefined()
    expect(mock.find(root.drive, 'dir (old)/a.txt')).toBeUndefined()
  })
})

describe('listing', () => {
  it('follows pages and maps the attributes', async () => {
    const { session, mock, root } = await setup()
    mock.pageSize = 2
    for (let i = 0; i < 5; i++) mock.add(root, `f${i}`, 'x'.repeat(i))
    mock.add(root, 'Notebook', undefined, 'package')
    const f1 = mock.find(root.drive, 'f1')!
    f1.fileModified = '2020-02-03T04:05:06Z'; f1.fileCreated = '0001-01-01T00:00:00Z'; f1.checkedOut = true
    const items = await listAll(session, folder('/My Files'))
    expect(names(items)).toEqual(['Notebook', 'f0', 'f1', 'f2', 'f3', 'f4'])
    expect(mock.requests(/^GET .*children/).length).toBe(3)
    const item = items.find(i => i.name === 'f1')!
    expect(item).toMatchObject({ type: 'file', attributes: { size: 1, modified: Date.UTC(2020, 1, 3, 4, 5, 6), owner: 'Megan Bowen', lockToken: 'checkout', contentType: 'application/octet-stream', checksum: { algorithm: 'quickxor' } } })
    expect(item.attributes.created).toBeUndefined()
    expect(item.attributes.link).toMatch(/^https:/)
    expect(items.find(i => i.name === 'Notebook')).toMatchObject({ type: 'directory', attributes: { custom: { 'onedrive.package': 'oneNote' } } })
  })
  it('opens notebooks like folders', async () => {
    const { session, mock, root } = await setup()
    mock.add(mock.add(root, 'Notebook', undefined, 'package'), 'Section.one', 'one')
    const [notebook] = await listAll(session, folder('/My Files'))
    expect(names(await listAll(session, notebook!))).toEqual(['Section.one'])
    expect(await text(session, file('/My Files/Notebook/Section.one'))).toBe('one')
  })
  it('notices that another client replaced a folder', async () => {
    const { session, f, mock, root } = await setup()
    const old = mock.add(root, 'dir')
    const [ref] = await listAll(session, folder('/My Files'))
    root.drive.items.delete(old.id)
    mock.add(mock.add(root, 'dir'), 'fresh.txt', 'fresh')
    expect(names(await listAll(session, ref!))).toEqual(['fresh.txt'])
    root.drive.items.delete(mock.find(root.drive, 'dir')!.id)
    mock.add(root, 'dir')
    await f.mkdir!(folder('/My Files/dir/new'))
    expect(mock.find(root.drive, 'dir/new')).toBeDefined()
  })
  it('stores forbidden names under look-alikes and still finds them', async () => {
    const { session, f, mock, root } = await setup()
    const { ref } = await put(session, '/My Files/what?.txt', 'x')
    expect(ref.path).toBe('/My Files/what？.txt')
    expect(mock.find(root.drive, 'what？.txt')).toBeDefined()
    expect(await text(session, file('/My Files/what?.txt'))).toBe('x')
    expect((await f.mkdir!(folder('/My Files/a:b'))).path).toBe('/My Files/a：b')
    await put(session, '/My Files/a:b/c.txt', 'c')
    expect(names(await listAll(session, folder('/My Files/a:b')))).toEqual(['c.txt'])
    await expect(put(session, '/My Files/con', 'x')).rejects.toMatchObject({ code: 'invalid-filename' })
  })
})

describe('download', () => {
  it('sends the range to the download address only', async () => {
    const { session, mock, root } = await setup()
    mock.add(root, 'a.txt', '0123456789')
    expect(await text(session, file('/My Files/a.txt'), { offset: 2, length: 3 })).toBe('234')
    expect(mock.requests(/\/content$/)[0]!.headers.range).toBeUndefined()
    expect(mock.requests(/\/download\//)[0]!.headers.range).toBe('bytes=2-4')
    mock.ignoreRanges = true
    expect(await text(session, file('/My Files/a.txt'), { offset: 2, length: 3 })).toBe('234')
    expect(await text(session, file('/My Files/a.txt'), { offset: 8 })).toBe('89')
    mock.ignoreRanges = false
    expect(await text(session, file('/My Files/a.txt'), { offset: 10 })).toBe('')
  })
})

describe('interrupted downloads', () => {
  it('are reported as errors of the application', async () => {
    const { session, mock, root } = await setup()
    mock.add(root, 'large', randomBytes(8 * 1024 * 1024))
    mock.cutDownload = 100_000
    for (const o of [{}, { offset: 5 }]) await expect(session.features.read(file('/My Files/large'), o).then(readAll)).rejects.toMatchObject({ name: 'BackendError', code: 'connection-lost', path: '/My Files/large' })
    mock.cutDownload = undefined
    const controller = new AbortController()
    const stream = await session.features.read(file('/My Files/large'), { signal: controller.signal })
    await new Promise(r => stream.once('readable', r))
    controller.abort()
    await expect(readAll(stream)).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
  })
})

describe('upload', () => {
  const slow = (data: Buffer, size: number) => Readable.from((function* () { for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size) })(), { objectMode: false })
  it('writes dates together with the content', async () => {
    const { session, mock, f, root } = await setup()
    const modified = Date.UTC(2021, 4, 6, 7, 8, 9), created = Date.UTC(2020, 0, 1)
    await put(session, '/My Files/a.txt', 'one', { modified, created })
    expect((await f.stat(file('/My Files/a.txt'))).attributes).toMatchObject({ modified, created, size: 3 })
    expect(mock.requests(/^PATCH/)).toHaveLength(0)
    await put(session, '/My Files/empty', '', { modified })
    expect((await f.stat(file('/My Files/empty'))).attributes).toMatchObject({ modified, size: 0 })
    expect(mock.find(root.drive, 'empty')!.versions).toHaveLength(0)
  })
  it('announces the size to OneDrive for home only', async () => {
    const { session, mock } = await setup('personal')
    await put(session, '/My Files/a.txt', 'one', { modified: 1 })
    expect(JSON.parse(mock.requests(/createUploadSession/)[0]!.body)).toMatchObject({ item: { fileSize: 3 } })
    mock.me.quota.used = mock.me.quota.total - 1
    await expect(put(session, '/My Files/b.txt', 'two', { modified: 1 })).rejects.toMatchObject({ code: 'quota-exceeded' })
  })
  it('splits files of any and of unknown size', async () => {
    const { mock, f, root } = await setup('business', undefined, { options: { 'onedrive.upload.multipart.size': String(UNIT) } })
    for (const size of [undefined, 2 * UNIT + 7, 2 * UNIT]) {
      const data = randomBytes(size ?? 3 * UNIT + 1)
      mock.log.length = 0
      await f.write!(file('/My Files/big'), slow(data, 70_001), size === undefined ? {} : { size })
      expect(mock.find(root.drive, 'big')!.data.equals(data)).toBe(true)
      expect(mock.requests(/^PUT .*\/up\//).map(r => r.headers['content-length'])).toEqual(size === undefined ? [UNIT, UNIT, UNIT, 1].map(String) : size % UNIT ? [UNIT, UNIT, 7].map(String) : [UNIT, UNIT].map(String))
    }
    await f.write!(file('/My Files/small'), slow(Buffer.from('small'), 2), {})
    await f.write!(file('/My Files/none'), slow(Buffer.alloc(0), 1), {})
    expect(mock.find(root.drive, 'small')!.data.toString()).toBe('small')
    expect(mock.find(root.drive, 'none')!.data).toHaveLength(0)
    await expect(f.write!(file('/My Files/bad'), Readable.from((async function* () { yield Buffer.from('a'); throw Object.assign(new Error('disk'), { code: 'EIO' }) })(), { objectMode: false }), {})).rejects.toMatchObject({ code: 'local-io' })
    expect((await readdir(tmpdir())).filter(n => n.startsWith('uploadduck-onedrive-'))).toEqual([])
  })
  it('continues after interruptions where the server left off', async () => {
    const { mock, f, root } = await setup('business', undefined, { options: { 'onedrive.upload.multipart.size': String(UNIT) } })
    const data = randomBytes(3 * UNIT + 5)
    let puts = 0
    // The second range does not arrive; the reply to the third one is lost.
    mock.intercept = r => /^\/up/.test(r.path) && r.method === 'PUT' && ++puts === 2 ? 'drop' : undefined
    mock.after = r => /^\/up/.test(r.path) && r.method === 'PUT' && puts === 4 ? 'drop' : undefined
    await f.write!(file('/My Files/big'), bufferStream(data), { size: data.length })
    expect(mock.find(root.drive, 'big')!.data.equals(data)).toBe(true)
    expect(puts).toBe(5)
  })
  it('recognises a completed upload when the last reply was lost', async () => {
    const { mock, f, root } = await setup()
    mock.after = r => /^\/up/.test(r.path) && r.method === 'PUT' ? 'drop' : undefined
    const result = await f.write!(file('/My Files/a.txt'), bufferStream('content'), { size: 7, modified: 1000 })
    expect(result.attributes.size).toBe(7)
    expect(mock.requests(/^PUT .*\/up/)).toHaveLength(1)
    // An older file with this name must not be mistaken for the upload.
    mock.intercept = r => { if (/^\/up/.test(r.path) && r.method === 'PUT') { mock.uploads.clear(); return 'drop' } return undefined }
    await expect(f.write!(file('/My Files/a.txt'), bufferStream('CONTENT'), { size: 7, modified: 1000 })).rejects.toMatchObject({ code: 'retriable' })
    expect(mock.find(root.drive, 'a.txt')!.data.toString()).toBe('content')
  })
  it('cleans up after cancellation and wrong sizes', async () => {
    const { mock, f, root } = await setup('business', undefined, { options: { 'onedrive.upload.multipart.size': String(UNIT) } })
    const controller = new AbortController()
    const endless = Readable.from((async function* () { yield randomBytes(UNIT); setTimeout(() => controller.abort(), 100); await new Promise(() => {}) })(), { objectMode: false })
    await expect(f.write!(file('/My Files/x'), endless, { size: 5 * UNIT, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    await expect(f.write!(file('/My Files/x'), bufferStream(randomBytes(UNIT + 1)), { size: 5 * UNIT })).rejects.toMatchObject({ code: 'interoperability' })
    await expect(f.write!(file('/My Files/x'), bufferStream(randomBytes(3 * UNIT)), { size: 2 * UNIT })).rejects.toMatchObject({ code: 'interoperability' })
    await expect(f.write!(file('/My Files/x'), bufferStream('abc'), { size: 2 })).rejects.toMatchObject({ code: 'interoperability' })
    await expect(f.write!(file('/My Files/x'), bufferStream('abc'), { size: 0 })).rejects.toMatchObject({ code: 'interoperability' })
    await expect(f.write!(file('/My Files/x'), Readable.from((async function* () { yield Buffer.from('a'); throw Object.assign(new Error('disk'), { code: 'EIO' }) })(), { objectMode: false }), { size: 5 })).rejects.toMatchObject({ code: 'local-io' })
    expect(mock.uploads.size).toBe(0)
    expect(mock.find(root.drive, 'x')?.data.length).toBeUndefined()
  })
  it('discards a session that was opened while the upload was canceled', async () => {
    const { mock, f } = await setup()
    for (const [i, start] of [
      (signal: AbortSignal) => f.multipart!.create(file('/My Files/x'), { size: 2 * UNIT, signal }),
      (signal: AbortSignal) => f.write!(file('/My Files/x'), bufferStream('content'), { size: 7, modified: 1000, signal }),
    ].entries()) {
      const controller = new AbortController()
      // The server carries out the request, but nobody waits for the address of the session anymore.
      mock.intercept = r => { if (r.path.endsWith('/createUploadSession')) controller.abort(); return undefined }
      await expect(start(controller.signal)).rejects.toMatchObject({ code: 'canceled' })
      await expect.poll(() => mock.requests(/^DELETE .*\/up/).length).toBe(i + 1)
      expect([mock.requests(/createUploadSession/).length, mock.uploads.size]).toEqual([i + 1, 0])
    }
  })
  it('notices within the usual time that the server stopped answering, except after the last range', async () => {
    const { mock, f, root } = await setup('business', undefined, { options: { 'onedrive.upload.multipart.size': String(UNIT), 'connection.timeout.seconds': '1' } })
    const data = randomBytes(2 * UNIT)
    let puts = 0
    mock.intercept = r => r.method === 'PUT' && ++puts === 1 ? 'hang' : undefined
    await f.write!(file('/My Files/big'), bufferStream(data), { size: data.length })
    expect(mock.find(root.drive, 'big')!.data.equals(data)).toBe(true)
    expect(puts).toBe(3)
  }, 8000)
  it('starts over when the address of the upload has expired', async () => {
    const { mock, f } = await setup('business', undefined, { options: { 'onedrive.upload.multipart.size': String(UNIT) } })
    // Not a problem of the login, which would end the whole transfer.
    mock.intercept = r => /^\/up/.test(r.path) && r.method !== 'DELETE' ? { status: 401, body: { error: { code: 'unauthenticated', message: 'expired' } } } : undefined
    await expect(f.write!(file('/My Files/big'), bufferStream(randomBytes(2 * UNIT)), { size: 2 * UNIT })).rejects.toMatchObject({ code: 'retriable' })
    const upload = await f.multipart!.create(file('/My Files/big'), { size: 2 * UNIT })
    await expect(f.multipart!.listParts!(upload)).rejects.toMatchObject({ code: 'not-found' })
  })
  it('compares the checksum of the stored file', async () => {
    const { session, mock } = await setup()
    mock.tamper = data => Buffer.concat([data, Buffer.from('!')])
    await expect(put(session, '/My Files/a.txt', 'a')).rejects.toMatchObject({ code: 'checksum-mismatch' })
    await expect(put(session, '/My Files/a.txt', 'a', { modified: 1 })).rejects.toMatchObject({ code: 'checksum-mismatch' })
  })
  it('replaces by id, and by path when the id is gone', async () => {
    const { f, mock, root } = await setup()
    const old = mock.add(root, 'a.txt', '1')
    const ref = await f.stat(file('/My Files/a.txt'))
    await f.write!(ref, bufferStream('2'), { size: 1, exists: true })
    expect(old.data.toString()).toBe('2')
    root.drive.items.delete(old.id)
    await f.write!(ref, bufferStream('3'), { size: 1, exists: true })
    expect(mock.find(root.drive, 'a.txt')!.data.toString()).toBe('3')
  })
})

describe('multipart', () => {
  it('continues in another session after a restart', async () => {
    const { f, mock, root, another } = await setup()
    const mp = f.multipart!
    expect(mp).toMatchObject({ partMultiple: UNIT, parallel: false })
    expect(mp.partSize(1e12) % UNIT).toBe(0)
    const part = mp.partSize(1), data = randomBytes(part + 10)
    const target = file('/My Files/big')
    const upload = JSON.parse(JSON.stringify(await mp.create(target, { size: data.length, modified: 5000 })))
    await mp.uploadPart(upload, 1, bufferStream(data.subarray(0, part)), { offset: 0, size: part })
    const next = (await another()).features.multipart!
    const parts = await next.listParts!(upload)
    expect(parts).toEqual([{ number: 1, size: part }])
    // A repeated part is not sent again.
    await next.uploadPart(upload, 1, bufferStream(data.subarray(0, part)), { offset: 0, size: part })
    parts.push(await next.uploadPart(upload, 2, bufferStream(data.subarray(part)), { offset: part, size: 10 }))
    expect(mock.requests(/^PUT .*\/up/)).toHaveLength(2)
    // The first session completes what the second one has finished.
    const result = await mp.complete(upload, JSON.parse(JSON.stringify(parts)))
    expect(result).toMatchObject({ ref: { path: '/My Files/big' }, attributes: { size: data.length, modified: 5000 } })
    expect(mock.find(root.drive, 'big')!.data.equals(data)).toBe(true)
  })
  it('verifies the content, aborts, and reports expired sessions', async () => {
    const { f, mock } = await setup()
    const mp = f.multipart!
    mock.tamper = () => Buffer.from('other')
    const upload = await mp.create(file('/My Files/x'), { size: 3 })
    const parts = [await mp.uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 3 })]
    await expect(mp.complete(upload, parts)).rejects.toMatchObject({ code: 'checksum-mismatch' })
    const second = await mp.create(file('/My Files/y'), { size: 3 })
    expect(mock.uploads.size).toBe(1)
    await mp.abort(second)
    await mp.abort(second)
    expect(mock.uploads.size).toBe(0)
    await expect(mp.listParts!(second)).rejects.toMatchObject({ code: 'not-found' })
    await expect(mp.uploadPart(second, 1, bufferStream('abc'), { offset: 0, size: 3 })).rejects.toMatchObject({ code: 'not-found' })
  })
})

describe('move and copy', () => {
  it('moves to the root of a drive and into folders', async () => {
    const { f, mock, root } = await setup()
    mock.add(mock.add(root, 'dir'), 'a.txt', 'a')
    expect(await f.move!.run(file('/My Files/dir/a.txt'), file('/My Files/b.txt'))).toMatchObject({ path: '/My Files/b.txt', attributes: { size: 1 } })
    await f.move!.run(file('/My Files/b.txt'), file('/My Files/dir/b.txt'))
    expect(mock.find(root.drive, 'dir/b.txt')).toBeDefined()
  })
  it('keeps the replaced file in the recycle bin', async () => {
    const { f, mock, root } = await setup()
    mock.add(root, 'a.txt', 'a'); mock.add(root, 'b.txt', 'b')
    await expect(f.move!.run(file('/My Files/a.txt'), file('/My Files/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
    await f.move!.run(file('/My Files/a.txt'), file('/My Files/b.txt'), { overwrite: true })
    expect(mock.find(root.drive, 'b.txt')!.data.toString()).toBe('a')
    expect(root.drive.recycled.map(i => i.data.toString())).toEqual(['b'])
  })
  it('never deletes the source together with the folder it replaces', async () => {
    for (const kind of ['move', 'copy'] as const) {
      const { f, mock, root } = await setup()
      const dir = mock.add(root, 'dir')
      mock.add(mock.add(dir, 'sub'), 'x.txt', 'x'); mock.add(dir, 'sibling', 's')
      await expect(f[kind]!.run(folder('/My Files/dir/sub'), folder('/My Files/Dir'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
      expect(mock.find(root.drive, 'dir/sub/x.txt')).toBeDefined()
      expect(mock.find(root.drive, 'dir/sibling')).toBeDefined()
    }
  })
  it('leaves the existing file in place when it cannot be replaced', async () => {
    const { f, session, mock, root } = await setup()
    mock.add(root, 'a.txt', 'a'); mock.add(root, 'b.txt', 'b')
    const { id } = mock.find(root.drive, 'a.txt')!
    let attempts = 0
    mock.intercept = r => r.method === 'PATCH' && r.path.endsWith(id) && ++attempts === 2 ? { status: 403, body: { error: { code: 'accessDenied', message: 'no' } } } : undefined
    await expect(f.move!.run(file('/My Files/a.txt'), file('/My Files/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
    expect(names(await listAll(session, folder('/My Files')))).toEqual(['a.txt', 'b.txt'])
    expect(mock.find(root.drive, 'b.txt')!.data.toString()).toBe('b')
    expect(root.drive.recycled).toEqual([])
  })
  it('leaves the existing folder in place when it is cancelled or the connection breaks', async () => {
    const { f, session, mock, root } = await setup('personal')
    mock.add(mock.add(root, 'src'), 'new.txt', 'n'); mock.add(mock.add(root, 'dst'), 'old.txt', 'o')
    const intact = async () => {
      expect(names(await listAll(session, folder('/My Files')))).toEqual(['dst', 'src'])
      expect(mock.find(root.drive, 'dst/old.txt')!.data.toString()).toBe('o')
      expect(root.drive.recycled).toEqual([])
    }
    const controller = new AbortController()
    mock.intercept = r => { if (r.method === 'PATCH') controller.abort(); return undefined }
    await expect(f.copy!.run(folder('/My Files/src'), folder('/My Files/dst'), { overwrite: true, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    await intact()
    // Nobody can tell whether the folder has stepped aside.
    let patches = 0
    mock.intercept = r => patches === 1 && r.method === 'GET' ? 'drop' : undefined
    mock.after = r => r.method === 'PATCH' && ++patches === 1 ? 'drop' : undefined
    await expect(f.copy!.run(folder('/My Files/src'), folder('/My Files/dst'), { overwrite: true })).rejects.toMatchObject({ code: 'connection-lost' })
    mock.intercept = undefined
    await intact()
  })
  it('recognises its own changes after lost replies', async () => {
    const { f, session, mock, root } = await setup()
    mock.add(root, 'a.txt', 'a'); mock.add(root, 'b.txt', 'b'); mock.add(root, 'dir')
    // Every change is made, but none is confirmed.
    mock.after = r => r.method === 'PATCH' ? 'drop' : undefined
    expect(await f.move!.run(file('/My Files/a.txt'), file('/My Files/dir/a.txt'))).toMatchObject({ path: '/My Files/dir/a.txt' })
    // A missing reply to the refusal is no permission to replace.
    await expect(f.move!.run(file('/My Files/dir/a.txt'), file('/My Files/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'connection-lost' })
    expect(names(await listAll(session, folder('/My Files')))).toEqual(['b.txt', 'dir'])
    let patches = 0
    mock.after = r => r.method === 'PATCH' && ++patches > 1 ? 'drop' : undefined
    await f.move!.run(file('/My Files/dir/a.txt'), file('/My Files/b.txt'), { overwrite: true })
    expect(names(await listAll(session, folder('/My Files')))).toEqual(['b.txt', 'dir'])
    expect(mock.find(root.drive, 'b.txt')!.data.toString()).toBe('a')
    expect(patches).toBe(3)
  })
  it('says where the replaced file is when it cannot be put back', async () => {
    const { f, mock, root } = await setup()
    mock.add(root, 'a.txt', 'a'); mock.add(root, 'b.txt', 'b')
    let patches = 0
    mock.intercept = r => r.method === 'PATCH' && ++patches > 2 ? { status: 403, body: { error: { code: 'accessDenied', message: 'no' } } } : undefined
    await expect(f.move!.run(file('/My Files/a.txt'), file('/My Files/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/“b\.txt\.\w+”/) as string })
    expect([...root.drive.items.values()].map(i => i.data.toString()).sort()).toEqual(['', 'a', 'b'])
  })
  it('puts a shortcut back under its own name', async () => {
    const { session, f, mock, root } = await setup()
    mock.add(root, 'a.txt', 'a')
    mock.shortcut(root, 'Project', mock.add(mock.addDrive('Library').root, 'Original'))
    const [source] = (await listAll(session, folder('/My Files'))).filter(i => i.name === 'a.txt')
    const { id } = mock.find(root.drive, 'a.txt')!
    let attempts = 0
    mock.intercept = r => r.method === 'PATCH' && r.path.endsWith(id) && ++attempts === 2 ? { status: 403, body: { error: { code: 'accessDenied', message: 'no' } } } : undefined
    await expect(f.move!.run(source!, file('/My Files/Project'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
    expect(names(await listAll(session, folder('/My Files')))).toEqual(['Project', 'a.txt'])
  })
  it('does not replace a file by itself', async () => {
    const { f, mock, root } = await setup()
    mock.add(root, 'a.txt', 'a')
    await expect(f.copy!.run(file('/My Files/a.txt'), file('/My Files/A.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(mock.requests(/\/copy/)).toEqual([])
  })
  it('changes the case of a name', async () => {
    const { f, mock, root } = await setup()
    mock.add(root, 'readme.txt', 'x')
    expect((await f.move!.run(file('/My Files/readme.txt'), file('/My Files/README.txt'), { overwrite: true })).name).toBe('README.txt')
    expect(root.drive.recycled).toHaveLength(0)
  })
  it('follows the monitor of a copy', async () => {
    const { f, session, mock, root } = await setup()
    mock.add(root, 'a.txt', 'a'); mock.add(root, 'b.txt', 'b')
    await expect(f.copy!.run(file('/My Files/a.txt'), file('/My Files/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
    await f.copy!.run(file('/My Files/a.txt'), file('/My Files/b.txt'), { overwrite: true })
    expect(await text(session, file('/My Files/b.txt'))).toBe('a')
    mock.monitorRedirects = true
    mock.copyPolls = 0
    expect(await f.copy!.run(file('/My Files/a.txt'), file('/My Files/c.txt'))).toMatchObject({ path: '/My Files/c.txt', attributes: { size: 1 } })
    const signal = AbortSignal.timeout(200)
    mock.copyPolls = 1000
    await expect(f.copy!.run(file('/My Files/a.txt'), file('/My Files/d.txt'), { signal })).rejects.toMatchObject({ code: 'canceled' })
  })
  it('replaces folders and files of OneDrive for home', async () => {
    const { f, mock, root } = await setup('personal')
    mock.add(mock.add(root, 'src'), 'new.txt', 'n'); mock.add(mock.add(root, 'dst'), 'old.txt', 'o')
    await f.copy!.run(folder('/My Files/src'), folder('/My Files/dst'), { overwrite: true })
    expect(mock.find(root.drive, 'dst/new.txt')).toBeDefined()
    expect(mock.find(root.drive, 'dst/old.txt')).toBeUndefined()
  })
})

describe('delete', () => {
  it('separates the recycle bin from permanent deletion', async () => {
    const { f, mock, root } = await setup()
    for (const n of ['a', 'b', 'c']) mock.add(root, n, n)
    await f.delete!.trash!([file('/My Files/a')])
    await f.delete!.run([file('/My Files/b')])
    expect(root.drive.recycled.map(i => i.name)).toEqual(['a'])
    expect(root.drive.purged).toEqual(['b'])
    mock.supportsPermanentDelete = false
    await f.delete!.run([file('/My Files/c')])
    expect(root.drive.recycled.map(i => i.name)).toEqual(['a', 'c'])
  })
  it('deletes items of OneDrive for home, which does not support permanent deletion', async () => {
    const { session, f, mock, root } = await setup('personal')
    for (const n of ['a', 'b', 'c']) mock.add(root, n, n)
    const [first, ...others] = await listAll(session, folder('/My Files'))
    await f.delete!.run([first!])
    await f.delete!.run(others)
    expect(root.drive.recycled).toHaveLength(3)
    expect(mock.requests(/permanentDelete/)).toEqual([])
  })
  it('batches, repeats throttled entries and skips children of deleted folders', async () => {
    const { session, f, mock, root } = await setup()
    const dir = mock.add(root, 'dir')
    mock.add(dir, 'child', 'x')
    for (let i = 0; i < 24; i++) mock.add(root, `f${i}`, 'x')
    const items = [...await listAll(session, folder('/My Files')), ...await listAll(session, folder('/My Files/dir'))]
    let refused = 0
    mock.intercept = r => r.batched && r.method === 'DELETE' && refused < 3 ? (refused++, { status: 429, headers: { 'Retry-After': '0.1' }, body: { error: { code: 'activityLimitReached', message: 'slow down' } } }) : undefined
    const deleted: string[] = []
    await f.delete!.trash!(items, { onDeleted: i => deleted.push(i.path) })
    expect(deleted.sort()).toEqual(items.map(i => i.path).sort())
    expect(root.drive.recycled).toHaveLength(25)
    expect(mock.requests(/^POST .*\$batch/)).toHaveLength(3)
  })
  it('does not mistake its own deletions for missing files after a lost reply', async () => {
    const { session, f, mock, root } = await setup('business', undefined, { options: { 'connection.retry': '1' } })
    for (const n of ['a', 'b', 'c']) mock.add(root, n, n)
    const [first, ...others] = await listAll(session, folder('/My Files'))
    const deleted: string[] = [], onDeleted = (i: PathRef) => { deleted.push(i.path) }
    let lost = 0
    mock.after = r => !r.batched && (r.method === 'DELETE' || r.path.endsWith('/$batch')) && lost++ % 2 === 0 ? 'drop' : undefined
    await f.delete!.trash!([first!], { onDeleted })
    await f.delete!.trash!(others, { onDeleted })
    expect(deleted).toEqual(['/My Files/a', '/My Files/b', '/My Files/c'])
    expect(lost).toBe(4)
    mock.after = undefined
    await expect(f.delete!.trash!([first!])).rejects.toMatchObject({ code: 'not-found' })
  })
  it('reports what was deleted when one item fails', async () => {
    const { session, f, mock, root } = await setup()
    for (const n of ['a', 'b', 'c']) mock.add(root, n, n)
    const items = await listAll(session, folder('/My Files'))
    root.drive.items.delete(mock.find(root.drive, 'b')!.id)
    const deleted: string[] = []
    await expect(f.delete!.trash!(items, { onDeleted: i => deleted.push(i.path) })).rejects.toMatchObject({ code: 'not-found', path: '/My Files/b' })
    expect(deleted.sort()).toEqual(['/My Files/a', '/My Files/c'])
  })
})

describe('versions, links, locks, quota', () => {
  it('lists, reads and restores versions', async () => {
    const { session, f } = await setup()
    for (const c of ['one', 'two!', 'three']) await put(session, '/My Files/a.txt', c)
    const versions = await f.versioning!.versions(file('/My Files/a.txt'))
    expect(versions.map(v => [v.versionId, v.attributes.size, v.attributes.previousVersion])).toEqual([['2.0', 4, true], ['1.0', 3, true]])
    expect(await text(session, versions[1]!)).toBe('one')
    expect((await f.stat(versions[0]!)).attributes.size).toBe(4)
    await f.versioning!.revert!(versions[1]!)
    expect(await text(session, file('/My Files/a.txt'))).toBe('one')
    expect(await f.versioning!.versions(file('/My Files/a.txt'))).toHaveLength(3)
    await expect(f.delete!.run([versions[0]!])).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('creates links with password and expiry on OneDrive for home', async () => {
    const { f, mock, root } = await setup('personal')
    const item = mock.add(root, 'a.txt', 'a')
    expect(f.share).toMatchObject({ password: true })
    expect(f.share!.recipients).toBeUndefined()
    expect(f.lock).toBeUndefined()
    const expires = Date.UTC(2030, 0, 2, 3, 4, 5)
    const link = await f.share!.download!.create(file('/My Files/a.txt'), { password: 'pw', expires: expires + 678 })
    expect(link).toMatchObject({ kind: 'share', expires })
    expect(link.url).toMatch(/^https:/)
    expect(item.permissions).toMatchObject([{ type: 'view', scope: 'anonymous', password: 'pw' }])
    mock.ignorePassword = true
    await expect(f.share!.download!.create(file('/My Files/a.txt'), { password: 'pw' })).rejects.toMatchObject({ code: 'unsupported' })
    expect(item.permissions).toHaveLength(1)
  })
  it('creates links for an organization', async () => {
    const { f, mock, root } = await setup()
    const dir = mock.add(root, 'dir')
    expect(f.share!.password).toBe(false)
    expect((await f.share!.recipients!(folder('/My Files/dir'))).map(c => c.id)).toEqual(['anonymous', 'organization'])
    await f.share!.download!.create(folder('/My Files/dir'), { recipient: 'organization' })
    expect(dir.permissions).toMatchObject([{ type: 'view', scope: 'organization' }])
    // There are no links that only accept files. One to edit the folder would let everybody read and delete its contents.
    expect(f.share!.upload).toBeUndefined()
    expect(f.share!.download!.supported(folder('/My Files'))).toBe(false)
  })
  it('checks files out and in', async () => {
    const { f, mock, root } = await setup()
    const item = mock.add(root, 'a.txt', 'a')
    const token = await f.lock!.lock(file('/My Files/a.txt'))
    expect(item.checkedOut).toBe(true)
    expect((await f.stat(file('/My Files/a.txt'))).attributes.lockToken).toBe(token)
    mock.lockedByOther = true
    await expect(f.delete!.trash!([file('/My Files/a.txt')])).rejects.toMatchObject({ code: 'locked' })
    await f.lock!.unlock(file('/My Files/a.txt'), token)
    expect(item.checkedOut).toBe(false)
  })
  it('reports the quota, web address and checksum', async () => {
    const { f, mock, root } = await setup()
    mock.me.quota.used = 300
    mock.add(root, 'a.txt', 'Hello')
    expect(await f.quota!()).toEqual({ used: 300, available: 999_999_700 })
    expect(await f.quota!({ path: file('/My Files/a.txt') })).toEqual({ used: 300, available: 999_999_700 })
    expect(await f.urls!(await f.stat(file('/My Files/a.txt')))).toMatchObject([{ kind: 'web', url: 'https://contoso.sharepoint.com/a.txt' }])
    expect(await f.checksum!(file('/My Files/a.txt'))).toMatchObject({ algorithm: 'quickxor' })
    expect(await f.checksum!(file('/My Files/a.txt'), 'md5')).toBeUndefined()
  })
})

describe('search', () => {
  it.each([false, true])('returns paths below the folder (results without paths: %s)', async withoutPath => {
    const { session, f, mock, root } = await setup()
    mock.searchWithoutPath = withoutPath
    mock.pageSize = 2
    const a = mock.add(root, '100% done #1'), b = mock.add(a, "it's")
    for (const d of [root, a, b]) mock.add(d, "o'report.txt", 'r')
    const search = async (path: string) => { const out: RemoteItem[] = []; for await (const c of f.search!(folder(path), "O'Rep")) out.push(...c); return out }
    const paths = (await search('/')).map(i => i.path).sort()
    expect(paths).toEqual(["/My Files/100% done #1/it's/o'report.txt", "/My Files/100% done #1/o'report.txt", "/My Files/o'report.txt"])
    const below = await search("/My Files/100% done #1/it's")
    expect(below.map(i => i.path)).toEqual([paths[0]])
    expect(await text(session, below[0]!)).toBe('r')
  })
})

describe('throttling', () => {
  const refuse = (mock: GraphMock, times: number, status = 429, wait = '0.3') => {
    let n = 0
    mock.intercept = r => r.origin === 'graph' && n < times ? (n++, { status, headers: { 'retry-after': wait }, body: { error: { code: 'activityLimitReached', message: 'x' } } }) : undefined
  }
  it('waits as long as the server asks, whatever the method', async () => {
    const { session, f, mock, root } = await setup()
    refuse(mock, 2)
    const start = Date.now()
    await f.mkdir!(folder('/My Files/dir'))
    expect(Date.now() - start).toBeGreaterThanOrEqual(590)
    refuse(mock, 1, 503)
    await put(session, '/My Files/dir/a.txt', 'a')
    expect(mock.find(root.drive, 'dir/a.txt')!.data.toString()).toBe('a')
  })
  it('holds back other requests during the pause', async () => {
    const { f, mock } = await setup()
    refuse(mock, 1)
    const first = f.quota!()
    await new Promise(r => setTimeout(r, 100))
    mock.log.length = 0
    const second = f.quota!()
    await new Promise(r => setTimeout(r, 100))
    expect(mock.log).toHaveLength(0)
    await Promise.all([first, second])
    expect(mock.log).toHaveLength(2)
  })
  it('can be canceled and reports very long pauses', async () => {
    const { f, mock } = await setup()
    refuse(mock, 1, 429, '3600')
    await expect(f.quota!()).rejects.toMatchObject({ code: 'retriable', retryAfter: 3_600_000 })
    refuse(mock, 1, 429, '100')
    await expect(f.quota!({ signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ code: 'canceled' })
  })
  it('neither waits for hours nor ignores cancellation while it replaces something', async () => {
    const { f, session, mock, root } = await setup('business', undefined, { options: { 'connection.retry': '1' } })
    mock.add(root, 'a.txt', 'a'); mock.add(root, 'b.txt', 'b')
    const throttle = (wait: string) => { let n = 0; mock.intercept = r => r.method === 'PATCH' && ++n === 2 ? { status: 429, headers: { 'retry-after': wait }, body: { error: { code: 'activityLimitReached', message: 'x' } } } : undefined }
    const run = (signal?: AbortSignal) => f.move!.run(file('/My Files/a.txt'), file('/My Files/b.txt'), { overwrite: true, ...(signal && { signal }) })
    throttle('3600')
    await expect(run()).rejects.toMatchObject({ code: 'retriable', retryAfter: 3_600_000 })
    throttle('100')
    await expect(run(AbortSignal.timeout(200))).rejects.toMatchObject({ code: 'canceled' })
    expect(root.drive.items.size).toBe(3)
    expect(mock.find(root.drive, 'b.txt')!.data.toString()).toBe('b')
    await session.close()
  }, 5000)
  it('ends the pause when the session is closed', async () => {
    const { session, f, mock } = await setup()
    refuse(mock, 1, 429, '100')
    const pending = expect(f.quota!()).rejects.toMatchObject({ code: 'canceled' })
    await new Promise(r => setTimeout(r, 100))
    await session.close()
    await pending
  }, 3000)
  it('does not repeat changes after other failures', async () => {
    const { f, mock } = await setup('business', undefined, { options: { 'connection.retry': '2' } })
    mock.intercept = r => r.method === 'POST' ? { status: 500, body: { error: { code: 'generalException', message: 'x' } } } : undefined
    await expect(f.mkdir!(folder('/My Files/dir'))).rejects.toMatchObject({ code: 'retriable' })
    expect(mock.requests(/^POST/)).toHaveLength(1)
  })
})
