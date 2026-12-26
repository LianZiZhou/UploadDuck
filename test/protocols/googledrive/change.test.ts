import { describe, expect, it } from 'vitest'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { ApiError } from './schema.ts'
import { find, fixture, list, names, text } from './support.ts'

const f = fixture()
const dir = (path: string) => ({ path, type: 'directory' as const })
const file = (path: string) => ({ path, type: 'file' as const })
const throttled = () => new ApiError(403, 'userRateLimitExceeded', 'User Rate Limit Exceeded', { 'retry-after': '0' })

describe('move', () => {
  it('changes parent and name together and keeps the modification date', async () => {
    const { server, s } = f
    const a = server.file('a.txt', 'x'), modified = a.modifiedTime
    const target = server.folder('target')
    f.since()
    const moved = await s.features.move!.run(file('/My Drive/a.txt'), file('/My Drive/target/b.txt'))
    expect(moved).toMatchObject({ path: '/My Drive/target/b.txt', fileId: a.id })
    expect(a).toMatchObject({ parent: target.id, name: 'b.txt', modifiedTime: modified })
    expect(f.since().filter(r => r.method === 'PATCH')).toHaveLength(1)
  })
  it('refuses to replace a file unless asked to, and trashes what it replaces', async () => {
    const { server, s } = f
    server.file('a.txt', 'new')
    const old = server.file('b.txt', 'old')
    await expect(s.features.move!.run(file('/My Drive/a.txt'), file('/My Drive/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
    await s.features.move!.run(file('/My Drive/a.txt'), file('/My Drive/b.txt'), { overwrite: true })
    expect(await text(s, file('/My Drive/b.txt'))).toBe('new')
    expect(await find(s, '/My Drive/b.txt')).toHaveLength(1)
    expect(old.trashed).toBe(true)
    const strict = await f.open({ options: { 'browser.delete.trash': 'false' } })
    const c = server.file('c.txt', 'c'), gone = server.child('b.txt')!
    await strict.features.move!.run(file('/My Drive/c.txt'), file('/My Drive/b.txt'), { overwrite: true })
    expect(server.files.has(gone.id)).toBe(false)
    expect(c.name).toBe('b.txt')
  })
  it('keeps the existing file when the move fails', async () => {
    const { server, s } = f
    server.file('a.txt', 'new')
    const old = server.file('b.txt', 'old')
    server.intercept = r => r.method === 'PATCH' ? new ApiError(403, 'insufficientFilePermissions', 'No') : undefined
    await expect(s.features.move!.run(file('/My Drive/a.txt'), file('/My Drive/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
    expect(old.trashed).toBe(false)
  })
  it('moves files between drives but no folders into shared drives', async () => {
    const { server, s } = f
    const drive = server.drive('Team'), other = server.drive('Other')
    const a = server.file('a.txt', 'x')
    server.folder('dir', drive)
    const { move } = s.features
    const folder = dir('/My Drive/dir')
    expect(move!.supported(folder, dir('/Shared Drives/Team/dir'))).toBe(false)
    expect(move!.supported(dir('/Shared Drives/Team/dir'), dir('/Shared Drives/Other/dir'))).toBe(false)
    expect(move!.supported(dir('/Shared Drives/Team/dir'), dir('/Shared Drives/Team/dir2'))).toBe(true)
    expect(move!.supported(file('/My Drive/a.txt'), file('/Trash/a.txt'))).toBe(false)
    await move!.run(file('/My Drive/a.txt'), file('/Shared Drives/Team/a.txt'))
    expect(a).toMatchObject({ driveId: drive, parent: drive })
    await move!.run(file('/Shared Drives/Team/a.txt'), file('/Shared Drives/Other/a.txt'))
    expect(a.driveId).toBe(other)
    await move!.run(file('/Shared Drives/Other/a.txt'), file('/My Drive/a.txt'))
    expect(a.driveId).toBeUndefined()
  })
  it('forgets the old path in all sessions', async () => {
    const { server, s } = f
    const folder = server.folder('old')
    const other = await f.open()
    await list(other, '/My Drive/old')
    await s.features.move!.run(dir('/My Drive/old'), dir('/My Drive/new'))
    await expect(other.features.write!(file('/My Drive/old/a.txt'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'not-found' })
    await other.features.write!(file('/My Drive/new/a.txt'), bufferStream('x'), { size: 1 })
    expect(server.child('a.txt', folder.id)).toBeDefined()
  })
  it('rejects a move into itself', async () => {
    f.server.folder('in', f.server.folder('dir').id)
    await expect(f.s.features.move!.run(dir('/My Drive/dir'), dir('/My Drive/dir/in/dir'))).rejects.toMatchObject({ code: 'invalid-argument' })
  })
})

describe('copy', () => {
  it('copies folders with everything in them', async () => {
    const { server, s } = f
    server.maxPage = 2
    const drive = server.drive('Team')
    const a = server.folder('a'), b = server.folder('b', a.id)
    for (let i = 0; i < 5; i++) server.file(`${i}.txt`, String(i), a.id)
    server.file('deep.txt', 'deep', b.id, { modifiedTime: '2020-01-01T00:00:00.000Z', properties: { k: 'v' } })
    server.document('Doc', 'document', 'text', a.id)
    server.shortcut('link', b.id, a.id)
    server.file('trashed.txt', '', a.id, { trashed: true })
    const copy = await s.features.copy!.run(dir('/My Drive/a'), dir('/Shared Drives/Team/copy'))
    expect(copy).toMatchObject({ path: '/Shared Drives/Team/copy', type: 'directory' })
    expect(copy.fileId).not.toBe(a.id)
    expect(names(await list(s, copy)).map(n => n.replace(/^Doc\..*/, 'Doc'))).toEqual(['0.txt', '1.txt', '2.txt', '3.txt', '4.txt', 'Doc', 'b', 'link'])
    const deep = await s.features.stat(file('/Shared Drives/Team/copy/b/deep.txt'))
    expect(deep.attributes.modified).toBe(Date.UTC(2020, 0, 1))
    expect(server.files.get(deep.fileId!)).toMatchObject({ driveId: drive, properties: { k: 'v' } })
    expect(names(await list(s, '/My Drive/a'))).toHaveLength(8)
  })
  it('copies a folder into itself without end', async () => {
    const { server, s } = f
    const a = server.folder('a')
    server.file('x.txt', 'x', a.id)
    await s.features.copy!.run(dir('/My Drive/a'), dir('/My Drive/a/copy'))
    expect(names(await list(s, '/My Drive/a/copy'))).toEqual(['x.txt'])
  })
  it('replaces only when asked to and leaves no incomplete copy', async () => {
    const { server, s } = f
    const a = server.folder('a')
    server.file('x.txt', 'x', a.id); server.file('b.txt', 'old')
    server.file('c.txt', 'c')
    const { copy } = s.features
    await expect(copy!.run(file('/My Drive/c.txt'), file('/My Drive/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
    await copy!.run(file('/My Drive/c.txt'), file('/My Drive/b.txt'), { overwrite: true })
    expect(await text(s, file('/My Drive/b.txt'))).toBe('c')
    expect(await find(s, '/My Drive/b.txt')).toHaveLength(1)
    server.intercept = r => r.name === undefined && r.path.endsWith('/copy') ? new ApiError(403, 'cannotCopyFile', 'No') : undefined
    await expect(copy!.run(dir('/My Drive/a'), dir('/My Drive/z'))).rejects.toMatchObject({ code: 'access-denied', path: '/My Drive/a' })
    expect(server.child('z')).toBeUndefined()
  })
  it('waits when throttled without creating duplicates', async () => {
    const { server, s } = f
    server.file('a.txt', 'a')
    let count = 0
    server.intercept = r => r.path.endsWith('/copy') && count++ < 3 ? throttled() : undefined
    await s.features.copy!.run(file('/My Drive/a.txt'), file('/My Drive/b.txt'))
    expect(count).toBe(4)
    // The reply got lost after the file had been created: repeating would create another one.
    server.intercept = r => r.path.endsWith('/copy') ? { after: 'reset' } : undefined
    const eager = await f.open({ options: { 'connection.retry': '3' } })
    await expect(eager.features.copy!.run(file('/My Drive/a.txt'), file('/My Drive/c.txt'))).rejects.toMatchObject({ code: 'connection-lost' })
    expect(await find(s, '/My Drive/c.txt')).toHaveLength(1)
  })
})

describe('delete', () => {
  it('sends batches of at most 100 calls and repeats those that were throttled', async () => {
    const { server, s } = f
    for (let i = 0; i < 230; i++) server.file(`${i}.txt`, '')
    const items = await list(s, '/My Drive')
    const rejected = new Set<string>()
    server.intercept = r => { if (!r.batched || r.method !== 'DELETE' || rejected.size >= 30 || rejected.has(r.path)) return undefined; rejected.add(r.path); return throttled() }
    f.since()
    const deleted = new Set<string>()
    await s.features.delete!.run(items, { onDeleted: i => deleted.add(i.path) })
    expect(f.since().filter(r => r.path === '/batch/drive/v3')).toHaveLength(4)
    expect(deleted.size).toBe(230)
    expect(await list(s, '/My Drive')).toEqual([])
  })
  it('accepts folders together with their contents', async () => {
    const { server, s } = f
    const a = server.folder('a')
    const x = server.file('x.txt', '', a.id)
    const deleted: string[] = []
    await s.features.delete!.run([{ ...file('/My Drive/a/x.txt'), fileId: x.id }, file('/My Drive/a/x.txt'), dir('/My Drive/a')], { onDeleted: i => deleted.push(i.path) })
    expect(deleted).toHaveLength(3)
    expect(server.files.size).toBe(1)
  })
  it('does not list the contents of trashed folders separately in the trash', async () => {
    const { server, s } = f
    const x = server.file('x.txt', '', server.folder('a').id)
    await s.features.delete!.trash!([dir('/My Drive/a'), { ...file('/My Drive/a/x.txt'), fileId: x.id }])
    expect(names(await list(s, '/Trash'))).toEqual(['a'])
  })
  it('copes with lost replies', async () => {
    const { server } = f
    const s = await f.open({ options: { 'connection.retry': '1' } })
    const target = server.folder('target')
    const refs = ['a.txt', 'b.txt', 'c.txt'].map(name => ({ ...file(`/My Drive/${name}`), fileId: server.file(name, '').id }))
    let lost = 0
    server.intercept = r => (r.path === '/batch/drive/v3' || r.query.addParents) && lost++ === 0 ? { after: 'reset' } : undefined
    const move = () => s.features.move!.run(refs[2]!, file('/My Drive/target/c.txt'))
    await expect(move()).rejects.toMatchObject({ code: 'connection-lost', retriable: true })
    expect((await move()).path).toBe('/My Drive/target/c.txt')
    lost = 0
    await s.features.delete!.run(refs.slice(0, 2))
    expect(lost).toBe(2)
    expect([...server.files.values()].filter(x => x.mimeType === 'text/plain').map(x => x.parent)).toEqual([target.id])
  })
  it('reports what failed after deleting the others', async () => {
    const { server, s } = f
    const a = server.file('a.txt', ''), b = server.foreign(server.file('b.txt', '')), c = server.file('c.txt', '')
    const deleted: string[] = []
    const refs = [{ ...file('/My Drive/a.txt'), fileId: a.id }, { ...file('/Shared with me/b.txt'), fileId: b.id }, { ...file('/My Drive/c.txt'), fileId: c.id }]
    await expect(s.features.delete!.run(refs, { onDeleted: i => deleted.push(i.path) })).rejects.toMatchObject({ code: 'access-denied', path: '/Shared with me/b.txt' })
    expect(deleted).toEqual(['/My Drive/a.txt', '/My Drive/c.txt'])
    await expect(s.features.delete!.run([file('/My Drive/a.txt')])).rejects.toMatchObject({ code: 'not-found', path: '/My Drive/a.txt' })
  })
  it('renews the token when it expires during a batch', async () => {
    const { server } = f
    const items = [server.file('a.txt', ''), server.file('b.txt', '')].map(x => ({ ...file('/My Drive/' + x.name), fileId: x.id }))
    server.tokens.add('second')
    const s = await f.open({ oauth: { refresh: async () => ({ accessToken: 'second' }) } })
    server.intercept = r => { if (r.batched) server.tokens.delete('test-token'); return undefined }
    await s.features.delete!.run(items)
    expect(server.files.size).toBe(1)
  })
})

it('sets dates and custom properties', async () => {
  const { server, s } = f
  const node = server.file('a.txt', '', undefined, { properties: { a: '1', b: '2' }, appProperties: { own: 'x', old: 'y' } })
  const { metadata, timestamps } = s.features
  const item = file('/My Drive/a.txt')
  expect(await metadata!.get(item)).toEqual({ a: '1', b: '2', own: 'x', old: 'y' })
  await metadata!.set(item, { a: '1', c: '3', own: 'z' })
  expect(node).toMatchObject({ properties: { a: '1', c: '3' }, appProperties: { own: 'z' } })
  expect(await metadata!.get(item)).toEqual({ a: '1', c: '3', own: 'z' })
  await expect(metadata!.set(item, { long: 'x'.repeat(200) })).rejects.toMatchObject({ code: 'invalid-argument' })
  await timestamps!.set(item, { modified: 86_400_000, created: 0 })
  expect(node.modifiedTime).toBe('1970-01-02T00:00:00.000Z')
  await expect(timestamps!.set(item, { created: 0 })).rejects.toMatchObject({ code: 'unsupported' })
  await expect(timestamps!.set(dir('/My Drive'), { modified: 0 })).rejects.toMatchObject({ code: 'unsupported' })
})
