import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { OAuthConfig, PathRef, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { serviceSas } from '../../../src/protocols/azure/auth.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { MOCK_ACCOUNT, MOCK_KEY, MOCK_TOKEN, MockAzure } from './mock.ts'

const put = (s: Session, path: string, data: string, o = {}) => s.features.write!(file(path), bufferStream(data), { size: data.length, ...o })
const text = async (s: Session, ref: PathRef, o = {}) => (await readAll(await s.features.read(ref, o))).toString()
const collect = async (list: AsyncIterable<RemoteItem[]>) => { const out: RemoteItem[] = []; for await (const items of list) out.push(...items); return out }

const shared = new MockAzure()
conformance('azure hierarchical namespace', {
  root: '/fs',
  async connect() {
    await shared.start()
    shared.containers.set('fs', new Map())
    return (await shared.connect()).session
  },
  teardown: () => shared.stop(),
})

describe('hierarchical namespace', () => {
  let mock: MockAzure, s: Session
  beforeAll(async () => { mock = await new MockAzure().start(); mock.containers.set('fs', new Map()); s = (await mock.connect()).session })
  afterAll(async () => { await s?.close(); await mock?.stop() })
  beforeEach(() => { mock.containers.set('fs', new Map()); mock.deleted = []; mock.log = []; mock.portions = 1; mock.copyPolls = 0; mock.failCopy = undefined; mock.denySyncCopy = false; mock.denyBatch = false; mock.corruptRange = false })

  it('uses the Data Lake endpoint only for folder operations', async () => {
    mock.hosts.clear()
    await put(s, '/fs/a.txt', 'a')
    expect([...mock.hosts]).toEqual([])
    await s.features.mkdir!(folder('/fs/dir'))
    expect([...mock.hosts]).toEqual([`${MOCK_ACCOUNT}.dfs.core.windows.net`])
    await expect(s.features.mkdir!(folder('/fs/dir'))).rejects.toMatchObject({ code: 'conflict', path: '/fs/dir' })
  })
  it('renames folders in portions and between containers', async () => {
    mock.containers.set('other', new Map())
    mock.portions = 3
    for (const n of ['x', 'y z', 'ü']) mock.put('fs', `from & to/${n}`, n)
    const moved = await s.features.move!.run(folder('/fs/from & to'), folder('/other/moved'))
    expect(moved).toMatchObject({ path: '/other/moved', type: 'directory' })
    expect(mock.log.filter(o => o === 'PUT rename')).toHaveLength(3)
    expect((await listAll(s, folder('/other/moved'))).map(i => i.name)).toEqual(['x', 'y z', 'ü'])
    await expect(listAll(s, folder('/fs/from & to'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('replaces only when allowed', async () => {
    mock.put('fs', 'a/1', '1'); mock.put('fs', 'b/2', '2')
    const { move } = s.features
    await expect(move!.run(folder('/fs/a'), folder('/fs/b'))).rejects.toMatchObject({ code: 'conflict' })
    await move!.run(folder('/fs/a'), folder('/fs/b'), { overwrite: true })
    expect((await listAll(s, folder('/fs/b'))).map(i => i.name)).toEqual(['1'])
    await expect(move!.run(file('/fs/b/1'), file('/fs/no-such-folder/1'))).rejects.toMatchObject({ code: 'conflict' })
    await expect(move!.run(file('/fs/gone'), file('/fs/x'))).rejects.toMatchObject({ code: 'not-found' })
    expect(move!.supported({ path: '/fs', type: 'volume' }, { path: '/fs2', type: 'volume' })).toBe(false)
  })
  it('deletes folders with their contents in portions', async () => {
    mock.portions = 2
    mock.put('fs', 'd/e/f', 'f')
    await s.features.delete!.run([folder('/fs/d')])
    expect(mock.log.filter(o => o.startsWith('DELETE'))).toEqual(['DELETE path', 'DELETE path'])
    expect(await listAll(s, folder('/fs'))).toEqual([])
  })
  it('reads and changes permissions, owners and access control lists', async () => {
    const { permissions, acl } = s.features
    mock.put('fs', 'dir/f.txt', 'x')
    const f = file('/fs/dir/f.txt')
    await permissions!.set(f, 0o640)
    await permissions!.setOwner!(f, 'owner-oid')
    await permissions!.setGroup!(f, 'group-oid')
    expect((await listAll(s, folder('/fs/dir')))[0]!.attributes).toMatchObject({ mode: 0o640, owner: 'owner-oid', group: 'group-oid' })
    await permissions!.set(folder('/fs/dir'), 0o1777)
    expect((await s.features.stat(folder('/fs/dir'))).attributes.mode).toBe(0o1777)
    const entries = 'user::rwx,user:11059fcc-5514-4800-b5f8-49808b9cfab6:r-x,group::r-x,mask::r-x,other::---,default:user::rwx,default:user:11059fcc-5514-4800-b5f8-49808b9cfab6:rw-,default:group::r-x,default:other::---'
    mock.node('fs', 'dir')!.acl = entries
    const current = await acl!.get(folder('/fs/dir'))
    expect(current.entries).toHaveLength(9)
    expect(current.entries[1]).toEqual({ kind: 'user', identifier: '11059fcc-5514-4800-b5f8-49808b9cfab6', role: 'r-x', displayName: '11059fcc-5514-4800-b5f8-49808b9cfab6' })
    expect(current.entries[5]).toMatchObject({ kind: 'owner', identifier: 'default:owner', displayName: 'Owner (default)' })
    await acl!.set(folder('/fs/dir'), current)
    expect(mock.node('fs', 'dir')!.acl).toBe(entries)
    expect((await s.features.stat(folder('/fs/dir'))).attributes.mode).toBe(0o750)
    await expect(acl!.set(f, { entries: [{ kind: 'user', identifier: '', role: 'rwx' }] })).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(acl!.roles(f)).toContain('r-x')
  })
  it('keeps the marker of folders when their metadata changes', async () => {
    await s.features.mkdir!(folder('/fs/m'))
    await s.features.metadata!.set(folder('/fs/m'), { Note: 'x' })
    expect(mock.node('fs', 'm')!.metadata).toEqual({ Note: 'x', hdi_isfolder: 'true' })
    expect(await s.features.metadata!.get(folder('/fs/m'))).toEqual({ Note: 'x' })
  })
  it('shows deleted files and restores them', async () => {
    await put(s, '/fs/dir/lost & found.txt', 'back')
    await s.features.delete!.run([file('/fs/dir/lost & found.txt')])
    expect(await listAll(s, folder('/fs/dir'))).toEqual([])
    const [deleted] = await collect(s.features.list(folder('/fs/dir'), { versions: true }))
    expect(deleted).toMatchObject({ name: 'lost & found.txt', versionId: expect.stringMatching(/^deletion:\d+$/), attributes: { trashed: true, previousVersion: true } })
    expect(await s.features.versioning!.versions(file('/fs/dir/lost & found.txt'))).toMatchObject([{ versionId: deleted!.versionId }])
    await expect(s.features.read(deleted!)).rejects.toMatchObject({ code: 'unsupported' })
    await expect(s.features.delete!.run([deleted!])).rejects.toMatchObject({ code: 'unsupported' })
    await s.features.versioning!.revert!(deleted!)
    expect(await text(s, file('/fs/dir/lost & found.txt'))).toBe('back')
  })
  it('moves with a signature', async () => {
    const sas = serviceSas(Buffer.from(MOCK_KEY, 'base64'), { account: MOCK_ACCOUNT, container: 'fs', permissions: 'racwdlmeop', expires: Date.now() + 60_000, https: false })
    mock.put('fs', 'a.txt', 'a')
    const { session, context } = await mock.connect({ credentials: { password: sas }, vendor: 'sas', host: { defaultPath: '/fs' } })
    await session.features.move!.run(file('/fs/a.txt'), file('/fs/b.txt'))
    expect(await text(session, file('/fs/b.txt'))).toBe('a')
    expect(context.lines.map(l => l.line).join('\n')).not.toMatch(/sig=[^*]/)
    await session.close()
  })

  describe('copies', () => {
    it('wait for the server when it copies in the background', async () => {
      mock.put('fs', 'src', 'content')
      mock.denySyncCopy = true
      mock.copyPolls = 2
      await s.features.copy!.run(file('/fs/src'), file('/fs/dst'))
      expect(mock.log.filter(o => o === 'PUT copy')).toHaveLength(2)
      expect(await text(s, file('/fs/dst'))).toBe('content')
    })
    it('report failures and leave nothing behind', async () => {
      mock.put('fs', 'src', 'content')
      Object.assign(mock, { denySyncCopy: true, copyPolls: 1, failCopy: '500 InternalServerError "Copy failed when reading the source."' })
      await expect(s.features.copy!.run(file('/fs/src'), file('/fs/dst'))).rejects.toMatchObject({ message: expect.stringMatching(/when reading the source/) })
      expect(mock.node('fs', 'dst')).toBeUndefined()
    })
    it('end on the server when canceled', async () => {
      mock.put('fs', 'src', 'content')
      Object.assign(mock, { denySyncCopy: true, copyPolls: 1000 })
      await expect(s.features.copy!.run(file('/fs/src'), file('/fs/dst'), { signal: AbortSignal.timeout(400) })).rejects.toMatchObject({ code: 'canceled' })
      expect(mock.log.slice(-2)).toEqual(['PUT copy abort', 'DELETE blob'])
      expect(mock.node('fs', 'dst')).toBeUndefined()
    })
  })

  it('repeats what a batch could not delete', async () => {
    for (const n of ['1', '2', '3']) mock.put('fs', n, n)
    mock.busy.add('/fs/2')
    const deleted: string[] = []
    await s.features.delete!.run(['1', '2', '3'].map(n => file(`/fs/${n}`)), { onDeleted: i => deleted.push(i.path) })
    expect(deleted.sort()).toEqual(['/fs/1', '/fs/2', '/fs/3'])
    expect(mock.log.filter(o => o === 'POST batch' || o === 'DELETE blob')).toEqual(['POST batch', 'DELETE blob'])
    const { session } = await mock.connect()
    mock.denyBatch = true
    for (const n of ['1', '2']) mock.put('fs', n, n)
    await session.features.delete!.run(['1', '2'].map(n => file(`/fs/${n}`)))
    expect(await listAll(session, folder('/fs'))).toEqual([])
    await session.close()
  })
  it('detects damaged downloads', async () => {
    mock.put('fs', 'f', 'content')
    mock.corruptRange = true
    await expect(text(s, file('/fs/f'), { offset: 0, length: 4 })).rejects.toMatchObject({ code: 'checksum-mismatch' })
  })
  it('signs URLs of versions', async () => {
    const [, signed] = await s.features.urls!({ path: '/fs/v.txt', type: 'file', name: 'v.txt', versionId: '2024-01-02T03:04:05.1234567Z', attributes: {} })
    const url = new URL(signed!.url)
    expect([url.searchParams.get('sr'), url.searchParams.get('versionid')]).toEqual(['bv', '2024-01-02T03:04:05.1234567Z'])
    // The signature is valid, only the file is missing.
    expect((await fetch(signed!.url.replace(/^http:\/\/[^/]+/, `http://127.0.0.1:${mock.port}`))).status).toBe(400)
  })
})

describe('Microsoft Entra ID', () => {
  let mock: MockAzure
  beforeAll(async () => { mock = await new MockAzure().start(); mock.containers.set('fs', new Map()) })
  afterAll(() => mock.stop())
  const login = async (o: Parameters<MockAzure['connect']>[0] = {}) => {
    const configs: OAuthConfig[] = []
    const tokens = { accessToken: MOCK_TOKEN }
    const connection = await mock.connect({ vendor: 'entra', ...o, oauth: { authorize: async (_h, _d, config) => { configs.push(config); return tokens }, ...o.oauth } })
    return { ...connection, configs }
  }

  it('logs in at the server and tenant that the account announces', async () => {
    const { session, configs, context } = await login({ host: { hostname: `${MOCK_ACCOUNT}.blob.core.usgovcloudapi.net` } })
    expect(configs[0]).toMatchObject({
      authorizationUrl: 'https://login.microsoftonline.us/11111111-2222-3333-4444-555555555555/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.us/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token',
    })
    expect(context.saved).toMatchObject([{ username: MOCK_ACCOUNT }])
    await session.features.mkdir!(folder('/fs/gov'))
    expect([...mock.hosts]).toContain(`${MOCK_ACCOUNT}.dfs.core.usgovcloudapi.net`)
    await session.close()
  })
  it('ignores unknown login servers', async () => {
    mock.challenge = 'https://login.example.net/tenant/oauth2/authorize'
    const { session, configs } = await login()
    expect(configs[0]!.authorizationUrl).toMatch(/^https:\/\/login\.microsoftonline\.com\/organizations\//)
    await session.close()
  })
  it('detects the namespace without permission for account information', async () => {
    mock.denyAccountInfo = true
    const { session } = await login()
    expect(session.features.move).toBeDefined()
    await session.close()
    mock.denyAccountInfo = false
  })
  it('renews an expired token once for parallel requests', async () => {
    let renewals = 0
    const { session } = await login({ oauth: {
      authorize: async () => ({ accessToken: 'expired' }),
      refresh: async () => { renewals++; await new Promise(r => setTimeout(r, 30)); return { accessToken: MOCK_TOKEN } },
    } })
    expect(renewals).toBe(1)
    mock.put('fs', 'x', 'x')
    expect(await Promise.all([1, 2, 3].map(() => text(session, file('/fs/x'))))).toEqual(['x', 'x', 'x'])
    await session.features.copy!.run(file('/fs/x'), file('/fs/y'))
    expect(renewals).toBe(1)
    await session.close()
  })
  it('shows no signed URLs when keys may not be created', async () => {
    const { session } = await login()
    expect((await session.features.urls!(await session.features.stat(file('/fs/x')))).map(e => e.kind)).toEqual(['provider'])
    await session.close()
  })
})
