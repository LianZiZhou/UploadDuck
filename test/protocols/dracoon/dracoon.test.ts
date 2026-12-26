import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import type { Host, PathRef, ProtocolDescriptor, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { decryptFileKey, decryptPrivateKey } from '../../../src/protocols/dracoon/crypto.ts'
import type { EncryptedKey, KeyPairContainer } from '../../../src/protocols/dracoon/crypto.ts'
import { protocol } from '../../../src/protocols/dracoon/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { checkStalledDownload, checkStalledUpload, STALLED_SIZE, StalledServer } from '../storegate/stalls.ts'
import { DracoonServer } from './server.ts'

const { keyPairs } = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')) as { keyPairs: (KeyPairContainer & { name: string; password: string })[] }
const pair = (name: string): KeyPairContainer & { password: string } => {
  const { privateKeyContainer, publicKeyContainer, password } = keyPairs.find(k => k.name === name)!
  return { privateKeyContainer, publicKeyContainer, password }
}
const stored = (name: string): KeyPairContainer => { const { password: _password, ...containers } = pair(name); return containers }
const MINE = 'java kp_rsa4096', PASSWORD = pair(MINE).password
const { descriptors } = protocol
/** The test server speaks plain HTTP. */
const oauth: ProtocolDescriptor = { ...descriptors[0]!, secure: false }
const password: ProtocolDescriptor = { ...descriptors[1]!, secure: false }
const MB = 1024 * 1024

interface Connection { session: Session; context: TestContext }
async function connect(server: DracoonServer, options: TestContextOptions = {}, descriptor = oauth, host: Partial<Host> = {}): Promise<Connection> {
  const context = createTestContext(options)
  const session = protocol.createSession(testHost(descriptor, { port: server.port, ...host }), descriptor, context)
  await session.connect()
  return { session, context }
}
const put = (session: Session, path: string, data: string | Buffer, options = {}) => { const b = Buffer.from(data as string); return session.features.write!(file(path), bufferStream(b), { size: b.length, ...options }) }
const get = async (session: Session, ref: PathRef, options = {}) => readAll(await session.features.read(ref, options))
const md5 = (data: Buffer) => createHash('md5').update(data).digest('hex')
const collect = async (chunks: AsyncIterable<RemoteItem[]>) => { const out: RemoteItem[] = []; for await (const c of chunks) out.push(...c); return out }

// ---- shared suite

for (const [name, setup, room] of [
  ['DRACOON with S3 storage', { s3: true }, '/Room'], ['DRACOON with own storage', { s3: false }, '/Room'],
  ['DRACOON encrypted with S3 storage', { s3: true }, '/Secret'], ['DRACOON encrypted, old server', { s3: false, legacy: true, version: '4.23.1' }, '/Secret'],
] as const) {
  let server: DracoonServer
  conformance(name, {
    async connect() {
      server = await Object.assign(new DracoonServer(), setup).start()
      server.me.pairs.push(stored('legacy' in setup ? 'java kp_rsa2048' : MINE))
      server.room('Room')
      server.room('Secret', { encrypted: true })
      return (await connect(server, { answers: [{ password: PASSWORD }] })).session
    },
    root: room,
    async teardown() { await server.stop(); expect(server.violations).toEqual([]) },
  })
}

// ---- specifics

describe('DRACOON', () => {
  let server: DracoonServer
  let open: Session[]
  const start = async (options: TestContextOptions = {}, descriptor?: ProtocolDescriptor, host?: Partial<Host>) => {
    const c = await connect(server, options, descriptor, host)
    open.push(c.session)
    return c
  }
  beforeEach(async () => {
    open = []
    server = await new DracoonServer().start()
    server.me.pairs.push(stored(MINE))
    server.room('Room')
  })
  afterEach(async () => {
    for (const session of open) await session.close()
    await server.stop()
    expect(server.violations).toEqual([])
  })

  describe('login', () => {
    it('uses OAuth at the host of the bookmark', async () => {
      const authorize = vi.fn(async () => ({ accessToken: 'test-token' }))
      const { context } = await start({ oauth: { authorize }, options: { 'dracoon.oauth.clientid': 'my-client', 'dracoon.oauth.clientsecret': 'my-secret' } })
      expect(authorize).toHaveBeenCalledWith(expect.anything(), oauth, expect.objectContaining({
        authorizationUrl: `${server.url}/oauth/authorize`, tokenUrl: `${server.url}/oauth/token`, clientId: 'my-client', clientSecret: 'my-secret', pkce: true,
      }), expect.anything())
      expect(context.saved).toEqual([{ username: 'jane' }])
    })
    it('renews an expired token once for parallel requests', async () => {
      const refresh = vi.fn(async () => { await new Promise(r => setTimeout(r, 20)); server.tokens.set('new-token', server.me); return { accessToken: 'new-token' } })
      const { session } = await start({ oauth: { refresh } })
      server.tokens.delete('test-token')
      await Promise.all([1, 2, 3].map(() => listAll(session, folder('/Room'))))
      expect(refresh).toHaveBeenCalledTimes(1)
    })
    it('logs in with a password and refreshes the token itself', async () => {
      const { session, context } = await start({ credentials: { username: 'jane', password: 'wrong' }, answers: [{ username: 'jane', password: 'secret', save: true }] }, password)
      expect(context.prompts.map(p => p.reason)).toEqual(['The user name or password is wrong.'])
      expect(context.saved).toEqual([{ username: 'jane', password: 'secret', save: true }])
      server.tokens.clear()
      expect((await listAll(session, folder('/'))).map(i => i.path)).toEqual(['/Room'])
      server.tokens.clear()
      server.refreshTokens.clear()
      await session.ping!()
      expect(server.requests('POST /oauth/token')).toHaveLength(0)
      expect(server.seen.filter(r => r.path === '/oauth/token').map(r => r.body.grant_type)).toEqual(['password', 'password', 'refresh_token', 'refresh_token', 'password'])
    })
    it('prefers a known password to the browser', async () => {
      const authorize = vi.fn()
      await start({ credentials: { username: 'jane', password: 'secret' }, oauth: { authorize } })
      expect(authorize).not.toHaveBeenCalled()
      server.passwordFlow = false
      authorize.mockResolvedValue({ accessToken: 'test-token' })
      await start({ credentials: { username: 'jane', password: 'secret' }, oauth: { authorize } })
      expect(authorize).toHaveBeenCalledOnce()
    })
    it('stops renewing the token when the session is closed', async () => {
      let renewing: AbortSignal | undefined
      const refresh = vi.fn((_h, _d, _c, _t, signal?: AbortSignal) => { renewing = signal; return new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped')))) })
      const { session } = await start({ oauth: { refresh } })
      server.tokens.delete('test-token')
      const listing = listAll(session, folder('/Room'))
      listing.catch(() => undefined)
      await vi.waitFor(() => expect(refresh).toHaveBeenCalled())
      await session.close()
      expect(renewing?.aborted).toBe(true)
      await expect(listing).rejects.toMatchObject({ name: 'BackendError' })
      server.tokens.set('test-token', server.me)
    })
    it('explains a disabled password flow', async () => {
      server.passwordFlow = false
      await expect(connect(server, { credentials: { username: 'jane', password: 'secret' } }, password)).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('OAuth') })
    })
    it('recognizes other servers before asking for credentials', async () => {
      const authorize = vi.fn()
      server.intercept = r => r.path === '/v4/public/software/version' ? { status: 200, raw: Buffer.from('<html>') } : undefined
      await expect(connect(server, { oauth: { authorize } })).rejects.toMatchObject({ code: 'interoperability', message: '127.0.0.1 is not a DRACOON server' })
      expect(authorize).not.toHaveBeenCalled()
    })
    it('keeps secrets out of the log', async () => {
      server.s3 = false
      const { session, context } = await start({ credentials: { username: 'jane', password: 'secret' } }, password)
      await put(session, '/Room/a.txt', 'a')
      await get(session, file('/Room/a.txt'))
      const log = context.lines.map(l => l.line).join('\n')
      expect(log).toContain('/api/v4/downloads/********')
      for (const secret of ['secret', ...server.tokens.keys(), ...server.refreshTokens.keys(), ...server.downloads.keys()]) expect(log).not.toContain(secret)
      expect(log).not.toMatch(/\/uploads\/[0-9a-f]{40}/)
    })
  })

  describe('nodes', () => {
    it('describes rooms, folders and files', async () => {
      const { session } = await start()
      server.room('Encrypted', { encrypted: true, quota: 5 * MB })
      await put(session, '/Room/a.txt', 'abc', { modified: Date.UTC(2020, 1, 2, 3, 4, 5), created: Date.UTC(2019, 0, 1) })
      const [encrypted, room] = await listAll(session, folder('/'))
      expect(encrypted).toMatchObject({ path: '/Encrypted', type: 'volume', attributes: { custom: { 'dracoon.type': 'room', 'dracoon.encrypted': 'true' } } })
      expect(room).toMatchObject({ path: '/Room', type: 'volume', fileId: String(server.find('/Room')!.id) })
      const node = server.find('/Room/a.txt')!
      const [item] = await listAll(session, room!)
      expect(item).toMatchObject({
        path: '/Room/a.txt', type: 'file', fileId: String(node.id),
        attributes: { size: 3, modified: Date.UTC(2020, 1, 2, 3, 4, 5), created: Date.UTC(2019, 0, 1), owner: 'Jane Doe', readable: true, writable: true, revision: String(node.version), checksum: { algorithm: 'md5', hash: md5(Buffer.from('abc')) } },
      })
      expect(item!.versionId).toBeUndefined()
      expect(item!.attributes.acl!.entries).toContainEqual({ kind: 'canonicalUser', identifier: '1', displayName: 'jane', role: 'DELETE', editable: false })
      expect(await session.features.urls!(item!)).toEqual([{ kind: 'web', url: `${server.url}/node/${node.id}`, label: 'DRACOON Web App' }])
      expect(await session.features.checksum!(item!)).toEqual({ algorithm: 'md5', hash: md5(Buffer.from('abc')) })
    })
    it('maps missing permissions', async () => {
      const { session } = await start()
      await put(session, '/Room/a.txt', 'a')
      for (const p of ['create', 'change', 'delete', 'manageDownloadShare', 'readRecycleBin'] as const) server.denied.add(p)
      const [item] = await listAll(session, folder('/Room'))
      expect(item!.attributes).toMatchObject({ readable: true, writable: false })
      expect(item!.attributes.acl!.entries.map(e => e.role)).toEqual(['MANAGE', 'READ', 'UPLOAD_SHARE', 'RECYCLE_BIN_RESTORE', 'RECYCLE_BIN_DELETE'])
      expect(session.features.share!.download!.supported(item!)).toBe(false)
      await expect(put(session, '/Room/b.txt', 'b')).rejects.toMatchObject({ code: 'access-denied', status: 403 })
      await expect(session.features.delete!.run([item!])).rejects.toMatchObject({ code: 'access-denied' })
      expect((await collect(session.features.list(folder('/Room'), { versions: true }))).map(i => i.name)).toEqual(['a.txt'])
    })
    it('changes the revision of all parents', async () => {
      const { session } = await start()
      const revision = async () => (await session.features.stat(folder('/Room'))).attributes.revision
      await session.features.mkdir!(folder('/Room/A'))
      const before = await revision()
      expect(await revision()).toBe(before)
      await put(session, '/Room/A/x.txt', 'x')
      expect(await revision()).not.toBe(before)
    })
    it('lists page by page', async () => {
      const { session } = await start({ options: { 'dracoon.listing.chunksize': '3' } })
      for (let i = 0; i < 7; i++) await session.features.mkdir!(folder(`/Room/${i}`))
      const sizes: number[] = []
      for await (const chunk of session.features.list(folder('/Room'))) sizes.push(chunk.length)
      expect(sizes).toEqual([3, 3, 1])
    })
    it('resolves paths once and notices when others replace nodes', async () => {
      const { session } = await start()
      await session.features.mkdir!(folder('/Room/A'))
      await session.features.mkdir!(folder('/Room/A/B'))
      await put(session, '/Room/A/B/x.txt', 'x')
      const other = (await start()).session
      const stale = await other.features.stat(file('/Room/A/B/x.txt'))
      const lookups = server.requests('GET /v4/nodes').length
      expect((await get(other, file('/Room/A/B/x.txt'))).toString()).toBe('x')
      expect(server.requests('GET /v4/nodes')).toHaveLength(lookups)
      await put(session, '/Room/A/B/x.txt', 'new')
      expect((await get(other, stale)).toString()).toBe('new')
      expect((await other.features.stat(stale)).fileId).toBe(String(server.find('/Room/A/B/x.txt')!.id))
      await session.features.delete!.run([folder('/Room/A')])
      await session.features.mkdir!(folder('/Room/A'))
      await session.features.mkdir!(folder('/Room/A/B'))
      expect(await listAll(other, folder('/Room/A/B'))).toEqual([])
      await expect(other.features.stat(stale)).rejects.toMatchObject({ code: 'not-found' })
    })
    it('notices when others rename a folder and create another one with its name', async () => {
      const { session } = await start()
      await session.features.mkdir!(folder('/Room/A'))
      await session.features.mkdir!(folder('/Room/A/Sub'))
      await put(session, '/Room/A/Sub/a.txt', 'old')
      server.find('/Room/A')!.name = 'B'
      const other = (await start()).session
      await other.features.mkdir!(folder('/Room/A'))
      await other.features.mkdir!(folder('/Room/A/Sub'))
      await put(session, '/Room/A/Sub/a.txt', 'new')
      expect(server.find('/Room/B/Sub/a.txt')!.content.toString()).toBe('old')
      expect(server.find('/Room/A/Sub/a.txt')!.content.toString()).toBe('new')
      server.find('/Room/A')!.name = 'C'
      await expect(listAll(session, folder('/Room/A'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(session.features.stat(file('/Room/A/Sub/a.txt'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(session.features.delete!.run([folder('/Room/A')])).rejects.toMatchObject({ code: 'not-found' })
      expect(server.find('/Room/C/Sub/a.txt')).toBeDefined()
    })
    it('does not delete a folder that has taken the place of a file', async () => {
      const { session } = await start()
      await put(session, '/Room/x', 'x')
      await put(session, '/Room/y', 'y')
      const items = await listAll(session, folder('/Room'))
      const other = (await start()).session
      await other.features.delete!.run([file('/Room/x')])
      await other.features.mkdir!(folder('/Room/x'))
      await put(other, '/Room/x/important.txt', '!')
      await expect(session.features.delete!.run([items[0]!])).rejects.toMatchObject({ code: 'not-found' })
      await session.features.delete!.run(items)
      expect(server.find('/Room/x/important.txt')).toBeDefined()
      expect(server.find('/Room/y')).toBeUndefined()
    })
    it('identifies the version of a file', async () => {
      const { session } = await start()
      const first = await put(session, '/Room/a.txt', 'one')
      expect((await session.features.stat(first.ref)).attributes.etag).toBe(first.attributes.etag)
      expect((await put(session, '/Room/a.txt', 'two')).attributes.etag).not.toBe(first.attributes.etag)
    })
    it('finds names in another case', async () => {
      const { session } = await start()
      await put(session, '/Room/ReadMe.TXT', 'x')
      server.legacy = true
      const fresh = (await start()).session
      expect((await fresh.features.stat(file('/room/readme.txt'))).name).toBe('ReadMe.TXT')
    })
    it('searches below a folder', async () => {
      const { session } = await start()
      server.room('Other')
      for (const p of ['/Room/A', '/Room/A/B']) await session.features.mkdir!(folder(p))
      for (const p of ['/Room/report.pdf', '/Room/A/B/Report 2.pdf', '/Other/report 3.pdf']) await put(session, p, 'x')
      const search = async (path: string) => (await collect(session.features.search!(folder(path), 'report'))).map(i => i.path).sort()
      expect(await search('/Room')).toEqual(['/Room/A/B/Report 2.pdf', '/Room/report.pdf'])
      expect(await search('/')).toHaveLength(3)
    })
    it('reports the quota of the room or the customer', async () => {
      const { session } = await start()
      server.room('Small', { quota: 1000 })
      await put(session, '/Small/a.txt', 'abc')
      expect(await session.features.quota!({ path: folder('/Small') })).toEqual({ used: 3, available: 997 })
      expect(await session.features.quota!({ path: folder('/Room') })).toEqual({ used: 10 * MB, available: 990 * MB })
      server.customer.spaceLimit = -1
      expect(await session.features.quota!()).toEqual({ used: 10 * MB })
      await expect(put(session, '/Small/b.txt', randomBytes(2000))).rejects.toMatchObject({ code: 'quota-exceeded', message: 'The quota of the data room is exceeded.' })
    })
    it('maps errors by their reason', async () => {
      const { session } = await start()
      await put(session, '/Room/a.txt', 'a')
      const fails = (operation: string, status: number, body: object | undefined, headers = {}) => { server.intercept = r => r.path.endsWith(operation) ? { status, ...(body && { body: { code: status, message: 'x', ...body } }), headers } : undefined }
      fails('/downloads', 403, { errorCode: -40765 })
      await expect(get(session, file('/Room/a.txt'))).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('malicious') })
      fails('/downloads', 403, { errorCode: -40764 }, { 'retry-after': '7' })
      await expect(get(session, file('/Room/a.txt'))).rejects.toMatchObject({ code: 'retriable', retryAfter: 7000 })
      fails('/downloads', 412, { errorCode: -10103 })
      await expect(get(session, file('/Room/a.txt'))).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('terms of use') })
      fails('/folders', 429, undefined, { 'retry-after': '1' })
      await expect(session.features.mkdir!(folder('/Room/x'))).rejects.toMatchObject({ code: 'retriable', retryAfter: 1000 })
      server.intercept = undefined
      await expect(session.features.mkdir!(folder('/Room/a.'))).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(session.features.mkdir!(folder('/Room/A.TXT'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(session.features.stat(file('/Room/a:b|c'))).rejects.toMatchObject({ code: 'not-found' })
    })
  })

  describe('rooms and folders', () => {
    it('creates and encrypts rooms at the top', async () => {
      const { session } = await start()
      const room = await session.features.mkdir!(folder('/New'))
      expect(room).toMatchObject({ path: '/New', type: 'volume' })
      expect(server.find('/New')!.members).toEqual([1])
      const { encryption } = session.features
      expect((await encryption!.options(room)).map(o => o.algorithm)).toEqual(['none', 'triple-crypt'])
      await encryption!.set(room, { algorithm: 'triple-crypt' })
      expect(server.find('/New')!.encrypted).toBe(true)
      expect(await encryption!.get(room)).toEqual({ algorithm: 'triple-crypt' })
      await put(session, '/New/a.txt', 'a')
      expect(server.find('/New/a.txt')!.keys).toHaveLength(1)
      await expect(encryption!.set(room, { algorithm: 'none' })).rejects.toMatchObject({ code: 'conflict' })
      expect((await session.features.mkdir!({ path: '/Room/Nested', type: 'volume' })).attributes.custom!['dracoon.type']).toBe('room')
    })
    it('passes on that names of vaults are refused, before any content is sent', async () => {
      expect(descriptors.map(d => d.properties)).toEqual([{ 'cryptomator.vault.create': 'false' }, { 'cryptomator.vault.create': 'false' }])
      const { session } = await start()
      await put(session, '/Room/a.txt', 'a')
      await session.features.mkdir!(folder('/Room/A'))
      const refused = { code: 'invalid-filename', status: 400 }
      await expect(put(session, '/Room/-x.c9r', 'a')).rejects.toMatchObject(refused)
      await expect(session.features.mkdir!(folder('/Room/-x.c9r'))).rejects.toMatchObject(refused)
      await expect(session.features.move!.run(file('/Room/a.txt'), file('/Room/-x.c9r'))).rejects.toMatchObject(refused)
      await expect(session.features.move!.run(file('/Room/a.txt'), file('/Room/A/-x.c9r'))).rejects.toMatchObject(refused)
      await expect(put(session, `/Room/${'x'.repeat(151)}`, 'a')).rejects.toMatchObject({ status: 400 })
      expect(server.requests('POST /v4/nodes/files/uploads/{upload_id}/s3_urls')).toHaveLength(1)
      expect(server.find('/Room/a.txt')).toBeDefined()
    })
    it('does not store files at the top', async () => {
      const { session } = await start()
      await expect(put(session, '/a.txt', 'a')).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('data room') })
    })
    it('renames rooms, but does not move or copy them', async () => {
      const { session } = await start()
      const { move, copy } = session.features
      const nested = await session.features.mkdir!({ path: '/Room/Nested', type: 'volume' })
      const [room] = await listAll(session, folder('/'))
      expect(move!.supported(room!, folder('/Renamed'))).toBe(true)
      expect(move!.supported(room!, folder('/Room/Nested/x'))).toBe(false)
      expect(copy!.supported(room!, folder('/Copy'))).toBe(false)
      expect(move!.supported({ path: nested.path, type: 'directory' }, folder('/Room/Other/Nested'))).toBe(false)
      expect(move!.supported(file('/Room/a.txt'), file('/a.txt'))).toBe(false)
      expect((await move!.run(room!, { path: '/Renamed', type: 'volume' })).path).toBe('/Renamed')
      expect(server.find('/Renamed/Nested')).toBeDefined()
      expect((await listAll(session, folder('/Renamed'))).map(i => i.path)).toEqual(['/Renamed/Nested'])
    })
    it('keeps dates and handles conflicts when moving and copying', async () => {
      const { session } = await start()
      const { move, copy } = session.features
      const modified = Date.UTC(2020, 1, 2, 3, 4, 5)
      await session.features.mkdir!(folder('/Room/A'))
      for (const p of ['/Room/x.txt', '/Room/y.txt', '/Room/A/x.txt', '/Room/A/y.txt']) await put(session, p, p, { modified })
      await expect(move!.run(file('/Room/x.txt'), file('/Room/A/x.txt'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(move!.run(file('/Room/x.txt'), file('/Room/y.txt'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(copy!.run(file('/Room/x.txt'), file('/Room/A/x.txt'))).rejects.toMatchObject({ code: 'conflict' })
      const moved = await move!.run(file('/Room/x.txt'), file('/Room/A/x.txt'), { overwrite: true })
      expect(moved).toMatchObject({ path: '/Room/A/x.txt', attributes: { modified } })
      expect((await get(session, moved)).toString()).toBe('/Room/x.txt')
      expect((await copy!.run(moved, file('/Room/A/y.txt'), { overwrite: true })).attributes.modified).toBe(modified)
      expect((await move!.run(file('/Room/A/y.txt'), file('/Room/A/Y.txt'))).attributes.modified).toBe(modified)
      await expect(move!.run(folder('/Room/A'), folder('/Room/A/B'))).rejects.toMatchObject({ code: 'conflict' })
      const copied = await copy!.run(folder('/Room/A'), folder('/Room/C'))
      expect((await listAll(session, copied)).map(i => i.name)).toEqual(['x.txt', 'Y.txt'])
    })
    it('brings a replaced file back when the renaming fails', async () => {
      const { session } = await start()
      const { move } = session.features
      await put(session, '/Room/a.txt', 'source')
      await put(session, '/Room/b.txt', 'target')
      server.intercept = r => r.method === 'PUT' && r.path.includes('/nodes/files/') ? { status: 403, body: { code: 403, message: 'no' } } : undefined
      await expect(move!.run(file('/Room/a.txt'), file('/Room/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
      server.intercept = undefined
      expect((await get(session, file('/Room/b.txt'))).toString()).toBe('target')
      server.denied.add('change')
      await expect(move!.run(file('/Room/a.txt'), file('/Room/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
      server.denied.clear()
      for (const [path, content] of [['/Room/a.txt', 'source'], ['/Room/b.txt', 'target']] as const) expect((await get(session, file(path))).toString()).toBe(content)
      // Refused before anything was touched, thanks to the known permissions.
      expect(server.requests('DELETE /v4/nodes/{node_id}')).toHaveLength(1)
    })
    it('brings a replaced file back when nobody knows whether it was deleted', async () => {
      const { session } = await start()
      for (const p of ['/Room/a.txt', '/Room/b.txt']) await put(session, p, p)
      const { id } = server.find('/Room/b.txt')!
      let deleted = false
      server.drop = r => deleted ||= r.method === 'DELETE'
      server.intercept = r => deleted && r.path === `/v4/nodes/${id}` ? { status: 503 } : (r.path.endsWith('/restore') && (server.drop = undefined), undefined)
      await expect(session.features.move!.run(file('/Room/a.txt'), file('/Room/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'connection-lost' })
      server.intercept = undefined
      for (const p of ['/Room/a.txt', '/Room/b.txt']) expect((await get(session, file(p))).toString()).toBe(p)
    })
    it('looks for the outcome when an answer gets lost', async () => {
      const { session } = await start({ options: { 'connection.retry': '2' } })
      const { move } = session.features
      await session.features.mkdir!(folder('/Room/A'))
      for (const p of ['/Room/1', '/Room/2', '/Room/3', '/Room/4']) await put(session, p, p)
      let drops = 1
      server.drop = r => ((r.method === 'DELETE' || r.path.endsWith('/move_to') || r.path.endsWith('/restore')) && drops-- > 0)
      expect((await move!.run(file('/Room/1'), file('/Room/A/1'))).path).toBe('/Room/A/1')
      drops = 1
      await session.features.delete!.run([file('/Room/2')])
      drops = 1
      await session.features.delete!.run([file('/Room/3'), file('/Room/4')])
      expect((await listAll(session, folder('/Room'))).map(i => i.name)).toEqual(['A'])
      const [version] = await session.features.versioning!.versions(file('/Room/2'))
      drops = 1
      await session.features.versioning!.revert!(version!)
      expect((await get(session, file('/Room/2'))).toString()).toBe('/Room/2')
    })
    it('deletes many items, also with outdated ids', async () => {
      const { session } = await start()
      for (const p of ['/Room/A', '/Room/B']) await session.features.mkdir!(folder(p))
      for (const p of ['/Room/A/1', '/Room/A/2', '/Room/A/3', '/Room/B/1']) await put(session, p, p)
      const items = [...await listAll(session, folder('/Room/A')), ...await listAll(session, folder('/Room/B'))]
      await put((await start()).session, '/Room/A/2', 'replaced')
      const deleted: string[] = []
      await session.features.delete!.trash!(items, { onDeleted: i => deleted.push(i.path) })
      expect(deleted).toEqual(['/Room/A/1', '/Room/A/2', '/Room/A/3', '/Room/B/1'])
      expect(await listAll(session, folder('/Room/A'))).toEqual([])
      await expect(session.features.delete!.run([file('/Room/A/1')])).rejects.toMatchObject({ code: 'not-found' })
      await expect(session.features.delete!.run([folder('/')])).rejects.toMatchObject({ code: 'unsupported' })
    })
  })

  describe('attributes', () => {
    it('edits classification, expiration and notes', async () => {
      const { session } = await start()
      const modified = Date.UTC(2020, 1, 2)
      await put(session, '/Room/a.txt', 'a', { modified, metadata: { classification: 'confidential', 'Cache-Control': 'ignored' } })
      const { metadata } = session.features
      expect(await metadata!.get(file('/Room/a.txt'))).toEqual({ Classification: 'confidential' })
      const expires = new Date(Date.now() + 86_400_000).toISOString()
      await metadata!.set(file('/Room/a.txt'), { Classification: '4', Expires: expires, Notes: 'Hello' })
      expect(await metadata!.get(file('/Room/a.txt'))).toEqual({ Classification: 'strictly confidential', Expires: expires, Notes: 'Hello' })
      expect((await session.features.stat(file('/Room/a.txt'))).attributes.modified).toBe(modified)
      await put(session, '/Room/a.txt', 'new', { exists: true })
      expect(await metadata!.get(file('/Room/a.txt'))).toEqual({ Classification: 'strictly confidential', Expires: expires, Notes: 'Hello' })
      await metadata!.set(file('/Room/a.txt'), {})
      expect(await metadata!.get(file('/Room/a.txt'))).toEqual({ Classification: 'strictly confidential' })
      await metadata!.set(folder('/Room'), { Classification: 'public' })
      expect(server.find('/Room')!.classification).toBe(1)
      await expect(metadata!.set(file('/Room/a.txt'), { Color: 'red' })).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(metadata!.set(file('/Room/a.txt'), { Classification: 'secret' })).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(metadata!.set(file('/Room/a.txt'), { Expires: '2001-01-01' })).rejects.toMatchObject({ code: 'invalid-argument' })
    })
    it('sets dates of folders and rooms, and only on servers that know them', async () => {
      const { session } = await start()
      await session.features.mkdir!(folder('/Room/A'))
      for (const path of ['/Room', '/Room/A']) {
        await session.features.timestamps!.set(folder(path), { modified: 1_500_000_000_000, created: 1_400_000_000_000 })
        expect((await session.features.stat(folder(path))).attributes).toMatchObject({ modified: 1_500_000_000_000, created: 1_400_000_000_000 })
      }
      server.version = '4.12.0'
      expect((await start()).session.features.timestamps).toBeUndefined()
    })
  })

  describe('recycle bin', () => {
    it('lists, restores and deletes versions', async () => {
      const { session } = await start()
      for (const content of ['one', 'two', 'three']) await put(session, '/Room/a.txt', content)
      const { versioning } = session.features
      const versions = await versioning!.versions(file('/Room/a.txt'))
      expect(versions.map(v => [v.path, v.attributes.size, v.attributes.previousVersion])).toEqual([['/Room/a.txt', 3, true], ['/Room/a.txt', 3, true]])
      expect(versions[0]!.versionId).not.toBe(versions[1]!.versionId)
      expect(await session.features.stat(versions[1]!)).toMatchObject({ versionId: versions[1]!.versionId })
      await expect(get(session, versions[1]!)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('Restore') })
      await versioning!.revert!(versions[1]!)
      expect((await get(session, file('/Room/a.txt'))).toString()).toBe('one')
      expect(await versioning!.versions(file('/Room/a.txt'))).toHaveLength(2)
      const deleted: PathRef[] = []
      await session.features.delete!.run(await versioning!.versions(file('/Room/a.txt')), { onDeleted: i => deleted.push(i) })
      expect(deleted).toHaveLength(2)
      expect(await versioning!.versions(file('/Room/a.txt'))).toEqual([])
      // The user interface prefers the trash, where versions are already.
      await put(session, '/Room/a.txt', 'four')
      await session.features.delete!.trash!(await versioning!.versions(file('/Room/a.txt')), { onDeleted: i => deleted.push(i) })
      expect(deleted).toHaveLength(3)
      expect(await versioning!.versions(file('/Room/a.txt'))).toEqual([])
      expect(await listAll(session, folder('/Room'))).toHaveLength(1)
    })
    it('shows deleted items of a folder in its listing', async () => {
      const { session } = await start()
      for (const p of ['/Room/A', '/Room/A/Old']) await session.features.mkdir!(folder(p))
      await put(session, '/Room/A/a.txt', 'one')
      await put(session, '/Room/A/a.txt', 'two')
      await put(session, '/Room/A/gone.txt', 'x')
      await put(session, '/Room/a.txt', 'elsewhere')
      await session.features.delete!.run([file('/Room/A/gone.txt'), folder('/Room/A/Old'), file('/Room/a.txt')])
      const all = await collect(session.features.list(folder('/Room/A'), { versions: true }))
      expect(all.map(i => `${i.name} ${i.type} ${i.attributes.previousVersion ?? false} ${i.attributes.trashed ?? false}`).sort()).toEqual([
        'Old directory true true', 'a.txt file false false', 'a.txt file true false', 'gone.txt file true true',
      ])
      await session.features.versioning!.revert!(all.find(i => i.name === 'gone.txt')!)
      expect((await get(session, file('/Room/A/gone.txt'))).toString()).toBe('x')
      expect(await collect(session.features.list(folder('/'), { versions: true }))).toHaveLength(1)
    })
  })

  describe('transfers', () => {
    it.each([true, false])('uploads streams of unknown and known size in parts (S3 %s)', async s3 => {
      server.s3 = s3
      const { session } = await start({ options: { 'dracoon.upload.multipart.chunksize': String(5 * MB) } })
      const data = randomBytes(11 * MB)
      for (const size of [undefined, data.length]) {
        const result = await session.features.write!(file('/Room/big.bin'), Readable.from([data.subarray(0, 7 * MB), data.subarray(7 * MB)], { objectMode: false }), size === undefined ? {} : { size })
        expect(result.attributes.size).toBe(data.length)
        expect(server.find('/Room/big.bin')!.content.equals(data)).toBe(true)
      }
      expect(server.requests(s3 ? 'POST /v4/nodes/files/uploads/{upload_id}/s3_urls' : 'POST /v4/uploads/{token}')).toHaveLength(6)
      await session.features.write!(file('/Room/empty.bin'), Readable.from([]), {})
      expect(server.find('/Room/empty.bin')!.content).toHaveLength(0)
    })
    it('uploads parts in any order and resumes them in another session', async () => {
      server.room('Secret', { encrypted: true })
      const first = (await start()).session
      const data = randomBytes(12 * MB)
      const cuts = [0, 5 * MB + 3, 10 * MB + 20, data.length]
      for (const room of ['Room', 'Secret']) {
        const target = file(`/${room}/parts.bin`)
        const upload = JSON.parse(JSON.stringify(await first.features.multipart!.create(target, { size: data.length })))
        const send = (session: Session, i: number) => session.features.multipart!.uploadPart(upload, i + 1, bufferStream(data.subarray(cuts[i], cuts[i + 1])), { offset: cuts[i]!, size: cuts[i + 1]! - cuts[i]! })
        const last = await send(first, 2)
        await first.close()
        const { session: second, context } = await start({ answers: [{ password: PASSWORD }] })
        const parts = [last, ...await Promise.all([send(second, 1), send(second, 0)])]
        await second.features.multipart!.complete(upload, parts)
        expect((await get(second, target)).equals(data)).toBe(true)
        expect(context.prompts).toHaveLength(room === 'Secret' ? 1 : 0)
        await first.connect()
      }
      expect(server.decrypt(server.find('/Secret/parts.bin')!, 1, PASSWORD).equals(data)).toBe(true)
    })
    it('cleans up failed and canceled uploads', async () => {
      const { session } = await start()
      await expect(session.features.write!(file('/Room/a.bin'), bufferStream('short'), { size: 10 })).rejects.toMatchObject({ code: 'local-io' })
      await expect(session.features.write!(file('/Room/a.bin'), new Readable({ read() { this.destroy(Object.assign(new Error('disk'), { code: 'EIO' })) } }), { size: 10 })).rejects.toMatchObject({ code: 'local-io' })
      const controller = new AbortController()
      const source = new Readable({ read() { this.push(randomBytes(1000)); setTimeout(() => controller.abort(), 20) } })
      await expect(session.features.write!(file('/Room/a.bin'), source, { size: 100 * MB, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(source.destroyed).toBe(true)
      expect(server.uploads.size).toBe(0)
      const { multipart } = session.features
      const upload = await multipart!.create(file('/Room/a.bin'), { size: 5 })
      await multipart!.abort(upload)
      await multipart!.abort(upload)
      expect(server.uploads.size).toBe(0)
      expect(server.find('/Room/a.bin')).toBeUndefined()
    })
    it('discards an upload that was opened while it was canceled', async () => {
      const { session } = await start()
      for (const [i, begin] of [
        (signal: AbortSignal) => session.features.multipart!.create(file('/Room/a.bin'), { size: 5, signal }),
        (signal: AbortSignal) => put(session, '/Room/a.bin', 'hello', { signal }),
      ].entries()) {
        const controller = new AbortController()
        server.before = async r => { if (r.method === 'POST' && r.path.endsWith('/nodes/files/uploads')) controller.abort() }
        await expect(begin(controller.signal)).rejects.toMatchObject({ code: 'canceled' })
        await expect.poll(() => server.seen.filter(r => r.method === 'DELETE' && r.path.includes('/uploads/')).length).toBe(i + 1)
        expect(server.uploads.size).toBe(0)
      }
    })
    it.each([true, false])('does not store the beginning of a longer source or incomplete parts (S3 %s)', async s3 => {
      server.s3 = s3
      const { session } = await start()
      await expect(session.features.write!(file('/Room/a.bin'), bufferStream('0123456789'), { size: 4 })).rejects.toMatchObject({ code: 'local-io' })
      await expect(session.features.write!(file('/Room/a.bin'), Readable.from([Buffer.from('0123'), Buffer.from('4')], { objectMode: false }), { size: 4 })).rejects.toMatchObject({ code: 'local-io' })
      const { multipart } = session.features
      const upload = await multipart!.create(file('/Room/a.bin'), {})
      delete upload.state!.size
      const sized = await multipart!.create(file('/Room/a.bin'), { size: 8 })
      const part = await multipart!.uploadPart(sized, 1, bufferStream('0123'), { offset: 0, size: 4 })
      await expect(multipart!.complete(sized, [part])).rejects.toMatchObject({ code: 'interoperability' })
      for (const u of [upload, sized]) await multipart!.abort(u)
      expect(server.find('/Room/a.bin')).toBeUndefined()
      expect(server.uploads.size).toBe(0)
    })
    it.each([true, false])('recognizes a finished upload after a lost answer (S3 %s)', async s3 => {
      server.s3 = s3
      server.room('Secret', { encrypted: true })
      const { session } = await start({ options: { 'connection.retry': '2' }, answers: [{ password: PASSWORD }] })
      for (const path of ['/Room/a.txt', '/Secret/a.txt']) {
        await put(session, path, 'old')
        let drops = 1
        server.drop = r => r.method === 'PUT' && /\/(uploads\/[^/]+|s3)$/.test(r.path) && drops-- > 0
        const { ref } = await put(session, path, 'new')
        expect(ref.fileId).toBe(String(server.find(path)!.id))
        expect((await get(session, ref)).toString()).toBe('new')
        // The request did not arrive: the file is the old one, although it has the same size.
        drops = 0
        server.intercept = r => r.method === 'PUT' && /\/(uploads\/[^/]+|s3)$/.test(r.path) ? { status: 503 } : undefined
        await expect(session.features.write!(file(path), bufferStream('xyz'), { size: 3 })).rejects.toMatchObject({ code: 'retriable' })
        server.intercept = undefined
        expect((await get(session, file(path))).toString()).toBe('new')
      }
    }, 20_000)
    it('sends a chunk only once', async () => {
      server.s3 = false
      const { session } = await start({ options: { 'connection.retry': '2' } })
      server.drop = r => r.method === 'POST' && r.path.startsWith('/v4/uploads/')
      await expect(session.features.write!(file('/Room/a.txt'), bufferStream('abc'), {})).rejects.toMatchObject({ code: 'connection-lost' })
      expect(server.requests('POST /v4/uploads/{token}')).toHaveLength(1)
    })
    it('does not wait for the cleanup when the server is stuck', async () => {
      const { session } = await start()
      server.stall = r => r.method === 'DELETE' || Boolean(r.query.partNumber)
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 100)
      const started = Date.now()
      await expect(put(session, '/Room/a.txt', 'abc', { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(Date.now() - started).toBeLessThan(1000)
    })
    it('refuses another range than the one asked for', async () => {
      const { session } = await start()
      await put(session, '/Room/a.txt', '0123456789')
      server.intercept = r => r.path.includes('/downloads/') ? { status: 206, raw: Buffer.from('012345'), headers: { 'content-range': 'bytes 0-5/10' } } : undefined
      await expect(get(session, file('/Room/a.txt'), { offset: 4 })).rejects.toMatchObject({ code: 'interoperability' })
    })
    it('reports failures of the storage and of the completion', async () => {
      const { session } = await start()
      server.intercept = r => r.method === 'PUT' && r.query.partNumber ? { status: 503, raw: Buffer.from('<Error/>') } : undefined
      await expect(put(session, '/Room/a.bin', 'abc')).rejects.toMatchObject({ code: 'retriable' })
      server.intercept = undefined
      await session.features.mkdir!(folder('/Room/a.bin'))
      await expect(put(session, '/Room/a.bin', 'abc')).rejects.toMatchObject({ code: 'conflict', message: 'A folder or data room cannot be overwritten.' })
    })
    it('does not mistake expired transfer links for a failed login', async () => {
      server.s3 = false
      const refresh = vi.fn()
      const { session } = await start({ oauth: { refresh } })
      await put(session, '/Room/a.txt', 'abc')
      server.intercept = r => { if (r.path.includes('/downloads/')) server.downloads.clear(); return undefined }
      await expect(get(session, file('/Room/a.txt'))).rejects.toMatchObject({ code: 'retriable', status: 401 })
      const upload = await session.features.multipart!.create(file('/Room/a.txt'), { size: 3 })
      server.uploads.clear()
      await expect(session.features.multipart!.uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 3 })).rejects.toMatchObject({ code: 'not-found', status: 401 })
      expect(refresh).not.toHaveBeenCalled()
      // Without upload tokens it is the login that has expired.
      server.legacy = true
      const plain = await session.features.multipart!.create(file('/Room/a.txt'), { size: 3 })
      server.tokens.clear()
      await expect(session.features.multipart!.uploadPart(plain, 1, bufferStream('abc'), { offset: 0, size: 3 })).rejects.toMatchObject({ code: 'login-failure', status: 401 })
    })
    it('compares the checksum of uploads through the server', async () => {
      server.s3 = false
      const { session } = await start()
      server.intercept = r => { if (r.method === 'PUT') for (const u of server.uploads.values()) u.content = Buffer.from('bad'); return undefined }
      await expect(put(session, '/Room/a.txt', 'abc')).rejects.toMatchObject({ code: 'checksum-mismatch' })
    })
    it.each([true, false])('cancels uploads while the source does not deliver (S3 %s)', async s3 => {
      server.s3 = s3
      server.room('Secret', { encrypted: true })
      const { session } = await start({ options: { 'dracoon.upload.multipart.chunksize': String(5 * MB) } })
      for (const target of [file('/Room/a.bin'), file('/Secret/a.bin')]) {
        await checkStalledUpload(randomBytes(1000), (source, signal) => session.features.write!(target, source, { size: 5000, signal }))
        await checkStalledUpload(randomBytes(5 * MB + 1000), (source, signal) => session.features.write!(target, source, { size: 10 * MB, signal }))
        await checkStalledUpload(randomBytes(1000), (source, signal) => session.features.write!(target, source, { signal }))
        const upload = await session.features.multipart!.create(target, { size: 5000 })
        await checkStalledUpload(randomBytes(1000), (source, signal) => session.features.multipart!.uploadPart(upload, 1, source, { offset: 0, size: 5000, signal }))
        await session.features.multipart!.abort(upload)
        expect(server.find(target.path)).toBeUndefined()
      }
      expect(server.uploads.size).toBe(0)
    })
    it('closes the connection of downloads when the server stops in the middle', async () => {
      server.room('Secret', { encrypted: true })
      const { session } = await start({ answers: [{ password: PASSWORD }] })
      const stalled = await new StalledServer().start()
      try {
        for (const path of ['/Room/a.bin', '/Secret/a.bin']) {
          await put(session, path, Buffer.alloc(STALLED_SIZE))
          server.intercept = r => r.path.endsWith('/downloads') ? { status: 200, body: { downloadUrl: `${stalled.origin}/api/v4/downloads/${'x'.repeat(32)}` } } : undefined
          await checkStalledDownload({ ...session.features, read: (f, o) => session.features.read(f, { ...o, unverified: true }) }, path, stalled)
          server.intercept = undefined
        }
      } finally { await stalled.stop() }
    })
    it('cancels downloads and reports lost connections', async () => {
      const { session } = await start()
      const data = randomBytes(8 * MB)
      await put(session, '/Room/big.bin', data)
      const controller = new AbortController()
      const canceled = await session.features.read(file('/Room/big.bin'), { signal: controller.signal })
      await canceled[Symbol.asyncIterator]().next()
      controller.abort()
      await expect(readAll(canceled)).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
      server.intercept = r => r.path.includes('/downloads/') ? { status: 200, raw: data.subarray(0, 1000), headers: { 'content-length': String(data.length) } } : undefined
      setTimeout(() => server.stop(), 300)
      await expect(get(session, file('/Room/big.bin'))).rejects.toMatchObject({ name: 'BackendError', code: 'connection-lost' })
      server = await new DracoonServer().start()
    })
  })

  describe('encrypted rooms', () => {
    beforeEach(() => { server.room('Secret', { encrypted: true, members: [1, 2, 3, 4] }) })
    const context = { answers: [{ password: PASSWORD, save: true }] }

    it('uploads without password, and gives the key to everyone in the room', async () => {
      server.addUser(2, 'max', [stored('js kp_rsa2048'), stored('js kp_rsa4096')])
      server.addUser(3, 'eve', [stored('swift kp_rsa4096')])
      server.addUser(4, 'new')
      const { session, context: c } = await start()
      const result = await put(session, '/Secret/a.txt', 'Triple-Crypt')
      expect(c.prompts).toEqual([])
      expect(result.attributes.checksum).toBeUndefined()
      const node = server.find('/Secret/a.txt')!
      expect(node.content.toString()).not.toBe('Triple-Crypt')
      expect(server.decrypt(node, 1, PASSWORD).toString()).toBe('Triple-Crypt')
      expect(server.decrypt(node, 2, pair('js kp_rsa4096').password).toString()).toBe('Triple-Crypt')
      expect(server.decrypt(node, 3, pair('swift kp_rsa4096').password).toString()).toBe('Triple-Crypt')
      expect(node.keys.map(k => [k.userId, k.key.version])).toEqual([[1, 'RSA-4096/AES-256-GCM'], [2, 'A'], [2, 'RSA-4096/AES-256-GCM'], [3, 'RSA-4096/AES-256-GCM']])
    })
    it('asks for the decryption password once for all sessions and saves it apart from the login', async () => {
      const save = vi.fn()
      const { session, context: c } = await start({ answers: [{ password: 'wrong' }, { password: PASSWORD, save: true }] })
      c.login.succeeded = save
      await put(session, '/Secret/a.txt', 'abc')
      const other = await start()
      expect((await get(session, file('/Secret/a.txt'))).toString()).toBe('abc')
      expect((await get(other.session, file('/Secret/a.txt'), { offset: 1, length: 1, unverified: true })).toString()).toBe('b')
      expect(c.prompts.map(p => [p.title, p.reason])).toEqual([['Decryption Password', 'Enter your decryption password to open encrypted data rooms.'], ['Decryption Password', 'The decryption password is wrong.']])
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ username: 'Triple-Crypt jane' }), oauth, { password: PASSWORD, save: true, username: 'Triple-Crypt jane' })
      for (const s of [session, other.session]) await s.close()
      const later = await start({ credentials: { password: PASSWORD } })
      expect((await get(later.session, file('/Secret/a.txt'))).toString()).toBe('abc')
      expect(later.context.prompts).toEqual([])
    })
    it('does not cancel others that wait for the same keys', async () => {
      const { session } = await start(context)
      const controller = new AbortController()
      server.intercept = r => { if (r.path.endsWith('/keypairs')) controller.abort(); return undefined }
      const [first, second] = await Promise.allSettled([put(session, '/Secret/a.txt', 'a', { signal: controller.signal }), put(session, '/Secret/b.txt', 'b')])
      expect(first).toMatchObject({ status: 'rejected', reason: { code: 'canceled' } })
      expect(second).toMatchObject({ status: 'fulfilled' })
    })
    it('limits the size of encrypted files', async () => {
      const { session } = await start()
      await expect(session.features.multipart!.create(file('/Secret/huge.bin'), { size: 64 * 1024 ** 3 })).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('64 GB') })
      expect(server.uploads.size).toBe(0)
    })
    it('gives up when the password prompt is canceled', async () => {
      const { session } = await start()
      await put(session, '/Secret/a.txt', 'abc')
      await expect(get(session, file('/Secret/a.txt'))).rejects.toMatchObject({ code: 'login-canceled' })
    })
    it('never sends clear text into a room that was encrypted meanwhile', async () => {
      const { session } = await start(context)
      await listAll(session, folder('/Room'))
      server.find('/Room')!.encrypted = true
      await put(session, '/Room/a.txt', 'Triple-Crypt')
      const node = server.find('/Room/a.txt')!
      expect(node.content.toString()).not.toBe('Triple-Crypt')
      expect(server.decrypt(node, 1, PASSWORD).toString()).toBe('Triple-Crypt')
      server.me.pairs = []
      const sent = server.requests('POST /v4/nodes/files/uploads').length
      const other = await start()
      await expect(put(other.session, '/Room/b.txt', 'x')).rejects.toMatchObject({ code: 'login-canceled' })
      expect(server.requests('POST /v4/nodes/files/uploads')).toHaveLength(sent)
    })
    it('reads ranges of encrypted files only for callers that check the data themselves', async () => {
      const { session } = await start(context)
      await put(session, '/Secret/a.txt', '0123456789')
      await put(session, '/Room/a.txt', '0123456789')
      const { ranges } = session.features
      expect(await Promise.all(['/Secret/a.txt', '/Room/a.txt'].map(p => ranges!(file(p))))).toEqual([false, true])
      const item = await session.features.stat(file('/Secret/a.txt'))
      expect(await ranges!(item)).toBe(false)
      for (const range of [{ offset: 4 }, { length: 3 }, { offset: 2, length: 3 }]) await expect(session.features.read(item, range)).rejects.toMatchObject({ code: 'unsupported', path: item.path })
      expect((await get(session, item, { offset: 4, unverified: true })).toString()).toBe('456789')
      expect((await get(session, item, { offset: 0 })).toString()).toBe('0123456789')
    })
    it('withholds the end of a damaged file, so that nobody takes it for complete', async () => {
      const { session } = await start(context)
      const data = randomBytes(100_000)
      await put(session, '/Secret/a.txt', data)
      server.find('/Secret/a.txt')!.content[500]! ^= 1
      let received = 0
      const stream = await session.features.read(file('/Secret/a.txt'))
      await expect((async () => { for await (const chunk of stream) received += (chunk as Buffer).length })()).rejects.toMatchObject({ code: 'checksum-mismatch' })
      expect(received).toBeLessThan(data.length)
    })
    it('detects manipulated files', async () => {
      const { session } = await start(context)
      await put(session, '/Secret/a.txt', randomBytes(100_000))
      server.find('/Secret/a.txt')!.content[500]! ^= 1
      await expect(get(session, file('/Secret/a.txt'))).rejects.toMatchObject({ code: 'checksum-mismatch' })
    })
    it('explains missing file keys', async () => {
      const { session } = await start(context)
      await put(session, '/Secret/a.txt', 'abc')
      server.find('/Secret/a.txt')!.keys = []
      await expect(get(session, file('/Secret/a.txt'))).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('no key') })
    })
    it('creates keys for new users in the background', async () => {
      const { session } = await start(context)
      for (let i = 0; i < 3; i++) await put(session, `/Secret/${i}.txt`, String(i))
      server.addUser(2, 'max', [stored('js kp_rsa4096')])
      // A damaged key of one user does not affect the others.
      server.addUser(3, 'eve', [{ ...stored('swift kp_rsa4096'), publicKeyContainer: { version: 'RSA-4096', publicKey: 'damaged' } }])
      await get(session, file('/Secret/0.txt'))
      await vi.waitFor(() => { for (let i = 0; i < 3; i++) expect(server.decrypt(server.find(`/Secret/${i}.txt`)!, 2, pair('js kp_rsa4096').password).toString()).toBe(String(i)) })
      expect(server.find('/Secret/0.txt')!.keys.some(k => k.userId === 3)).toBe(false)
    })
    it('gives keys for all files even if the server does not tell their exact number', async () => {
      const { session } = await start(context)
      await put(session, '/Secret/0.txt', '0')
      const { content, keys, parentId } = server.find('/Secret/0.txt')!
      server.addUser(2, 'max', [stored('js kp_rsa4096')])
      // Entries that cannot be handled stay in the list and shift the pages.
      server.addUser(3, 'eve', [{ ...stored('swift kp_rsa4096'), publicKeyContainer: { version: 'RSA-4096', publicKey: 'damaged' } }])
      for (let i = 1; i < 250; i++) server.addFile(parentId, `${i}.txt`, content, [...keys])
      server.vagueTotals = true
      await get(session, file('/Secret/0.txt'))
      await vi.waitFor(() => expect([...server.nodes.values()].filter(n => n.type === 'file' && !n.keys.some(k => k.userId === 2))).toEqual([]), 15_000)
    }, 20_000)
    it('creates a key pair for accounts without one', async () => {
      server.me.pairs = []
      const { session, context: c } = await start({ answers: [{ password: 'short' }, { password: 'only letters' }, { password: 'L0nger password' }, { password: 'typo' }, { password: 'Tr1ple-Crypt!' }, { password: 'Tr1ple-Crypt!', save: true }] })
      await put(session, '/Secret/a.txt', 'abc')
      expect(c.prompts.map(p => p.reason.slice(0, 27))).toEqual(['Your account has no key for', 'The password must have at l', 'The password must contain 3', 'Repeat the decryption passw', 'The passwords do not match.', 'Repeat the decryption passw'])
      expect(server.me.pairs.map(p => p.publicKeyContainer.version)).toEqual(['RSA-4096'])
      expect(server.decrypt(server.find('/Secret/a.txt')!, 1, 'Tr1ple-Crypt!').toString()).toBe('abc')
      expect((await get(session, file('/Secret/a.txt'))).toString()).toBe('abc')
      expect(c.prompts).toHaveLength(6)
    })
    it('does not move files between encrypted and other rooms', async () => {
      const { session } = await start(context)
      await put(session, '/Room/a.txt', 'abc')
      await put(session, '/Secret/b.txt', 'abc')
      const { move, copy } = session.features
      expect(move!.supported(file('/Room/a.txt'), file('/Secret/a.txt'))).toBe(false)
      expect(copy!.supported(file('/Secret/b.txt'), file('/Room/b.txt'))).toBe(false)
      await expect(copy!.run(file('/Secret/b.txt'), file('/Room/b.txt'))).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('encryption') })
      server.addUser(2, 'max', [stored('js kp_rsa4096')])
      server.room('Secret 2', { encrypted: true, members: [1, 2] })
      await get(session, file('/Secret/b.txt'))
      await move!.run(file('/Secret/b.txt'), file('/Secret 2/b.txt'))
      await vi.waitFor(() => expect(server.decrypt(server.find('/Secret 2/b.txt')!, 2, pair('js kp_rsa4096').password).toString()).toBe('abc'))
    })
  })

  describe('shares', () => {
    const expires = Date.UTC(2040, 0, 1)
    it('creates download and upload shares', async () => {
      const { session } = await start()
      server.addUser(2, 'max')
      server.find('/Room')!.members.push(2)
      const item = await session.features.stat((await put(session, '/Room/a.txt', 'abc')).ref)
      const { share } = session.features
      expect(await share!.recipients!(item)).toEqual([{ id: 'max@example.net', label: 'max Example <max@example.net>' }])
      const download = await share!.download!.create(item, { password: 'long enough', expires, recipient: 'max@example.net' })
      const [created] = server.shares
      expect(download).toEqual({ kind: 'share', url: `${server.url}/public/download-shares/${created.accessKey}`, label: 'Download Share', expires })
      expect(created.request).toEqual({ nodeId: server.find('/Room/a.txt')!.id, password: 'long enough', expiration: { enableExpiration: true, expireAt: '2040-01-01T00:00:00.000Z' } })
      expect(server.mails).toEqual([{ recipients: ['max@example.net'], body: `Jane Doe has shared "a.txt":\n\n${download.url}` }])
      expect(await share!.download!.create(folder('/Room'))).toEqual({ kind: 'share', url: expect.any(String), label: 'Download Share' })
      const upload = await share!.upload!.create(folder('/Room'), { expires })
      expect(upload).toMatchObject({ url: `${server.url}/public/upload-shares/${server.shares[2].accessKey}`, expires })
      expect(share!.upload!.supported(item)).toBe(false)
      await expect(share!.download!.create(item, { password: 'short' })).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('password policy') })
    })
    it('protects encrypted files with a key pair of their own', async () => {
      server.room('Secret', { encrypted: true })
      const { session, context } = await start({ answers: [{ password: PASSWORD }] })
      const { ref } = await put(session, '/Secret/a.txt', 'abc')
      const { download } = session.features.share!
      expect(download!.supported(folder('/Secret'))).toBe(false)
      await expect(download!.create(ref)).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('password') })
      await expect(download!.create(ref, { password: 'letters only' })).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('3 of these') })
      await download!.create(ref, { password: 'Sh4red secret' })
      const { request } = server.shares[0] as { request: { keyPair: KeyPairContainer; fileKey: EncryptedKey; password?: string } }
      expect(JSON.stringify(server.seen.map(r => r.body))).not.toContain('Sh4red secret')
      const key = decryptFileKey(request.fileKey, await decryptPrivateKey(request.keyPair.privateKeyContainer, 'Sh4red secret'))
      expect(key.tag!.toString('base64')).toBe(server.find('/Secret/a.txt')!.keys[0]!.key.tag)
      expect(context.prompts).toHaveLength(1)
      await expect(download!.create(folder('/Secret'), { password: 'Sh4red secret' })).rejects.toMatchObject({ code: 'unsupported' })
    })
  })
})