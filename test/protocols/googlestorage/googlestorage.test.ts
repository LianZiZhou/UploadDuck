import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { GoogleStorage } from './mock.ts'
import { open } from './support.ts'

const volume = (name: string): PathRef => ({ path: `/${name}`, type: 'volume' })
const names = (items: RemoteItem[]) => items.map(i => i.path)
const collect = async (chunks: AsyncIterable<RemoteItem[]>) => { const out: RemoteItem[] = []; for await (const c of chunks) out.push(...c); return out }

let server: GoogleStorage
let session: Session
const reopen = async (options?: TestContextOptions, host = {}) => { await session?.close(); ({ session } = await open(server, options, host)); server.requests.length = 0 }
beforeAll(async () => { server = new GoogleStorage(); await server.start() })
afterAll(() => server.stop())
beforeEach(async () => {
  server.buckets.clear(); server.denied.clear()
  server.addBucket('b')
  await reopen()
  return async () => {
    await session.close()
    server.before = undefined; server.pageSize = 1000; server.rewriteSize = Infinity; server.moveSupported = true
    expect(server.violations.splice(0)).toEqual([])
  }
})

describe('listing', () => {
  it('combines pages, placeholders and folders without placeholder', async () => {
    for (const n of ['a.txt', 'd/', 'd/1', 'd/2', 'd/sub/x', 'e/f/g', 'z.txt']) server.put('b', n, n.endsWith('/') ? '' : n)
    server.put('b', 'old', '', { contentType: 'application/x-directory' })
    server.put('b', 'empty.txt', '')
    for (const size of [1, 2, 1000]) {
      server.pageSize = size
      expect((await listAll(session, volume('b'))).map(i => [i.path, i.type]).sort()).toEqual([
        ['/b/a.txt', 'file'], ['/b/d', 'directory'], ['/b/e', 'directory'], ['/b/empty.txt', 'file'], ['/b/old', 'directory'], ['/b/z.txt', 'file'],
      ])
      expect(names(await listAll(session, folder('/b/d'))).sort()).toEqual(['/b/d/1', '/b/d/2', '/b/d/sub'])
    }
    expect(await listAll(session, folder('/b/old'))).toEqual([])
    await expect(listAll(session, folder('/b/missing'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(listAll(session, volume('missing'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('describes buckets and files', async () => {
    server.put('b', 'plain', 'x', { contentType: 'text/plain', metadata: { 'goog-reserved-file-mtime': '1600000000' } })
    const [bucket] = await listAll(session, { path: '/', type: 'directory' })
    expect(bucket).toMatchObject({ type: 'volume', region: 'US', attributes: { region: 'US', storageClass: 'STANDARD' } })
    const item = await session.features.stat(file('/b/plain'))
    expect(item.attributes).toMatchObject({ modified: 1_600_000_000_000, contentType: 'text/plain', checksum: { algorithm: 'md5', hash: '9dd4e461268c8034f5c8564e155c67a6' } })
    expect(item.versionId).toBeUndefined()
    expect(await session.features.checksum!(file('/b/plain'))).toEqual({ algorithm: 'md5', hash: '9dd4e461268c8034f5c8564e155c67a6' })
    expect(await session.features.checksum!(file('/b/plain'), 'crc32c')).toMatchObject({ algorithm: 'crc32c' })
    expect(await session.features.checksum!(file('/b/plain'), 'sha256')).toBeUndefined()
  })
  it('finds files and folders by name', async () => {
    server.addBucket('c')
    for (const n of ['report.txt', 'x/Reports/', 'x/Reports/1.txt', 'x/y/my-report.doc', 'x/z']) server.put('b', n)
    server.put('c', 'q/report')
    server.pageSize = 2
    const search = async (where: PathRef, text: string) => names(await collect(session.features.search!(where, text))).sort()
    expect(await search(volume('b'), 'report')).toEqual(['/b/report.txt', '/b/x/Reports', '/b/x/y/my-report.doc'])
    expect(await search(folder('/b/x'), '*.txt')).toEqual(['/b/x/Reports/1.txt'])
    expect(await search({ path: '/', type: 'directory' }, 'report*')).toEqual(['/b/report.txt', '/b/x/Reports', '/c/q/report'])
  })
})

describe('versions', () => {
  beforeEach(async () => {
    await session.features.versioning!.config!.set(volume('b'), { enabled: true })
    server.put('b', 'f.txt', 'one', { metadata: { n: '1' }, storageClass: 'NEARLINE' }); server.put('b', 'f.txt', 'two'); server.put('b', 'f.txt', 'three'); server.put('b', 'f.txt.bak', 'other')
  })
  it('lists, reverts and deletes them', async () => {
    const { versioning, delete: del } = session.features
    expect(await versioning!.config!.get(volume('b'))).toEqual({ enabled: true })
    server.pageSize = 1
    const versions = await versioning!.versions(file('/b/f.txt'))
    expect(versions.map(v => [v.attributes.size, v.attributes.previousVersion])).toEqual([[3, true], [3, true]])
    expect((await collect(session.features.list(volume('b'), { versions: true }))).map(i => [i.name, i.versionId !== undefined])).toEqual([['f.txt', true], ['f.txt', true], ['f.txt', false], ['f.txt.bak', false]])
    await versioning!.revert!(versions[1]!)
    expect(server.live('b', 'f.txt')).toMatchObject({ data: Buffer.from('one'), meta: { metadata: { n: '1' }, storageClass: 'NEARLINE' } })
    await del!.run([versions[0]!])
    expect((await versioning!.versions(file('/b/f.txt'))).length).toBe(2)
    await versioning!.config!.set(volume('b'), { enabled: false })
    expect(await versioning!.config!.get(volume('b'))).toEqual({ enabled: false })
  })
  it('keeps previous versions of deleted files, and the bucket with them', async () => {
    await expect(session.features.delete!.run([volume('b')])).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('previous versions') })
    expect(await collect(session.features.list(volume('b')))).toEqual([])
    const all = await collect(session.features.list(volume('b'), { versions: true }))
    expect(all.length).toBe(4)
    await session.features.delete!.run([...all, volume('b')])
    expect(server.buckets.size).toBe(0)
  })
})

describe('copy and move', () => {
  const settings = { contentType: 'text/x-test', contentLanguage: 'de', cacheControl: 'no-store', metadata: { a: 'b' }, customTime: '2020-01-02T03:04:05Z', storageClass: 'COLDLINE' }
  const readers = [{ entity: 'allUsers', role: 'READER' }, { entity: 'user-owner@example.com', role: 'OWNER' }]
  it('keeps properties when copying in several steps', async () => {
    server.addBucket('c')
    server.rewriteSize = 40
    server.put('b', 'x', randomBytes(100), { ...settings, acl: readers })
    expect(await session.features.copy!.run(file('/b/x'), file('/b/y'))).toMatchObject({ path: '/b/y', attributes: { size: 100, storageClass: 'COLDLINE', modified: Date.UTC(2020, 0, 2, 3, 4, 5) } })
    expect(server.requests.filter(r => r.path.includes('/rewriteTo/')).length).toBe(3)
    expect(server.live('b', 'y')).toMatchObject({ meta: settings, acl: readers })
    // Another bucket has its own rules for access.
    await session.features.copy!.run(file('/b/x'), file('/c/y'))
    expect(server.live('c', 'y')).toMatchObject({ meta: settings })
    expect(server.live('c', 'y')!.acl.some(a => a.entity === 'allUsers')).toBe(false)
  })
  it('replaces existing files only when asked to', async () => {
    server.put('b', 'x', 'new'); server.put('b', 'y', 'old'); server.put('b', 'd/1'); server.put('b', 'e/1')
    for (const feature of [session.features.copy!, session.features.move!]) {
      await expect(feature.run(file('/b/x'), file('/b/y'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(feature.run(folder('/b/d'), folder('/b/e'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(feature.run(folder('/b/d'), folder('/b/d/inside'))).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(feature.run(file('/b/missing'), file('/b/z'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(feature.run(folder('/b/missing'), folder('/b/z'))).rejects.toMatchObject({ code: 'not-found' })
    }
    await session.features.move!.run(file('/b/x'), file('/b/y'), { overwrite: true })
    expect(server.live('b', 'y')!.data.toString()).toBe('new')
  })
  it('moves by copying where renaming is not possible', async () => {
    server.addBucket('c')
    server.moveSupported = false
    server.put('b', 'x', 'x', { ...settings, acl: readers })
    await session.features.move!.run(file('/b/x'), file('/b/y'))
    expect(server.live('b', 'y')).toMatchObject({ meta: settings, acl: readers })
    await session.features.move!.run(file('/b/y'), file('/c/z'))
    expect([...server.buckets.get('b')!.objects.keys()]).toEqual([])
    expect(server.live('c', 'z')).toMatchObject({ meta: settings })
  })
  it('does not delete a file that was replaced while it was moved', async () => {
    server.addBucket('c')
    server.put('b', 'x', 'first')
    server.before = r => { if (r.method === 'DELETE') server.put('b', 'x', 'second'); return undefined }
    await expect(session.features.move!.run(file('/b/x'), file('/c/x'))).rejects.toMatchObject({ code: 'conflict' })
    expect(server.live('b', 'x')!.data.toString()).toBe('second')
  })
  it('handles folders with all their contents', async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `d/${i % 3 ? 'sub/' : ''}${i}`)
    for (const k of [...keys, 'd/', 'd2']) server.put('b', k, k)
    server.pageSize = 7
    expect(await session.features.copy!.run(folder('/b/d'), folder('/b/copy'))).toMatchObject({ type: 'directory', path: '/b/copy' })
    expect(await session.features.move!.run(folder('/b/d'), folder('/b/moved'))).toMatchObject({ type: 'directory', path: '/b/moved' })
    const expected = [...keys, 'd/'].flatMap(k => [k.replace(/^d/, 'copy'), k.replace(/^d/, 'moved')])
    expect([...server.buckets.get('b')!.objects.keys()].sort()).toEqual([...expected, 'd2'].sort())
  })
  it('converts old folder placeholders', async () => {
    server.put('b', 'old', '', { contentType: 'application/x-directory' }); server.put('b', 'old/x')
    await session.features.move!.run(folder('/b/old'), folder('/b/new'))
    expect([...server.buckets.get('b')!.objects.keys()].sort()).toEqual(['new/', 'new/x'])
  })
  it('is not offered for buckets and previous versions', () => {
    const { move, copy } = session.features
    expect(move!.supported(volume('b'), volume('c'))).toBe(false)
    expect(copy!.supported(folder('/b/d'), volume('c'))).toBe(false)
    expect(move!.supported({ ...file('/b/x'), versionId: '1' }, file('/b/y'))).toBe(false)
  })
})

describe('delete', () => {
  it('sends batches of at most 100 and repeats what was throttled', async () => {
    for (let i = 0; i < 230; i++) server.put('b', `f/${i}`)
    let faults = 0
    server.before = r => r.headers.batch && r.path.endsWith('%2F7') && faults++ < 2 ? { status: 429, reason: 'rateLimitExceeded', headers: { 'retry-after': '0' } } : undefined
    const deleted: string[] = []
    await session.features.delete!.run([...Array(230).keys()].map(i => file(`/b/f/${i}`)), { onDeleted: i => deleted.push(i.path) })
    expect(new Set(deleted).size).toBe(230)
    expect(server.requests.length).toBe(4)
    expect(server.buckets.get('b')!.objects.size).toBe(0)
  })
  it('reports the first failure after the others were deleted', async () => {
    server.put('b', 'x'); server.put('b', 'y')
    const deleted: string[] = []
    const run = session.features.delete!.run([file('/b/x'), file('/b/missing'), file('/b/y')], { onDeleted: i => deleted.push(i.path) })
    await expect(run).rejects.toMatchObject({ code: 'not-found', path: '/b/missing' })
    expect(deleted).toEqual(['/b/x', '/b/y'])
    await expect(session.features.delete!.run([file('/b/missing')])).rejects.toMatchObject({ code: 'not-found' })
  })
  it('gets a new token for calls that were rejected inside of a batch', async () => {
    let refreshed = 0
    await reopen({ oauth: { refresh: async () => { refreshed++; return { accessToken: 'test-token' } } } })
    server.put('b', 'x'); server.put('b', 'y')
    server.before = r => r.headers.batch && !refreshed ? { status: 401, reason: 'authError' } : undefined
    await session.features.delete!.run([file('/b/x'), file('/b/y')])
    expect(refreshed).toBe(1)
  })
  it('removes a bucket with its contents', async () => {
    for (const n of ['a', 'd/', 'd/x', 'old']) server.put('b', n, '', n === 'old' ? { contentType: 'application/x-directory' } : {})
    await session.features.delete!.run([volume('b')])
    expect(server.buckets.has('b')).toBe(false)
  })
})

describe('properties', () => {
  it('replaces headers and custom metadata', async () => {
    server.put('b', 'x', 'x', { contentType: 'text/plain', cacheControl: 'no-store', metadata: { keep: '1', drop: '2' } })
    const { metadata } = session.features
    expect(await metadata!.get(file('/b/x'))).toEqual({ 'Cache-Control': 'no-store', 'Content-Type': 'text/plain', keep: '1', drop: '2' })
    await metadata!.set(file('/b/x'), { 'content-type': 'text/html', 'Content-Language': 'en', keep: 'ü', added: '3' })
    expect(await metadata!.get(file('/b/x'))).toEqual({ 'Content-Language': 'en', 'Content-Type': 'text/html', keep: 'ü', added: '3' })
  })
  it('does not overwrite metadata that changed meanwhile', async () => {
    server.put('b', 'x', 'x')
    server.before = r => { if (r.method === 'PATCH') server.live('b', 'x')!.meta.metageneration = '7'; return undefined }
    await expect(session.features.metadata!.set(file('/b/x'), { a: 'b' })).rejects.toMatchObject({ code: 'conflict' })
  })
  it('sets the modification date, also to an earlier one', async () => {
    server.put('b', 'x', 'x', { metadata: { a: 'b' }, storageClass: 'NEARLINE' })
    for (const modified of [Date.UTC(2022, 1, 1), Date.UTC(2010, 5, 6, 7, 8, 9, 123)]) {
      await session.features.timestamps!.set(file('/b/x'), { modified })
      expect((await session.features.stat(file('/b/x'))).attributes.modified).toBe(modified)
    }
    expect(server.live('b', 'x')!.meta).toMatchObject({ metadata: { a: 'b' }, storageClass: 'NEARLINE' })
  })
  it('changes the storage class and keeps everything else', async () => {
    server.put('b', 'x', 'x', { contentType: 'text/plain', metadata: { a: 'b' }, acl: [{ entity: 'allUsers', role: 'READER' }] })
    const { storageClass } = session.features
    await storageClass!.set(file('/b/x'), 'ARCHIVE')
    expect(await storageClass!.get(file('/b/x'))).toBe('ARCHIVE')
    expect(server.live('b', 'x')).toMatchObject({ meta: { contentType: 'text/plain', metadata: { a: 'b' } }, acl: [{ entity: 'allUsers', role: 'READER' }] })
    server.requests.length = 0
    await storageClass!.set(file('/b/x'), 'ARCHIVE')
    expect(server.requests.map(r => r.method)).toEqual(['GET'])
    await storageClass!.set(volume('b'), 'NEARLINE')
    expect(await storageClass!.get(volume('b'))).toBe('NEARLINE')
  })
})

describe('access', () => {
  it('reads and writes access control lists', async () => {
    const { acl } = session.features
    server.put('b', 'x')
    const before = await acl!.get(file('/b/x'))
    expect(before.entries).toContainEqual({ kind: 'owner', identifier: 'user-owner@example.com', displayName: 'owner@example.com', role: 'FULL_CONTROL', editable: false })
    expect(before.entries).toContainEqual({ kind: 'other', identifier: 'project-viewers-867489160491', displayName: 'Project Viewers', role: 'READ' })
    const entries = [
      { kind: 'email', identifier: 'a@example.com', role: 'FULL_CONTROL' }, { kind: 'group', identifier: 'g@googlegroups.com', role: 'READ' }, { kind: 'domain', identifier: 'example.com', role: 'READ' },
      { kind: 'group', identifier: 'allUsers', displayName: 'Everyone', role: 'READ' }, { kind: 'group', identifier: 'allAuthenticatedUsers', displayName: 'Google Account Holders', role: 'READ' },
    ] as const
    await acl!.set(file('/b/x'), { entries: [...entries] })
    expect(server.live('b', 'x')!.acl).toEqual([
      { entity: 'user-a@example.com', role: 'OWNER' }, { entity: 'group-g@googlegroups.com', role: 'READER' }, { entity: 'domain-example.com', role: 'READER' },
      { entity: 'allUsers', role: 'READER' }, { entity: 'allAuthenticatedUsers', role: 'READER' },
    ])
    expect((await acl!.get(file('/b/x'))).entries).toEqual(entries)
    await acl!.set(file('/b/x'), { entries: [], canned: 'public-read' })
    expect(server.live('b', 'x')!.acl).toContainEqual({ entity: 'allUsers', role: 'READER' })
    await acl!.set(volume('b'), { entries: [...entries, { kind: 'email', identifier: 'w@example.com', role: 'WRITE' }] })
    expect((await acl!.get(volume('b'))).entries).toContainEqual({ kind: 'email', identifier: 'w@example.com', role: 'WRITE' })
    await acl!.set(volume('b'), { entries: [], canned: 'authenticated-read' })
    expect(server.buckets.get('b')!.acl).toContainEqual({ entity: 'allAuthenticatedUsers', role: 'READER' })
    expect([acl!.roles(volume('b')), acl!.roles(file('/b/x'))]).toEqual([['READ', 'WRITE', 'FULL_CONTROL'], ['READ', 'FULL_CONTROL']])
  })
  it('uses the policy of buckets without access control lists', async () => {
    const { acl } = session.features
    const bucket = server.addBucket('u', { uniform: true })
    server.put('u', 'x')
    const condition = { title: 'until 2030', expression: 'request.time < timestamp("2030-01-01T00:00:00Z")' }
    bucket.policy.bindings.push({ role: 'roles/storage.objectViewer', members: ['user:temp@example.com'], condition })
    const { entries } = await acl!.get(volume('u'))
    expect(entries).toEqual([
      { kind: 'other', identifier: 'projectEditor:test-project', role: 'roles/storage.legacyBucketOwner' }, { kind: 'other', identifier: 'projectOwner:test-project', role: 'roles/storage.legacyBucketOwner' },
      { kind: 'email', identifier: 'temp@example.com', role: 'roles/storage.objectViewer', editable: false },
    ])
    expect(acl!.roles(volume('u'))).toContain('roles/storage.objectViewer')
    await acl!.set(volume('u'), { entries: [...entries, { kind: 'group', identifier: 'allUsers', role: 'roles/storage.objectViewer' }, { kind: 'email', identifier: 'r@p.iam.gserviceaccount.com', role: 'roles/storage.objectViewer' }] })
    expect(bucket.policy.bindings).toEqual([
      { role: 'roles/storage.objectViewer', members: ['user:temp@example.com'], condition },
      { role: 'roles/storage.legacyBucketOwner', members: ['projectEditor:test-project', 'projectOwner:test-project'] },
      { role: 'roles/storage.objectViewer', members: ['allUsers', 'serviceAccount:r@p.iam.gserviceaccount.com'] },
    ])
    expect((await acl!.get(file('/u/x'))).entries.every(e => e.editable === false)).toBe(true)
    await expect(acl!.set(file('/u/x'), { entries: [], canned: 'public-read' })).rejects.toMatchObject({ code: 'unsupported' })
    for (const rest of [[], entries.filter(e => e.editable === false)]) await expect(acl!.set(volume('u'), { entries: rest })).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(acl!.set(volume('u'), { entries: [{ kind: 'group', identifier: 'allUsers', role: 'READ' }] })).rejects.toMatchObject({ code: 'invalid-argument' })
    // The same without having asked for the permissions of the bucket before.
    await reopen()
    expect((await session.features.acl!.get(file('/u/x'))).entries.length).toBe(5)
    await reopen()
    await expect(session.features.acl!.set(file('/u/x'), { entries: [], canned: 'public-read' })).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('names the project in requests to buckets that charge the caller', async () => {
    server.addBucket('paid', { requesterPays: true }); server.addBucket('paid2', { requesterPays: true })
    for (const b of ['paid', 'paid2']) for (const n of ['1', '2', '3']) server.put(b, n, n)
    await session.features.delete!.run([file('/paid/1'), file('/paid2/1'), file('/paid/2')])
    expect(server.requests.length).toBe(2)
    await session.features.copy!.run(file('/paid/3'), file('/b/3'))
    await session.features.copy!.run(file('/b/3'), file('/paid2/4'))
    expect(names(await listAll(session, volume('paid2'))).sort()).toEqual(['/paid2/2', '/paid2/3', '/paid2/4'])
    // Buckets that do not charge must not cause costs for the project.
    server.requests.length = 0
    await listAll(session, volume('b'))
    expect(server.requests[0]!.query.userProject).toBeUndefined()
    await reopen()
    const upload = await session.features.multipart!.create(file('/paid/parts'), {})
    const part = await session.features.multipart!.uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 3 })
    await session.features.multipart!.complete(upload, [part])
    expect(server.live('paid', 'parts')!.data.toString()).toBe('abc')
  })
  it('explains a missing project for such buckets', async () => {
    server.addBucket('paid', { requesterPays: true })
    await expect(open(server, { credentials: {} }, { defaultPath: '/paid' })).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('no user project') })
  })
})

describe('buckets', () => {
  it('are created with location, class and uniform access', async () => {
    const { mkdir, location } = session.features
    expect(await mkdir!(folder('/new-bucket'), { region: 'EUROPE-WEST6', storageClass: 'NEARLINE' })).toMatchObject({ type: 'volume', path: '/new-bucket', region: 'EUROPE-WEST6' })
    expect(server.buckets.get('new-bucket')!.meta).toMatchObject({ storageClass: 'NEARLINE', iamConfiguration: { uniformBucketLevelAccess: { enabled: true } } })
    expect(await location!.get(volume('new-bucket'))).toBe('EUROPE-WEST6')
    expect(location!.options().length).toBe(52)
    expect(location!.defaultRegion).toBe('US')
    await expect(mkdir!(volume('new-bucket'))).rejects.toMatchObject({ code: 'conflict' })
    await expect(mkdir!(volume('Not Valid'))).rejects.toMatchObject({ code: 'invalid-argument' })
  })
  it('offer the region of the preferences, however it is written', async () => {
    await reopen({ options: { 'googlestorage.location': 'us-central1' } })
    const { options, defaultRegion } = session.features.location!
    expect(options().map(o => o.id)).toContain(defaultRegion)
    expect(defaultRegion).toBe('US-CENTRAL1')
  })
  it('get files with the storage class of the preferences', async () => {
    await reopen({ options: { 'googlestorage.storageclass': 'COLDLINE' } })
    await session.features.write!(file('/b/x'), bufferStream('x'), {})
    await session.features.write!(file('/b/y'), bufferStream('y'), { storageClass: 'NEARLINE' })
    expect([server.live('b', 'x')!.meta.storageClass, server.live('b', 'y')!.meta.storageClass]).toEqual(['COLDLINE', 'NEARLINE'])
  })
  it('do not know the predefined lists that only exist for files', async () => {
    const owners = 'project-owners-867489160491'
    for (const [canned, role] of [['bucket-owner-read', 'READER'], ['bucket-owner-full-control', 'OWNER']] as const) {
      server.buckets.delete('mine')
      await reopen({ options: { 'googlestorage.acl.default': canned } })
      await session.features.mkdir!(volume('mine'))
      expect(server.buckets.get('mine')!.acl.map(a => a.entity)).not.toContain(owners)
      await session.features.write!(file('/mine/x'), bufferStream('x'), {})
      expect(server.live('mine', 'x')!.acl).toContainEqual({ entity: owners, role })
    }
  })
  it('are created with an access control list when the preferences name one', async () => {
    await reopen({ options: { 'googlestorage.acl.default': 'public-read', 'googlestorage.location': 'EU' } })
    await session.features.mkdir!(volume('fine'))
    const { meta, acl } = server.buckets.get('fine')!
    expect(meta).toMatchObject({ location: 'EU', iamConfiguration: { uniformBucketLevelAccess: { enabled: false } } })
    expect(acl).toContainEqual({ entity: 'allUsers', role: 'READER' })
    await session.features.write!(file('/fine/x'), bufferStream('x'), {})
    expect(server.live('fine', 'x')!.acl).toContainEqual({ entity: 'allUsers', role: 'READER' })
  })
  it('have lifecycle rules, and keep those that cannot be shown', async () => {
    const other = { action: { type: 'Delete' }, condition: { numNewerVersions: 3, isLive: false } }
    const bucket = server.addBucket('l', { meta: { lifecycle: { rule: [other] } } })
    const { lifecycle } = session.features
    expect(await lifecycle!.get(volume('l'))).toEqual({})
    await lifecycle!.set(volume('l'), { transitionDays: 30, transitionClass: 'COLDLINE', expirationDays: 365 })
    expect(await lifecycle!.get(volume('l'))).toEqual({ transitionDays: 30, transitionClass: 'COLDLINE', expirationDays: 365 })
    expect(bucket.meta.lifecycle.rule[0]).toEqual(other)
    await lifecycle!.set(volume('l'), {})
    expect(bucket.meta.lifecycle.rule).toEqual([other])
    await lifecycle!.set(volume('b'), { expirationDays: 1 })
    await lifecycle!.set(volume('b'), {})
    expect(server.buckets.get('b')!.meta.lifecycle).toBeUndefined()
  })
  it('write access logs', async () => {
    server.addBucket('logs', { uniform: true })
    const { logging } = session.features
    expect(await logging!.get(volume('b'))).toEqual({ enabled: false })
    expect(await logging!.targets!(volume('b'))).toEqual(['b', 'logs'])
    for (let i = 0; i < 2; i++) await logging!.set(volume('b'), { enabled: true, target: 'logs', prefix: 'b-' })
    expect(await logging!.get(volume('b'))).toEqual({ enabled: true, target: 'logs', prefix: 'b-' })
    expect(server.buckets.get('logs')!.policy.bindings.slice(1)).toEqual([{ role: 'roles/storage.objectCreator', members: ['group:cloud-storage-analytics@google.com'] }])
    server.denied.add('buckets.getIamPolicy')
    await logging!.set(volume('b'), { enabled: true, target: 'logs' })
    await logging!.set(volume('b'), { enabled: false })
    expect(await logging!.get(volume('b'))).toEqual({ enabled: false })
  })
  it('are configured as website', async () => {
    server.addBucket('www.example.com')
    const { cdn } = session.features
    expect(cdn!.methods(volume('b'))).toEqual(['website'])
    expect(await cdn!.read(volume('www.example.com'), 'website')).toMatchObject({ enabled: false, url: 'http://www.example.com/' })
    const enabled = { method: 'website' as const, enabled: true, status: '', cnames: [] }
    expect(await cdn!.write(volume('www.example.com'), { ...enabled, indexDocument: 'main.html', errorDocument: '404.html' })).toMatchObject({ enabled: true, indexDocument: 'main.html', errorDocument: '404.html' })
    expect(await cdn!.write(volume('www.example.com'), { ...enabled, indexDocument: 'main.html' })).not.toHaveProperty('errorDocument')
    expect(server.buckets.get('www.example.com')!.meta.website).toEqual({ mainPageSuffix: 'main.html' })
    expect(await cdn!.write(volume('www.example.com'), { ...enabled, enabled: false })).toMatchObject({ enabled: false })
    expect(await cdn!.read(volume('b'), 'website')).toMatchObject({ url: `${server.origin}/b/` })
  })
})

describe('links', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const email = 'robot@test-project.iam.gserviceaccount.com'
  const useServiceAccount = async () => {
    server.account = { email, key: privateKey }
    const key = { type: 'service_account', project_id: 'test-project', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), client_email: email, token_uri: `${server.origin}/token` }
    await reopen({ credentials: { password: JSON.stringify(key) } })
  }
  it('are known without a request', async () => {
    server.put('b', 'a b/ü.txt')
    const item = await session.features.stat(file('/b/a b/ü.txt'))
    server.requests.length = 0
    expect((await session.features.urls!(item)).map(u => [u.kind, u.url])).toEqual([
      ['web', `${server.origin}/b/a%20b/%C3%BC.txt`], ['provider', 'gs://b/a b/ü.txt'], ['authenticated', 'https://storage.cloud.google.com/b/a%20b/%C3%BC.txt'],
    ])
    expect(server.requests).toEqual([])
  })
  it('are signed by a service account', async () => {
    await useServiceAccount()
    server.addBucket('paid', { requesterPays: true, versioning: true })
    server.put('paid', 'a (1)+ü.txt', 'old'); server.put('paid', 'a (1)+ü.txt', 'signed')
    const [previous, item] = await collect(session.features.list(volume('paid'), { versions: true }))
    const signed = (await session.features.urls!(item!)).filter(u => u.kind === 'signed')
    expect(signed.map(u => u.label)).toEqual(['Pre-Signed URL (expires in 1 hour)', 'Pre-Signed URL (expires in 24 hours)', 'Pre-Signed URL (expires in 7 days)'])
    for (const u of signed) expect(await (await fetch(u.url)).text()).toBe('signed')
    const old = (await session.features.urls!(previous!)).find(u => u.kind === 'signed')!
    expect(await (await fetch(old.url)).text()).toBe('old')
    expect((await fetch(signed[0]!.url.replace('Expires=3600', 'Expires=9999'))).status).toBe(403)
  })
  it('never lead to another file', async () => {
    await useServiceAccount()
    server.put('b', 'public/../secret', 'harmless'); server.put('b', 'secret', 'secret')
    const item = await session.features.stat(file('/b/public/../secret'))
    expect(item.attributes.size).toBe(8)
    for (const { kind, url } of await session.features.urls!(item)) if (kind !== 'provider') expect(new URL(url).pathname).not.toMatch(/^\/b\/secret$/)
    await expect(session.features.share!.download!.create(item, { expires: Date.now() + 60_000 })).rejects.toMatchObject({ code: 'invalid-filename' })
  })
  it('are shared by allowing everybody to read the file', async () => {
    server.put('b', 'x'); server.addBucket('u', { uniform: true }); server.put('u', 'x')
    const { share } = session.features
    expect(await share!.download!.create(file('/b/x'))).toMatchObject({ kind: 'share', url: `${server.origin}/b/x` })
    expect(server.live('b', 'x')!.acl).toContainEqual({ entity: 'allUsers', role: 'READER' })
    const [, authenticated] = await share!.recipients!(file('/b/x'))
    expect(await share!.download!.create(file('/b/x'), { recipient: authenticated!.id })).toMatchObject({ kind: 'authenticated', url: 'https://storage.cloud.google.com/b/x' })
    await expect(share!.download!.create(file('/u/x'))).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('uniform bucket-level access') })
    await expect(share!.download!.create(file('/b/x'), { expires: Date.now() + 1000 })).rejects.toMatchObject({ code: 'unsupported' })
    server.addBucket('p', { meta: { iamConfiguration: { uniformBucketLevelAccess: { enabled: false }, publicAccessPrevention: 'enforced' } } })
    server.put('p', 'x')
    await expect(share!.download!.create(file('/p/x'))).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('public access prevention') })
    await useServiceAccount()
    const link = await session.features.share!.download!.create(file('/u/x'), { expires: Date.now() + 90_500 })
    expect(link).toMatchObject({ kind: 'signed', label: 'Pre-Signed URL (expires in 2 minutes)' })
    expect((await fetch(link.url)).status).toBe(200)
  })
})

it('ends a listing in which the server repeats itself', async () => {
  server.put('b', 'x'); server.put('b', 'y')
  server.sameToken = true; server.pageSize = 1
  await expect(listAll(session, volume('b'))).rejects.toMatchObject({ code: 'interoperability' })
  server.sameToken = false
})
it('waits as long as the server asks for when it is throttled', async () => {
  server.put('b', 'x')
  let faults = 0
  server.before = () => faults++ < 3 ? { status: 429, reason: 'rateLimitExceeded', headers: { 'retry-after': '0' } } : undefined
  expect(names(await listAll(session, volume('b')))).toEqual(['/b/x'])
  expect(server.requests.length).toBe(4)
})
it('maps errors to what the user can do about them', async () => {
  server.put('b', 'x')
  for (const [status, reason, code] of [
    [403, 'objectUnderActiveHold', 'locked'], [403, 'retentionPolicyNotMet', 'locked'], [403, 'forbidden', 'access-denied'], [503, 'backendError', 'retriable'], [412, 'orgPolicyConstraintFailed', 'access-denied'],
  ] as const) {
    server.before = () => ({ status, reason })
    await expect(session.features.delete!.run([file('/b/x')])).rejects.toMatchObject({ code, status })
  }
})
