import { createHash, randomBytes } from 'node:crypto'
import { readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { MultipartFeature, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { LOGIN, PASSWORD, startCloud, USER } from './server.ts'
import type { Cloud } from './server.ts'
import { connected, get, MIB, open, put } from './support.ts'
import { hasPython } from './wsgidav.ts'

if (!hasPython) console.warn('Skipping the Nextcloud tests: .venv-test is missing')
const FILES = `/cloud/remote.php/dav/files/${USER}`
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex')
const sha1 = (b: Buffer | string) => ({ algorithm: 'sha1' as const, hash: createHash('sha1').update(b).digest('hex') })
const MODIFIED = Date.UTC(2021, 4, 6, 7, 8, 9)

describe.runIf(hasPython)('Nextcloud', () => {
  let cloud: Cloud
  let s: Session
  beforeAll(async () => { cloud = await startCloud({ kind: 'nextcloud', base: '/cloud' }); s = await connected(cloud) })
  afterAll(async () => { await s?.close(); await cloud?.close() })
  beforeEach(() => { cloud.take(); cloud.clearFaults() })

  conformance('Nextcloud', { connect: () => connected(cloud) })

  describe('login', () => {
    it('finds the subfolder and the user id behind a login name', async () => {
      const { session, context } = open(cloud)
      await session.connect()
      expect(await session.features.home()).toEqual({ path: '/', type: 'directory' })
      expect(cloud.log.some(r => r.method === 'PROPFIND' && r.path === `${FILES}/` && r.status === 207)).toBe(true)
      expect(context.saved).toMatchObject([{ username: LOGIN }])
      const text = context.lines.map(l => l.line).join('\n')
      expect(text).not.toContain(PASSWORD)
      expect(text).not.toContain(Buffer.from(`${LOGIN}:${PASSWORD}`).toString('base64'))
      await session.close()
    })
    it('never sends credentials before the server is identified', async () => {
      await (await connected(cloud)).close()
      expect(cloud.log.filter(r => r.path.endsWith('/status.php')).every(r => r.headers.authorization === undefined)).toBe(true)
    })
    it('asks again after a wrong password and mentions app passwords', async () => {
      const { session, context } = open(cloud, { context: { credentials: { username: LOGIN, password: 'wrong' }, answers: [{ username: LOGIN, password: PASSWORD }] } })
      await session.connect()
      expect(context.prompts).toHaveLength(1)
      expect(context.prompts[0]!.reason).toMatch(/app password/)
      await session.close()
    })
    it('takes the folder of the installation from the path of the bookmark', async () => {
      const session = await connected(cloud, { host: { defaultPath: '/cloud/remote.php/webdav' } })
      expect(cloud.log.filter(r => r.path.endsWith('status.php')).map(r => r.path)).toEqual(['/cloud/status.php'])
      await put(session, '/alias.txt', 'alias')
      // The address of the bookmark and the short path show the same file.
      expect((await listAll(session, folder('/cloud/remote.php/webdav'))).map(i => i.path)).toContain('/cloud/remote.php/webdav/alias.txt')
      expect(await get(session, file('/cloud/remote.php/webdav/alias.txt'))).toBe('alias')
      expect(await get(session, file(`${FILES}/alias.txt`))).toBe('alias')
      await session.close()
    })
    it('accepts the path without a leading slash, as the documentation writes it', async () => {
      const session = await connected(cloud, { host: { defaultPath: 'cloud/remote.php/webdav' } })
      expect(cloud.log.filter(r => r.path.endsWith('status.php'))).toHaveLength(1)
      await session.close()
    })
    it('reports an address without Nextcloud', async () => {
      await expect(connected(cloud, { host: { defaultPath: '/other/remote.php/webdav' } })).rejects.toMatchObject({ code: 'not-found', message: expect.stringContaining('subfolder') })
    })
    it('reports maintenance', async () => {
      cloud.fault(r => r.path === '/cloud/status.php', { status: 200, body: JSON.stringify({ installed: true, maintenance: true, versionstring: '31.0.2' }) })
      const { session } = open(cloud, { host: { defaultPath: '/cloud/remote.php/webdav' } })
      await expect(session.connect()).rejects.toMatchObject({ code: 'retriable', message: expect.stringContaining('maintenance') })
      await session.connect()
      await session.close()
    })
  })

  describe('files', () => {
    it('maps vendor properties', async () => {
      const content = 'properties'
      await s.features.mkdir!(folder('/props'))
      const result = await put(s, '/props/a.txt', content, { modified: MODIFIED, created: MODIFIED - 86_400_000, checksum: sha1(content) })
      const item = await s.features.stat(file('/props/a.txt'))
      expect(result.ref.fileId).toBe(item.fileId)
      expect(result.attributes).toMatchObject({ size: 10, modified: MODIFIED })
      expect(item.attributes).toMatchObject({ size: 10, modified: MODIFIED, created: MODIFIED - 86_400_000, checksum: sha1(content), readable: true, writable: true, link: `${cloud.origin}/cloud/index.php/f/${item.fileId}` })
      // The date came with the upload, nothing had to be repaired afterwards.
      expect(cloud.log.some(r => r.method === 'PROPPATCH')).toBe(false)
      const [dir] = (await listAll(s, folder('/'))).filter(i => i.name === 'props')
      expect(dir).toMatchObject({ type: 'directory', attributes: { size: 10, writable: true } })
      expect(dir!.attributes.created).toBeUndefined()
      expect(await s.features.checksum!(file('/props/a.txt'))).toEqual(sha1(content))
      expect(await s.features.checksum!(file('/props/a.txt'), 'md5')).toBeUndefined()
      await put(s, '/props/readonly.txt', 'x')
      expect((await s.features.stat(file('/props/readonly.txt'))).attributes.writable).toBe(false)
    })
    it('compares the hash calculated by the server', async () => {
      expect(s.features.checksumAlgorithm).toBe('sha1')
      await expect(put(s, '/damaged.txt', 'received', { checksum: sha1('sent') })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    })
    it('changes dates later', async () => {
      await put(s, '/dates.txt', 'x')
      await s.features.timestamps!.set(file('/dates.txt'), { modified: MODIFIED, created: MODIFIED - 1000 })
      expect((await s.features.stat(file('/dates.txt'))).attributes).toMatchObject({ modified: MODIFIED, created: MODIFIED - 1000 })
    })
    it('reads back its own metadata', async () => {
      await put(s, '/meta.txt', 'x')
      const metadata = s.features.metadata!
      expect(await metadata.get(file('/meta.txt'))).toEqual({})
      await metadata.set(file('/meta.txt'), { Project: 'Duck', Status: 'draft & more' })
      expect(await metadata.get(file('/meta.txt'))).toEqual({ Project: 'Duck', Status: 'draft & more' })
      await metadata.set(file('/meta.txt'), { Project: 'Goose' })
      expect(await metadata.get(file('/meta.txt'))).toEqual({ Project: 'Goose' })
      await metadata.set(file('/meta.txt'), {})
      expect(await metadata.get(file('/meta.txt'))).toEqual({})
    })
    it('shows the reason given by the server', async () => {
      await put(s, '/readonly-delete.txt', 'x')
      await expect(s.features.delete!.run([file('/readonly-delete.txt')])).rejects.toMatchObject({ code: 'access-denied', message: 'Not allowed to delete' })
    })
    it('protects the root folder', async () => {
      // The last form is only an address when the bookmark says so.
      const other = await connected(cloud, { host: { defaultPath: '/cloud/remote.php' } })
      for (const [session, path] of [[s, '/'], [s, FILES], [s, '/cloud/remote.php/webdav'], [other, '/cloud/remote.php']] as const) {
        await expect(session.features.delete!.run([folder(path)])).rejects.toMatchObject({ code: 'unsupported' })
        expect(session.features.move!.supported(folder(path), folder('/x'))).toBe(false)
      }
      await other.close()
      expect(cloud.log.some(r => r.method === 'DELETE')).toBe(false)
    })
    it('reports quota and addresses', async () => {
      expect((await s.features.quota!()).used).toBeGreaterThanOrEqual(0)
      await put(s, '/url #1.txt', 'x')
      const item = await s.features.stat(file('/url #1.txt'))
      const urls = await s.features.urls!(item)
      expect(urls.map(u => [u.kind, u.url])).toEqual([['web', `${cloud.origin}/cloud/index.php/f/${item.fileId}`], ['provider', `${cloud.origin}/cloud/remote.php/dav/files/alice%20smith/url%20%231.txt`]])
    })
    it('offers nothing that writes on read-only bookmarks', async () => {
      const session = await connected(cloud, { host: { readOnly: true } })
      const { versioning, ...features } = session.features
      expect(Object.keys(features).sort()).toEqual(['checksum', 'home', 'list', 'quota', 'read', 'stat', 'urls'])
      expect(versioning).toMatchObject({ deletable: false })
      expect(versioning!.revert).toBeUndefined()
      await session.close()
    })
  })

  describe('chunked upload', () => {
    let mp: MultipartFeature
    const data = randomBytes(12 * MIB + 77)
    beforeAll(() => { mp = s.features.multipart! })
    const start = (path: string, options = {}) => mp.create(file(path), { size: data.length, modified: MODIFIED, ...options })
    const part = (upload: Awaited<ReturnType<typeof start>>, n: number, size = 5 * MIB) => {
      const offset = (n - 1) * size
      const chunk = data.subarray(offset, offset + size)
      return mp.uploadPart(upload, n, bufferStream(chunk), { offset, size: chunk.length })
    }
    const content = async (path: string) => md5(await readAll(await s.features.read(file(path))))

    it('accepts parts out of order and stores the attributes', async () => {
      expect(mp).toMatchObject({ parallel: true, minPartSize: 5 * MIB, maxParts: 10_000 })
      expect(mp.partMultiple).toBeUndefined()
      const upload = await start('/large.bin', { created: MODIFIED - 5000, checksum: sha1(data) })
      expect(JSON.parse(JSON.stringify(upload))).toEqual(upload)
      const parts = await Promise.all([part(upload, 3), part(upload, 1), part(upload, 2)])
      const result = await mp.complete(upload, parts)
      expect(result.attributes).toMatchObject({ size: data.length, modified: MODIFIED, created: MODIFIED - 5000, checksum: sha1(data) })
      expect(await content('/large.bin')).toBe(md5(data))
      expect(cloud.uploads.size).toBe(0)
      const puts = cloud.log.filter(r => r.method === 'PUT')
      expect(puts.map(r => r.path.slice(-5)).sort()).toEqual(['00001', '00002', '00003'])
      expect(puts.every(r => r.headers['oc-total-length'] === String(data.length) && r.headers.destination === `${cloud.origin}/cloud/remote.php/dav/files/alice%20smith/large.bin`)).toBe(true)
    })
    it('resumes in another session', async () => {
      const upload = await start('/resumed.bin')
      await part(upload, 1); await part(upload, 3)
      const other = await connected(cloud)
      const feature = other.features.multipart!
      expect(await feature.pending!(file('/other.bin'))).toEqual([])
      const [found] = await feature.pending!(file('/resumed.bin'))
      expect(found).toMatchObject({ id: upload.id, state: { size: String(data.length) } })
      expect(await feature.listParts!(found!)).toEqual([{ number: 1, size: 5 * MIB }, { number: 3, size: 2 * MIB + 77 }])
      await part(found!, 2)
      expect((await feature.complete(found!, await feature.listParts!(found!))).attributes).toMatchObject({ size: data.length, modified: MODIFIED })
      expect(await content('/resumed.bin')).toBe(md5(data))
      await other.close()
    })
    it('refuses to assemble an incomplete file', async () => {
      const upload = await start('/incomplete.bin')
      await expect(mp.complete(upload, [await part(upload, 1)])).rejects.toMatchObject({ code: 'conflict' })
      await mp.abort(upload)
      await mp.abort(upload)
      expect(cloud.uploads.has(upload.id)).toBe(false)
      await expect(mp.listParts!(upload)).rejects.toMatchObject({ code: 'not-found' })
    })
    it('survives a proxy timeout while the server assembles', async () => {
      const upload = await start('/late.bin')
      const parts = [await part(upload, 1), await part(upload, 2), await part(upload, 3)]
      cloud.fault(r => r.method === 'MOVE', { late: true })
      expect((await mp.complete(upload, parts)).attributes.size).toBe(data.length)
      expect(cloud.log.filter(r => r.method === 'MOVE').map(r => r.status)).toEqual([504])
    })
    it('does not mistake an older file for the upload', async () => {
      await put(s, '/same-size.bin', data, { modified: MODIFIED - 60_000 })
      const upload = await start('/same-size.bin')
      const parts = [await part(upload, 1), await part(upload, 2), await part(upload, 3)]
      cloud.uploads.delete(upload.id)
      await expect(mp.complete(upload, parts)).rejects.toMatchObject({ code: 'not-found' })
    })
    it('reports a missing quota', async () => {
      const upload = await mp.create(file('/huge.bin'), { size: 2 ** 41 })
      await expect(part(upload, 1)).rejects.toMatchObject({ code: 'quota-exceeded', message: 'Insufficient space' })
      await mp.abort(upload)
    })
    it('compares the hash of each part', async () => {
      const upload = await start('/hashed.bin')
      const send = (checksum: string) => mp.uploadPart(upload, 1, bufferStream(data.subarray(0, 5 * MIB)), { offset: 0, size: 5 * MIB, checksum: sha1(checksum) })
      await expect(send('other data')).rejects.toMatchObject({ code: 'checksum-mismatch' })
      await mp.uploadPart(upload, 1, bufferStream(data.subarray(0, 5 * MIB)), { offset: 0, size: 5 * MIB, checksum: sha1(data.subarray(0, 5 * MIB)) })
      await mp.abort(upload)
    })
    it('is canceled by the signal', async () => {
      const upload = await start('/canceled.bin')
      const abort = new AbortController()
      const slow = bufferStream(data.subarray(0, 5 * MIB)).once('data', () => abort.abort())
      await expect(mp.uploadPart(upload, 1, slow, { offset: 0, size: 5 * MIB, signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
      await mp.abort(upload)
    })
    it('splits large files in `write`', async () => {
      await put(s, '/split.bin', data, { modified: MODIFIED, metadata: { Color: 'red' } })
      expect(cloud.log.filter(r => r.method === 'PUT').map(r => Number(r.headers['content-length']))).toEqual([5 * MIB, 5 * MIB, 2 * MIB + 77])
      expect(await content('/split.bin')).toBe(md5(data))
      expect(await s.features.metadata!.get(file('/split.bin'))).toEqual({ Color: 'red' })
    })
    it('stores streams of unknown size', async () => {
      await s.features.write!(file('/unknown-small.txt'), bufferStream('small'), {})
      expect(await get(s, file('/unknown-small.txt'))).toBe('small')
      await s.features.write!(file('/unknown-empty.txt'), bufferStream(''), {})
      expect((await s.features.stat(file('/unknown-empty.txt'))).attributes.size).toBe(0)
      await s.features.write!(file('/unknown.bin'), bufferStream(data), { modified: MODIFIED })
      expect(await content('/unknown.bin')).toBe(md5(data))
      expect(cloud.log.filter(r => r.method === 'PUT').every(r => r.headers['content-length'] !== undefined)).toBe(true)
      expect(cloud.uploads.size).toBe(0)
    })
    it('cleans up after a source that ends early', async () => {
      await expect(s.features.write!(file('/short.bin'), bufferStream(data.subarray(0, 7 * MIB)), { size: data.length })).rejects.toMatchObject({ name: 'BackendError' })
      await expect(s.features.stat(file('/short.bin'))).rejects.toMatchObject({ code: 'not-found' })
      expect(cloud.uploads.size).toBe(0)
    })
  })

  describe('versions', () => {
    const store = async (path: string) => {
      for (const [i, text] of ['first', 'second', 'third'].entries()) await put(s, path, text, { modified: MODIFIED + i * 60_000 })
    }
    it('lists, reads, reverts and deletes', async () => {
      await store('/v.txt')
      const { versioning } = s.features
      const versions = await versioning!.versions(file('/v.txt'))
      // The current content is not among them.
      expect(versions.map(v => v.attributes)).toEqual([{ previousVersion: true, size: 6, modified: MODIFIED + 60_000 }, { previousVersion: true, size: 5, modified: MODIFIED }])
      expect(await get(s, versions[1]!)).toBe('first')
      expect((await readAll(await s.features.read(versions[0]!, { offset: 3 }))).toString()).toBe('ond')
      expect(await s.features.stat(versions[1]!)).toEqual(versions[1])
      expect(versioning!.deletable).toBe(true)
      await s.features.delete!.run([versions[0]!])
      expect(await versioning!.versions(file('/v.txt'))).toHaveLength(1)
      await versioning!.revert!({ path: '/v.txt', type: 'file', versionId: versions[1]!.versionId! })
      expect(await get(s, file('/v.txt'))).toBe('first')
    })
  })

  describe('trash', () => {
    const trashed = async (dir: string): Promise<RemoteItem[]> => {
      const all: RemoteItem[] = []
      for await (const items of s.features.list(folder(dir), { versions: true })) all.push(...items)
      return all.filter(i => i.attributes.trashed)
    }
    it('shows, reads, restores and purges deleted items', async () => {
      await s.features.mkdir!(folder('/bin'))
      await put(s, '/bin/a & b.txt', 'deleted')
      await put(s, '/bin/keep.txt', 'x')
      await s.features.delete!.trash!([file('/bin/a & b.txt')])
      expect((await listAll(s, folder('/bin'))).map(i => i.name)).toEqual(['keep.txt'])
      const [item] = await trashed('/bin')
      expect(item).toMatchObject({ path: '/bin/a & b.txt', type: 'file', attributes: { size: 7, trashed: true } })
      expect(await trashed('/')).toEqual([])
      expect(await get(s, item!)).toBe('deleted')
      await s.features.versioning!.revert!(item!)
      expect(await get(s, file('/bin/a & b.txt'))).toBe('deleted')
      await s.features.delete!.run([file('/bin/a & b.txt')])
      await s.features.delete!.run(await trashed('/bin'))
      expect(await trashed('/bin')).toEqual([])
    })
  })

  describe('locks', () => {
    it('locks for the user', async () => {
      await put(s, '/locked.txt', 'x')
      const token = await s.features.lock!.lock(file('/locked.txt'))
      expect(token).toMatch(/^files_lock/)
      // The token must not end up in an `If` header, which only knows locks of the WebDAV protocol.
      await put(s, '/locked.txt', 'y', { lockToken: token })
      expect(cloud.log.find(r => r.method === 'PUT' && r.headers.if)).toBeUndefined()
      await s.features.lock!.unlock(file('/locked.txt'), token)
      await s.features.lock!.unlock(file('/locked.txt'), token)
    })
    it('reports locks of others', async () => {
      await put(s, '/theirs.txt', 'x')
      cloud.metaOf(join(cloud.files, 'theirs.txt')).lockedBy = 'bob'
      await expect(s.features.lock!.lock(file('/theirs.txt'))).rejects.toMatchObject({ code: 'locked' })
      await expect(put(s, '/theirs.txt', 'y')).rejects.toMatchObject({ code: 'locked', message: expect.stringContaining('locked by another user') })
    })
  })

  describe('shares', () => {
    const last = () => [...cloud.shares.values()].at(-1)
    const expires = new Date(2031, 0, 2, 15).getTime()
    beforeAll(async () => { await s.features.mkdir!(folder('/shared')); await put(s, '/shared/doc.txt', 'x') })
    it('creates download links', async () => {
      const share = s.features.share!
      const entry = await share.download!.create(file('/shared/doc.txt'), { password: 'long enough', expires })
      expect(entry).toMatchObject({ kind: 'share', url: `${cloud.origin}/cloud/index.php/s/${last().token}`, expires: new Date(2031, 0, 2, 23, 59, 59).getTime() })
      expect(last()).toMatchObject({ share_type: 3, permissions: 1, path: '/shared/doc.txt', password: 'long enough', expiration: '2031-01-02 23:59:59' })
      await share.download!.create(folder(`${FILES}/shared`))
      expect(last()).toMatchObject({ path: '/shared', password: null, expiration: null })
    })
    it('creates upload links for folders', async () => {
      const { upload } = s.features.share!
      expect([upload!.supported(folder('/shared')), upload!.supported(file('/shared/doc.txt')), upload!.supported(folder('/'))]).toEqual([true, false, false])
      await upload!.create(folder('/shared'), { password: 'long enough' })
      expect(last()).toMatchObject({ share_type: 3, permissions: 4 })
    })
    it('shares with people', async () => {
      const share = s.features.share!
      const recipients = await share.recipients!(file('/shared/doc.txt'))
      expect(recipients).toEqual([{ id: '0:bob', label: 'Bob Brown (bob@example.net)' }, { id: '1:staff', label: 'Staff (staff)' }, { id: '4:carol@example.org', label: 'carol@example.org' }])
      expect(share.recipientSearch).toBeFalsy()
      const search = async (query: string) => (await share.recipients!(file('/shared/doc.txt'), { query })).map(r => r.id)
      expect([await search('BRO'), await search(' carol@example.org '), await search('nobody')]).toEqual([['0:bob'], ['4:carol@example.org'], []])
      const { fileId } = await s.features.stat(file('/shared/doc.txt'))
      expect((await share.download!.create(file('/shared/doc.txt'), { recipient: '0:bob' })).url).toBe(`${cloud.origin}/cloud/index.php/f/${fileId}`)
      expect(last()).toMatchObject({ share_type: 0, share_with: 'bob', permissions: 1, send_mail: 'true' })
      expect((await share.download!.create(file('/shared/doc.txt'), { recipient: '4:carol@example.org' })).url).toBe(`${cloud.origin}/cloud/index.php/s/${last().token}`)
    })
    it('passes on the reason of a refusal', async () => {
      const { download } = s.features.share!
      await expect(download!.create(file('/shared/doc.txt'), { password: 'short' })).rejects.toMatchObject({ code: 'invalid-argument', message: 'Password needs to be at least 8 characters long' })
      await expect(download!.create(file('/shared/none.txt'))).rejects.toMatchObject({ code: 'not-found' })
      cloud.fault(r => r.path.endsWith('/shares'), { status: 200, body: '<html>Login</html>' })
      await expect(download!.create(file('/shared/doc.txt'))).rejects.toMatchObject({ code: 'interoperability' })
    })
  })

  it('sees changes made by others', async () => {
    await writeFile(join(cloud.files, 'external.txt'), 'external')
    await utimes(join(cloud.files, 'external.txt'), MODIFIED / 1000, MODIFIED / 1000)
    expect((await listAll(s, folder('/'))).find(i => i.name === 'external.txt')?.attributes).toMatchObject({ size: 8, modified: MODIFIED })
  })
})

describe.runIf(hasPython)('restricted Nextcloud servers', () => {
  const overTls = async (pem: string) => {
    const cloud = await startCloud({ kind: 'nextcloud', tls: { key: pem, cert: pem } })
    try {
      await expect(connected(cloud, { secure: true, context: { trust: false } })).rejects.toMatchObject({ code: 'certificate-rejected' })
      expect(cloud.take()).toEqual([])
      const s = await connected(cloud, { secure: true })
      const data = randomBytes(11 * MIB)
      await put(s, '/tls.bin', data, { checksum: sha1(data) })
      expect(md5(await readAll(await s.features.read(file('/tls.bin'))))).toBe(md5(data))
      expect((await s.features.urls!(await s.features.stat(file('/tls.bin'))))[0]!.url).toMatch(/^https:/)
      await s.close()
    } finally { await cloud.close() }
  }
  const using = async (options: Parameters<typeof startCloud>[0], test: (cloud: Cloud, s: Session) => Promise<void>) => {
    const cloud = await startCloud(options)
    try { const s = await connected(cloud); try { await test(cloud, s) } finally { await s.close() } } finally { await cloud.close() }
  }
  it('drops features the server does not announce', () => using({ kind: 'nextcloud', capabilities: c => { c.dav = {}; c.files = { bigfilechunking: true }; c.files_sharing = { api_enabled: false } } }, async (_, s) => {
    const { features } = s
    for (const name of ['multipart', 'versioning', 'share', 'lock'] as const) expect(features[name]).toBeUndefined()
    expect(features.delete!.trash).toBeUndefined()
  }))
  it('works with the old endpoint', () => using({ kind: 'nextcloud', legacyOnly: true }, async (cloud, s) => {
    await put(s, '/old.txt', 'old')
    expect(await get(s, file('/old.txt'))).toBe('old')
    expect(cloud.log.some(r => r.path === '/remote.php/webdav/old.txt')).toBe(true)
    expect(s.features.multipart).toBeUndefined()
  }))
  it('asks for a search term when the server keeps its accounts secret', () => using({ kind: 'owncloud', capabilities: c => { c.files_sharing.user_enumeration = { enabled: false } } }, async (cloud, s) => {
    const share = s.features.share!
    expect(share.recipientSearch).toBe(true)
    cloud.take()
    expect(await share.recipients!(folder('/'))).toEqual([])
    expect(cloud.log).toEqual([])
    expect((await share.recipients!(folder('/'), { query: 'bob@example.net' })).map(r => r.id)).toEqual(['0:bob'])
  }))
  it('restricts links that were created readable', () => using({ kind: 'nextcloud', ignoresLinkPermissions: true }, async (cloud, s) => {
    await s.features.mkdir!(folder('/drop'))
    await s.features.share!.upload!.create(folder('/drop'))
    expect([...cloud.shares.values()]).toMatchObject([{ permissions: 4 }])
  }))
  it('removes a readable link when it cannot be restricted', () => using({ kind: 'nextcloud', ignoresLinkPermissions: true }, async (cloud, s) => {
    await s.features.mkdir!(folder('/drop'))
    cloud.fault(r => r.method === 'PUT', { status: 403, body: JSON.stringify({ ocs: { meta: { status: 'failure', statuscode: 403, message: 'Public upload disabled by the administrator' }, data: [] } }) })
    await expect(s.features.share!.upload!.create(folder('/drop'))).rejects.toMatchObject({ code: 'access-denied', message: 'Public upload disabled by the administrator' })
    expect(cloud.shares.size).toBe(0)
  }))
  it('connects with TLS and asks about an unknown certificate', async () => overTls(await readFile('test/core/auth/fixtures/server.pem', 'utf8')))
  it('respects the part size of the server', () => using({ kind: 'nextcloud', capabilities: c => { c.files.chunked_upload = { max_size: 5 * MIB, max_parallel_count: 1 } } }, async (_, s) => {
    expect(s.features.multipart!.partSize(100 * MIB)).toBe(5 * MIB)
    expect(s.features.multipart!.parallel).toBe(false)
  }))
})
