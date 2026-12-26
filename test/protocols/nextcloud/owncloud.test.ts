import { createHash, randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { MultipartUpload, OAuthConfig, OAuthTokens, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/nextcloud/descriptor.ts'
import { createOAuthService, createOAuthState } from '../../../src/core/auth/oauth.ts'
import { testCredentials, testLogger, testPreferences, testPrompts } from '../../core/auth/support.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext } from '../../support/context.ts'
import { CLIENT, PERSONAL, PROJECT, startCloud } from './server.ts'
import type { Cloud } from './server.ts'
import { connected, get, MIB, open, put } from './support.ts'
import { hasPython } from './wsgidav.ts'

const MODIFIED = Date.UTC(2021, 4, 6, 7, 8, 9)
const hash = (b: Buffer | string) => createHash('sha1').update(b).digest('hex')
const sha1 = (b: Buffer | string) => ({ algorithm: 'sha1' as const, hash: hash(b) })
const trashed = async (s: Session, dir: string): Promise<RemoteItem[]> => {
  const all: RemoteItem[] = []
  for await (const items of s.features.list(folder(dir), { versions: true })) all.push(...items)
  return all.filter(i => i.attributes.trashed)
}

describe.runIf(hasPython)('ownCloud Server', () => {
  let cloud: Cloud
  let s: Session
  beforeAll(async () => { cloud = await startCloud({ kind: 'owncloud' }); s = await connected(cloud, { id: 'owncloud' }) })
  afterAll(async () => { await s?.close(); await cloud?.close() })
  beforeEach(() => { cloud.take(); cloud.clearFaults() })

  conformance('ownCloud', { connect: () => connected(cloud, { id: 'owncloud' }) })

  it('lets the server verify checksums', async () => {
    expect(s.features.checksumAlgorithm).toBe('sha1')
    await put(s, '/ok.txt', 'content', { checksum: sha1('content') })
    expect((await s.features.stat(file('/ok.txt'))).attributes.checksum).toEqual(sha1('content'))
    await expect(put(s, '/bad.txt', 'content', { checksum: sha1('other') })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    // Unsupported algorithms are left out instead of failing the upload.
    await put(s, '/md5.txt', 'content', { checksum: { algorithm: 'md5', hash: createHash('md5').update('content').digest('hex') } })
  })
  it('restores versions with COPY', async () => {
    await put(s, '/v.txt', 'first', { modified: MODIFIED })
    await put(s, '/v.txt', 'second', { modified: MODIFIED + 60_000 })
    const { versioning } = s.features
    const [version, ...others] = await versioning!.versions(file('/v.txt'))
    expect(others).toEqual([])
    expect(versioning!.deletable).toBe(false)
    expect(await get(s, version!)).toBe('first')
    await versioning!.revert!(version!)
    expect(await get(s, file('/v.txt'))).toBe('first')
    expect(cloud.log.find(r => r.method === 'COPY')?.path).toMatch(/^\/remote\.php\/dav\/meta\/\d+\/v\/\d+$/)
  })
  it('restores from the trash but keeps existing files', async () => {
    await put(s, '/t.txt', 'old')
    await s.features.delete!.run([file('/t.txt')])
    await put(s, '/t.txt', 'new')
    const [item] = await trashed(s, '/')
    await expect(s.features.versioning!.revert!(item!)).rejects.toMatchObject({ code: 'conflict' })
    await s.features.move!.run(file('/t.txt'), file('/t2.txt'))
    await s.features.versioning!.revert!(item!)
    expect(await get(s, file('/t.txt'))).toBe('old')
  })
  it('uses locks of the WebDAV protocol', async () => {
    // wsgidav enforces them.
    await put(s, '/lock.txt', 'x')
    const token = await s.features.lock!.lock(file('/lock.txt'))
    const other = await connected(cloud, { id: 'owncloud' })
    await expect(put(other, '/lock.txt', 'y')).rejects.toMatchObject({ code: 'locked' })
    await put(other, '/lock.txt', 'z', { lockToken: token })
    await s.features.lock!.unlock(file('/lock.txt'), token)
    await put(other, '/lock.txt', 'y')
    await other.close()
  })
  it('uploads in chunks', async () => {
    const data = randomBytes(11 * MIB)
    await put(s, '/chunks.bin', data, { modified: MODIFIED })
    expect(cloud.log.filter(r => r.method === 'PUT')).toHaveLength(3)
    expect(hash(await readAll(await s.features.read(file('/chunks.bin'))))).toBe(hash(data))
  })
  it('links to the web interface', async () => {
    await put(s, '/link.txt', 'x')
    const item = await s.features.stat(file('/link.txt'))
    expect(item.attributes.link).toBe(`${cloud.origin}/f/${item.fileId}`)
  })
})

describe.runIf(hasPython)('Infinite Scale', () => {
  let cloud: Cloud
  let s: Session
  beforeAll(async () => { cloud = await startCloud({ kind: 'ocis' }); s = await connected(cloud, { id: 'owncloud' }) })
  afterAll(async () => { await s?.close(); await cloud?.close() })
  beforeEach(() => { cloud.take(); cloud.clearFaults() })

  conformance('Infinite Scale', { connect: () => connected(cloud, { id: 'owncloud' }), root: '/Personal' })
  conformance('Infinite Scale without spaces', {
    async connect() {
      const session = await connected(cloud, { id: 'owncloud', context: { options: { 'owncloud.spaces.enable': 'false' } } })
      await session.features.mkdir!(folder('/no-spaces'))
      return session
    },
    root: '/no-spaces',
  })

  describe('storage spaces', () => {
    it('lists them as virtual folders', async () => {
      expect((await listAll(s, folder('/'))).map(i => i.path)).toEqual(['/Personal', '/Spaces', '/Shares'])
      // The second project with the same name cannot be addressed.
      expect((await listAll(s, folder('/Spaces'))).map(i => i.path)).toEqual(['/Spaces/Marketing'])
      expect(await s.features.stat(folder('/Spaces'))).toMatchObject({ type: 'directory', name: 'Spaces' })
      await expect(s.features.stat(folder('/Spaces/Sales'))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('keeps the files of each space apart', async () => {
      await put(s, '/Spaces/Marketing/plan.txt', 'plan')
      expect((await listAll(s, folder('/Spaces/Marketing'))).map(i => i.path)).toEqual(['/Spaces/Marketing/plan.txt'])
      expect((await s.features.stat(file('/Spaces/Marketing/plan.txt'))).fileId).toMatch(`${PROJECT}!`)
      await writeFile(join(cloud.shared, 'from-bob.txt'), 'hi')
      expect((await listAll(s, folder('/Shares'))).map(i => i.name)).toEqual(['from-bob.txt'])
      // Paths outside of the virtual folders belong to the personal space.
      await put(s, '/relative.txt', 'x')
      expect(await get(s, file('/Personal/relative.txt'))).toBe('x')
      expect(await get(s, file('/remote.php/webdav/relative.txt'))).toBe('x')
    })
    it('moves only within a space', () => {
      const { move, copy } = s.features
      expect(move!.supported(file('/Personal/a'), file('/Personal/b'))).toBe(true)
      expect(move!.supported(file('/a'), file('/Personal/b'))).toBe(true)
      expect(move!.supported(file('/Personal/a'), file('/Spaces/Marketing/a'))).toBe(false)
      expect(copy!.supported(file('/Spaces/Marketing/a'), file('/Personal/a'))).toBe(false)
      expect(move!.supported(folder('/Personal'), folder('/Mine'))).toBe(false)
      expect(move!.supported(folder('/Spaces/Marketing'), folder('/Spaces/Sales'))).toBe(false)
    })
    it('does not change the virtual folders', async () => {
      await expect(s.features.mkdir!(folder('/Spaces/New'))).rejects.toMatchObject({ name: 'BackendError' })
      for (const path of ['/', '/Spaces', '/Personal', '/Spaces/Marketing']) await expect(s.features.delete!.run([folder(path)])).rejects.toMatchObject({ code: 'unsupported' })
      expect(cloud.log.some(r => r.method === 'DELETE' || r.method === 'MKCOL')).toBe(false)
    })
    it('reports the quota of the personal space', async () => {
      await s.features.quota!({ path: folder('/') })
      expect(cloud.log.at(-1)!.path).toBe(`/dav/spaces/${PERSONAL}/`)
    })
    it('has a trash per space', async () => {
      await put(s, '/Spaces/Marketing/old.txt', 'old')
      await s.features.delete!.run([file('/Spaces/Marketing/old.txt')])
      expect(await trashed(s, '/Personal')).toEqual([])
      const [item] = await trashed(s, '/Spaces/Marketing')
      expect(item).toMatchObject({ path: '/Spaces/Marketing/old.txt', attributes: { size: 3 } })
      await s.features.versioning!.revert!(item!)
      expect(await get(s, file('/Spaces/Marketing/old.txt'))).toBe('old')
    })
    it('restores versions', async () => {
      await put(s, '/Spaces/Marketing/v.txt', 'first', { modified: MODIFIED })
      await put(s, '/Spaces/Marketing/v.txt', 'second')
      const [version] = await s.features.versioning!.versions(file('/Spaces/Marketing/v.txt'))
      expect(await get(s, version!)).toBe('first')
      await s.features.versioning!.revert!(version!)
      expect(await get(s, file('/Spaces/Marketing/v.txt'))).toBe('first')
    })
    it('shares items of any space by their id', async () => {
      await put(s, '/Spaces/Marketing/flyer.txt', 'x')
      expect((await s.features.share!.download!.create(file('/Spaces/Marketing/flyer.txt'))).url).toMatch(/\/s\/tok\d+$/)
      expect(s.features.share!.upload!.supported(folder('/Spaces'))).toBe(false)
    })
    it('shares with people found by a search', async () => {
      // The server rejects a search without a term.
      const item = file('/Spaces/Marketing/flyer.txt'), share = s.features.share!
      await put(s, item.path, 'x')
      expect(share.recipientSearch).toBe(true)
      cloud.take()
      for (const query of [undefined, '', '  ', 'bo']) expect(await share.recipients!(item, query === undefined ? {} : { query })).toEqual([])
      expect(cloud.log).toEqual([])
      const found = await share.recipients!(item, { query: 'bob@example.net' })
      expect(found).toEqual([{ id: '0:bob', label: 'Bob Brown (bob@example.net)' }])
      await share.download!.create(item, { recipient: found[0]!.id })
      expect([...cloud.shares.values()].at(-1)).toMatchObject({ share_type: 0, share_with: 'bob', permissions: 1 })
      await expect(share.recipients!(item, { query: 'bob', signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'canceled' })
    })
  })

  describe('TUS', () => {
    const data = randomBytes(11 * MIB + 5)
    const start = (path: string, options = {}) => s.features.multipart!.create(file(path), { size: data.length, modified: MODIFIED, checksum: sha1(data), ...options })
    const send = (session: Session, upload: MultipartUpload, n: number, options = {}, size = 5 * MIB) => {
      const offset = (n - 1) * size
      const chunk = data.subarray(offset, offset + size)
      return session.features.multipart!.uploadPart(upload, n, bufferStream(chunk), { offset, size: chunk.length, ...options })
    }
    const content = async (path: string) => hash(await readAll(await s.features.read(file(path))))

    it('uploads with checksums and date', async () => {
      const upload = await start('/Personal/t \u00fc.bin')
      expect(JSON.parse(JSON.stringify(upload))).toEqual(upload)
      const parts = []
      for (const n of [1, 2, 3]) parts.push(await send(s, upload, n, { checksum: sha1(data.subarray((n - 1) * 5 * MIB, n * 5 * MIB)) }))
      const result = await s.features.multipart!.complete(upload, parts)
      expect(result.attributes).toMatchObject({ size: data.length, modified: MODIFIED, checksum: sha1(data) })
      expect(await content('/Personal/t \u00fc.bin')).toBe(hash(data))
      const patches = cloud.log.filter(r => r.method === 'PATCH')
      expect(patches.map(r => [r.headers['upload-offset'], String(r.headers['upload-checksum']).split(' ')[0]])).toEqual([['0', 'sha1'], [String(5 * MIB), 'sha1'], [String(10 * MIB), 'sha1']])
      // The offset is known from the previous answers.
      expect(cloud.log.some(r => r.method === 'HEAD')).toBe(false)
      expect(s.features.multipart).toMatchObject({ parallel: false })
    })
    it('continues in the middle of an interrupted part', async () => {
      const upload = await start('/Personal/broken.bin')
      await send(s, upload, 1)
      cloud.fault(r => r.method === 'PATCH', { dropAfter: 2 * MIB })
      await expect(send(s, upload, 2)).rejects.toMatchObject({ retriable: true })
      cloud.take()
      await send(s, upload, 2)
      expect(cloud.log.map(r => r.method)).toEqual(['HEAD', 'PATCH'])
      const offset = Number(cloud.log[1]!.headers['upload-offset'])
      expect(offset).toBeGreaterThan(5 * MIB)
      expect(Number(cloud.log[1]!.headers['content-length'])).toBe(10 * MIB - offset)
      await send(s, upload, 3)
      await s.features.multipart!.complete(upload, [1, 2, 3].map(number => ({ number, size: number === 3 ? MIB + 5 : 5 * MIB })))
      expect(await content('/Personal/broken.bin')).toBe(hash(data))
    })
    it('resumes in another session, with uneven parts', async () => {
      const upload = await start('/Personal/uneven.bin')
      const feature = s.features.multipart!
      const sizes = [5 * MIB + 7, 5 * MIB + 3000]
      await feature.uploadPart(upload, 1, bufferStream(data.subarray(0, sizes[0])), { offset: 0, size: sizes[0]! })
      await feature.uploadPart(upload, 2, bufferStream(data.subarray(sizes[0], sizes[0]! + sizes[1]!)), { offset: sizes[0]!, size: sizes[1]! })
      const saved: MultipartUpload = JSON.parse(JSON.stringify(upload))
      const other = await connected(cloud, { id: 'owncloud' })
      const parts = await other.features.multipart!.listParts!(saved)
      expect(parts).toEqual(sizes.map((size, i) => ({ number: i + 1, size })))
      const offset = sizes[0]! + sizes[1]!
      parts.push(await other.features.multipart!.uploadPart(saved, 3, bufferStream(data.subarray(offset)), { offset, size: data.length - offset }))
      await other.features.multipart!.complete(saved, parts)
      expect(await content('/Personal/uneven.bin')).toBe(hash(data))
      await other.close()
    })
    it('skips parts the server already has', async () => {
      const upload = await start('/Personal/repeat.bin')
      await send(s, upload, 1)
      cloud.take()
      await send(s, upload, 1)
      expect(cloud.log.map(r => r.method)).toEqual(['HEAD'])
    })
    it('accepts parts from alternating sessions', async () => {
      const other = await connected(cloud, { id: 'owncloud' })
      const upload = await start('/Personal/pool.bin')
      const parts = [await send(s, upload, 1), await send(other, upload, 2), await send(s, upload, 3)]
      await other.features.multipart!.complete(upload, parts)
      expect(await content('/Personal/pool.bin')).toBe(hash(data))
      await other.close()
    })
    it('detects damaged parts and can repeat them', async () => {
      const upload = await start('/Personal/damaged.bin')
      await expect(send(s, upload, 1, { checksum: sha1('something else') })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      await send(s, upload, 1)
      expect(cloud.log.filter(r => r.method === 'PATCH').map(r => r.headers['upload-offset'])).toEqual(['0', '0'])
    })
    it('reports expired uploads', async () => {
      const upload = await start('/Personal/expired.bin')
      expect(Date.parse(upload.state!.expires!)).toBeGreaterThan(Date.now())
      cloud.tus.clear()
      await expect(send(s, upload, 1)).rejects.toMatchObject({ code: 'not-found' })
      await expect(s.features.multipart!.listParts!(upload)).rejects.toMatchObject({ code: 'not-found' })
      cloud.take()
      await expect(s.features.multipart!.listParts!({ ...upload, state: { ...upload.state, expires: new Date(0).toUTCString() } })).rejects.toMatchObject({ code: 'not-found' })
      expect(cloud.log).toEqual([])
    })
    it('refuses to finish early and aborts silently', async () => {
      const upload = await start('/Personal/early.bin')
      await expect(s.features.multipart!.complete(upload, [await send(s, upload, 1)])).rejects.toMatchObject({ code: 'conflict' })
      await s.features.multipart!.abort(upload)
    })
    it('splits large files in `write`, also of unknown size', async () => {
      await put(s, '/Personal/large.bin', data, { modified: MODIFIED })
      expect(cloud.log.filter(r => r.method === 'PATCH')).toHaveLength(3)
      expect(await content('/Personal/large.bin')).toBe(hash(data))
      const result = await s.features.write!(file('/Personal/stream.bin'), bufferStream(data), { modified: MODIFIED })
      expect(result.attributes).toMatchObject({ size: data.length, modified: MODIFIED })
      expect(await content('/Personal/stream.bin')).toBe(hash(data))
    })
  })

  it('stores dates only with the content', async () => {
    expect(s.features.timestamps).toBeUndefined()
    expect((await put(s, '/Personal/date.txt', 'x', { modified: MODIFIED })).attributes.modified).toBe(MODIFIED)
    expect((await s.features.stat(file('/Personal/date.txt'))).attributes.modified).toBe(MODIFIED)
  })
})

describe.runIf(hasPython)('OpenID Connect', () => {
  let cloud: Cloud
  beforeAll(async () => { cloud = await startCloud({ kind: 'ocis', openid: true }) })
  afterAll(async () => { await cloud?.close() })
  beforeEach(() => { cloud.take(); cloud.state.tokens = new Set(['valid-token']) })

  const login = (first: OAuthTokens, renewed: OAuthTokens = { accessToken: 'renewed' }) => {
    const configs: OAuthConfig[] = []
    let refreshes = 0
    const oauth = {
      authorize: async (_h: unknown, _d: unknown, config: OAuthConfig) => { configs.push(config); return first },
      refresh: async () => { refreshes++; cloud.state.tokens.add('renewed'); return renewed },
    }
    return { ...open(cloud, { id: 'owncloud', vendor: 'ocis', context: { credentials: {}, oauth } }), configs, refreshes: () => refreshes }
  }
  it('bundles no client of another product', () => {
    for (const d of descriptors.filter(d => d.oauth)) expect(d.oauth).toMatchObject({ authorizationUrl: '', tokenUrl: '', pkce: true })
    expect(descriptors.some(d => d.oauth?.clientId || d.oauth?.clientSecret)).toBe(false)
  })
  it('finds the identity provider through the server', async () => {
    const { session, configs, context } = login({ accessToken: 'valid-token' })
    await session.connect()
    expect(configs).toEqual([{
      authorizationUrl: `${cloud.origin}/idp/authorize`, tokenUrl: `${cloud.origin}/idp/token`, scopes: ['openid', 'offline_access', 'profile'], redirectUri: 'http://127.0.0.1:0/', pkce: true,
      authorizationParams: { prompt: 'consent' },
    }])
    expect(cloud.log.filter(r => /well-known|status\.php/.test(r.path)).every(r => !r.headers.authorization)).toBe(true)
    await put(session, '/Personal/oidc.txt', 'token')
    expect(await get(session, file('/Personal/oidc.txt'))).toBe('token')
    expect(context.lines.some(l => l.line.includes('valid-token'))).toBe(false)
    expect(context.prompts).toEqual([])
    await session.close()
  })
  it('asks for the client registered by the administrator and logs in with it', async () => {
    const preferences = testPreferences()
    const log = testLogger()
    const prompts = testPrompts({ text: q => ({ value: q.secret ? '' : CLIENT, save: true }) })
    const credentials = testCredentials()
    const authState = createOAuthState({ credentials, preferences, log })
    const platform = { openExternal: async (url: string) => { await (await fetch(url)).text() } }
    const oauth = createOAuthService({ context: { ...createTestContext(), log }, prompts, platform, preferences, state: authState })
    const { session, context } = open(cloud, { id: 'owncloud', vendor: 'opencloud', context: { credentials: {}, oauth } })
    await session.connect()
    expect(await listAll(session, folder('/Personal'))).toBeInstanceOf(Array)
    expect(prompts.asked.map(q => q.kind)).toEqual(['text', 'text', 'oauth'])
    expect([...credentials.secrets.values()].join()).toContain(CLIENT)
    // An access token that the server withdrew is replaced with the refresh token, without the user.
    cloud.state.tokens.clear()
    await listAll(session, folder('/Personal'))
    expect(prompts.asked).toHaveLength(3)
    const traces = log.text() + context.lines.map(l => l.line).join('\n')
    for (const secret of [...cloud.state.tokens, 'refresh-me']) expect(traces).not.toContain(secret)
    await session.close()
  })
  it('takes the user name from the id token', async () => {
    const idToken = ['{"alg":"none"}', '{"preferred_username":"alice","sub":"1"}', 'x'].map(p => Buffer.from(p).toString('base64url')).join('.')
    for (const [token, saved] of [[idToken, [{ username: 'alice', oauth: { accessToken: 'valid-token', idToken } }]], ['broken', [{ oauth: { accessToken: 'valid-token', idToken: 'broken' } }]]] as const) {
      const { session, context } = login({ accessToken: 'valid-token', idToken: token })
      await session.connect()
      expect(context.saved).toEqual(saved)
      await session.close()
    }
  })
  it('renews tokens before they expire and after a 401', async () => {
    const early = login({ accessToken: 'valid-token', expiresAt: Date.now() + 1000 })
    await early.session.connect()
    expect(early.refreshes()).toBe(1)
    await early.session.close()
    const late = login({ accessToken: 'valid-token' })
    await late.session.connect()
    cloud.state.tokens.clear()
    await Promise.all([listAll(late.session, folder('/Personal')), listAll(late.session, folder('/Personal'))])
    expect(late.refreshes()).toBeGreaterThan(0)
    await late.session.close()
  })
  it('explains a server without passwords', async () => {
    await expect(connected(cloud, { id: 'owncloud' })).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('OpenID Connect') })
  })
  it('explains a server without OpenID Connect', async () => {
    const plain = await startCloud({ kind: 'nextcloud' })
    await expect(connected(plain, { id: 'owncloud', vendor: 'opencloud' })).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('OpenID Connect') })
    await plain.close()
  })
})
