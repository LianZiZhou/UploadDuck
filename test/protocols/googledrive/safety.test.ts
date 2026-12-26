import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { RemoteItem } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/googledrive/descriptor.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { ApiError } from './schema.ts'
import type { LoggedRequest } from './server.ts'
import { find, fixture, list, names, text } from './support.ts'

const f = fixture()
const dir = (path: string) => ({ path, type: 'directory' as const })
const file = (path: string) => ({ path, type: 'file' as const })
const put = (path: string, data: string | Buffer, options = {}) => f.s.features.write!(file(path), bufferStream(data), { size: data.length, ...options })
const forbidden = () => new ApiError(403, 'insufficientFilePermissions', 'The user does not have sufficient permissions for this file.')
/** The first request that matches is executed, but its answer gets lost. */
function loseAnswer(match: (r: LoggedRequest) => boolean): void {
  let lost = false
  f.server.intercept = r => { if (lost || !match(r)) return undefined; lost = true; return { after: 'reset' } }
}
const called = (name: string) => [...f.server.files.values()].filter(x => x.name === name)

describe('lost answers', () => {
  it('does not store a file twice', async () => {
    loseAnswer(r => r.method === 'POST' && r.path.startsWith('/upload'))
    const { ref } = await put('/My Drive/a.txt', 'one')
    expect(called('a.txt').map(x => x.id)).toEqual([ref.fileId])
  })
  it('finds the file later, even when lists do not contain it yet', async () => {
    let down = false
    f.server.intercept = r => { if (down) return 'reset'; if (r.method !== 'POST' || !r.path.startsWith('/upload')) return undefined; down = true; return { after: 'reset' } }
    await expect(put('/My Drive/a.txt', 'one')).rejects.toMatchObject({ code: 'connection-lost' })
    f.server.intercept = undefined
    f.server.unlisted.add(called('a.txt')[0]!.id)
    await put('/My Drive/a.txt', 'two')
    expect(called('a.txt').map(x => f.server.text(x))).toEqual(['two'])
  })
  it('does not create folders or shared drives twice', async () => {
    loseAnswer(r => r.method === 'POST' && r.path === '/drive/v3/files')
    const folder = await f.s.features.mkdir!(dir('/My Drive/d'))
    expect(called('d').map(x => x.id)).toEqual([folder.fileId])
    const s = await f.open({ options: { 'connection.retry': '1' } })
    loseAnswer(r => r.method === 'POST' && r.path === '/drive/v3/drives')
    expect(await s.features.mkdir!({ path: '/Shared Drives/New', type: 'volume' })).toMatchObject({ path: '/Shared Drives/New' })
    expect([...f.server.drives.values()].map(d => d.name)).toEqual(['New'])
  })
  it('does not copy twice and notices that a move is done', async () => {
    f.server.file('a.txt', 'a'); f.server.folder('target')
    loseAnswer(r => r.path.endsWith('/copy'))
    await f.s.features.copy!.run(file('/My Drive/a.txt'), file('/My Drive/b.txt'))
    expect(called('b.txt')).toHaveLength(1)
    loseAnswer(r => r.method === 'PATCH')
    expect((await f.s.features.move!.run(file('/My Drive/a.txt'), file('/My Drive/target/c.txt'))).path).toBe('/My Drive/target/c.txt')
    expect(called('c.txt')).toHaveLength(1)
  })
  it('does not mistake a failed move for a finished one', async () => {
    f.server.file('a.txt', 'a'); f.server.folder('target')
    f.server.intercept = r => r.method === 'PATCH' ? 'reset' : undefined
    await expect(f.s.features.move!.run(file('/My Drive/a.txt'), file('/My Drive/target/a.txt'))).rejects.toMatchObject({ code: 'connection-lost' })
  })
  it('copies Google documents, which cannot have a reserved id', async () => {
    f.server.document('Doc', 'document', 'text')
    const [doc] = await list(f.s, '/My Drive')
    await f.s.features.copy!.run(doc!, file('/My Drive/Copy'))
    expect(called('Copy')).toHaveLength(1)
  })
})

describe('replaced files', () => {
  it('leaves a file alone that is copied onto itself', async () => {
    const node = f.server.file('a.txt', 'a')
    const [item] = await find(f.s, '/My Drive/a.txt')
    expect((await f.s.features.copy!.run(item!, file('/My Drive/a.txt'), { overwrite: true })).fileId).toBe(node.id)
    expect(called('a.txt')).toEqual([expect.objectContaining({ id: node.id, trashed: false })])
  })
  it('goes to the trash when the user may not delete for good', async () => {
    const s = await f.open({ options: { 'browser.delete.trash': 'false' } })
    const drive = f.server.drive('Team')
    const old = f.server.file('b.txt', 'old', drive)
    f.server.file('a.txt', 'new', drive)
    const folder = f.server.folder('dir', drive)
    f.server.file('x.txt', 'x', folder.id)
    f.server.intercept = r => r.method === 'DELETE' || (r.path.endsWith('/copy')) ? forbidden() : undefined
    await s.features.move!.run(file('/Shared Drives/Team/a.txt'), file('/Shared Drives/Team/b.txt'), { overwrite: true })
    expect(old.trashed).toBe(true)
    // An incomplete copy must not stay either.
    await expect(s.features.copy!.run(dir('/Shared Drives/Team/dir'), dir('/Shared Drives/Team/copy'))).rejects.toMatchObject({ code: 'access-denied' })
    expect(names(await list(s, '/Shared Drives/Team'))).toEqual(['b.txt', 'dir'])
  })
})

describe('equal names', () => {
  it('are looked for in the folder that holds the file', async () => {
    const [first, second] = [f.server.folder('dup'), f.server.folder('dup')]
    const other = f.server.file('y.txt', 'other', first.id), source = f.server.file('x.txt', 'x', second.id)
    const twins = await find(f.s, '/My Drive/dup')
    // The folder opened last is the other one.
    await list(f.s, twins.find(i => i.fileId === first.id)!)
    const item = { ...file('/My Drive/dup/x.txt'), fileId: source.id }
    await f.s.features.move!.run(item, file('/My Drive/dup/y.txt'), { overwrite: true })
    expect([other.trashed, source.parent, source.name]).toEqual([false, second.id, 'y.txt'])
    const third = f.server.file('z.txt', 'z', second.id)
    await expect(f.s.features.move!.run({ ...file('/My Drive/dup/z.txt'), fileId: third.id }, file('/My Drive/dup/y.txt'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('are not deleted, moved or published by a path that fits several files', async () => {
    const nodes = [f.server.file('a.txt', '1'), f.server.file('a.txt', '2')]
    const { delete: remove, move, share } = f.s.features
    for (const attempt of [() => remove!.run([file('/My Drive/a.txt')]), () => remove!.trash!([file('/My Drive/a.txt')]), () => move!.run(file('/My Drive/a.txt'), file('/My Drive/b.txt')), () => share!.download!.create(file('/My Drive/a.txt'))]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'conflict', path: '/My Drive/a.txt' })
    }
    expect(nodes.map(n => [n.name, n.trashed, n.permissions.length])).toEqual([['a.txt', false, 1], ['a.txt', false, 1]])
    await remove!.run([{ ...file('/My Drive/a.txt'), fileId: nodes[0]!.id }])
    expect(called('a.txt')).toEqual([nodes[1]])
    // The type tells a file from a folder.
    f.server.folder('a.txt')
    await remove!.run([file('/My Drive/a.txt')])
    expect(called('a.txt').map(x => x.revisions.length)).toEqual([0])
  })
  it('apply to shared drives, too', async () => {
    const [first, second] = [f.server.drive('Team'), f.server.drive('Team')]
    await list(f.s, { path: '/Shared Drives/Team', type: 'volume', fileId: first })
    await expect(f.s.features.delete!.run([{ path: '/Shared Drives/Team', type: 'volume' }])).rejects.toMatchObject({ code: 'conflict' })
    await f.s.features.delete!.run([{ path: '/Shared Drives/Team', type: 'volume', fileId: second }])
    expect([...f.server.drives.keys()]).toEqual([first])
  })
  it('do not arise when two transfers create the same folder', async () => {
    const other = await f.open()
    const results = await Promise.allSettled([f.s, other, f.s].map(s => s.features.mkdir!(dir('/My Drive/new'))))
    expect(called('new')).toHaveLength(1)
    expect(results.map(r => r.status === 'fulfilled' ? 'made' : r.reason.code).sort()).toEqual(['conflict', 'conflict', 'made'])
    await Promise.all([put('/My Drive/a.txt', 'one'), put('/My Drive/a.txt', 'two')])
    expect(called('a.txt').map(x => x.revisions.length)).toEqual([2])
    const signal = AbortSignal.abort()
    await expect(put('/My Drive/a.txt', 'three', { signal })).rejects.toMatchObject({ code: 'canceled' })
  })
})

it('does not report an upload as stored that went to the trash with its folder', async () => {
  const folder = f.server.folder('d')
  await list(f.s, '/My Drive/d')
  folder.trashed = true
  await expect(put('/My Drive/d/a.txt', 'x')).rejects.toMatchObject({ code: 'not-found', path: '/My Drive/d/a.txt' })
  await expect(put('/My Drive/d/b.bin', randomBytes(6_000_000))).rejects.toMatchObject({ code: 'not-found' })
})

it('sends the token to the servers of the API only', async () => {
  const { DriveApi } = await import('../../../src/protocols/googledrive/api.ts')
  const hosts: [string, string | undefined][] = []
  const context = createTestContext({ options: { 'connection.retry': '0' }, connector: { connect: async o => { throw new BackendError('connection-refused', o.host) }, upgrade: async () => { throw new Error('unused') } } })
  const api = new DriveApi(testHost(descriptors[0]!, { hostname: 'www.googleapis.com' }), descriptors[0]!, { ...context, transcript: (_kind, line) => { const [, name, value] = /^(host|authorization): (.*)$/.exec(line) ?? []; if (name === 'host') hosts.push([value!, undefined]); else if (name) hosts.at(-1)![1] = value } })
  await api.login()
  for (const host of ['www.googleapis.com', 'docs.google.com', '1.2.3.4.bc.googleusercontent.com', 'sites.google.com', 'example.com']) await api.request({ url: `https://${host}/x` }).catch(() => {})
  api.close()
  expect(hosts.map(([host, token]) => [host, token !== undefined])).toEqual([['www.googleapis.com', true], ['docs.google.com', true], ['1.2.3.4.bc.googleusercontent.com', false], ['sites.google.com', false], ['example.com', false]])
})

describe('shortcuts', () => {
  it('are deleted instead of their targets after an upload through them', async () => {
    const target = f.server.file('target.txt', 'old')
    const link = f.server.shortcut('link.txt', target.id)
    const { ref } = await put('/My Drive/link.txt', 'new')
    expect(f.server.text(target)).toBe('new')
    await f.s.features.delete!.run([ref])
    expect([f.server.files.has(link.id), f.server.files.has(target.id)]).toEqual([false, true])
  })
  it('are not confused with a folder of the same name', async () => {
    const folder = f.server.folder('work'), link = f.server.shortcut('work', f.server.folder('target').id)
    await f.s.features.delete!.run([{ path: '/My Drive/work', type: 'symlink' }])
    expect([f.server.files.has(folder.id), f.server.files.has(link.id)]).toEqual([true, false])
  })
  it('do not hide an upload in the trash', async () => {
    const target = f.server.file('target.txt', 'old')
    f.server.shortcut('link.txt', target.id)
    await list(f.s, '/My Drive')
    target.trashed = true
    await expect(put('/My Drive/link.txt', 'new')).rejects.toMatchObject({ code: 'not-found', path: '/My Drive/link.txt' })
    expect(f.server.text(target)).toBe('old')
  })
})

it('works in a folder shared from a drive of others', async () => {
  const folder = f.server.guest('Theirs')
  f.server.file('a.txt', 'shared', folder.id)
  expect(names(await list(f.s, '/Shared with me/Theirs'))).toEqual(['a.txt'])
  expect(await text(f.s, file('/Shared with me/Theirs/a.txt'))).toBe('shared')
  await put('/Shared with me/Theirs/b.txt', 'x')
  expect(f.server.child('b.txt', folder.id)).toBeDefined()
})

it('keeps naming a shared drive after an empty answer without it', async () => {
  const drive = f.server.drive('Team'), folder = f.server.folder('d', drive)
  f.server.file('a.txt', '', folder.id)
  const [item] = await find(f.s, '/Shared Drives/Team/d')
  let refused = false
  f.server.intercept = r => { if (refused || r.query.corpora !== 'drive') return undefined; refused = true; return new ApiError(404, 'notFound', 'File not found: .') }
  expect(await list(f.s, item!)).toEqual([])
  expect(names(await list(f.s, item!))).toEqual(['a.txt'])
})

it('renews the token when only the calls inside a batch are refused', async () => {
  f.server.tokens.add('second')
  const s = await f.open({ oauth: { refresh: async () => ({ accessToken: 'second' }) } })
  const items = [f.server.file('a.txt', ''), f.server.file('b.txt', '')].map(x => ({ ...file('/My Drive/' + x.name), fileId: x.id }))
  f.server.intercept = r => r.batched && r.headers.authorization === 'Bearer test-token' ? new ApiError(401, 'authError', 'Invalid Credentials') : undefined
  await s.features.delete!.run(items)
  expect(f.server.files.size).toBe(1)
})

it('stops waiting for a login in the browser when it is canceled', async () => {
  let waiting = false
  const s = await f.open({ oauth: { authorize: async () => waiting ? new Promise<never>(() => {}) : { accessToken: 'test-token', expiresAt: Date.now() + 1000 } } })
  waiting = true
  await expect(s.features.stat(file('/My Drive/a.txt'), { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: 'canceled' })
}, 3000)

it('sends more than 5 MB with an upload session', async () => {
  const data = randomBytes(5_000_001)
  f.since()
  await put('/My Drive/a.bin', data.subarray(1))
  expect(f.since().filter(r => r.method === 'PUT')).toHaveLength(0)
  await put('/My Drive/b.bin', data)
  expect(f.since().filter(r => r.method === 'PUT').map(r => r.headers['content-range'])).toEqual(['bytes 0-5000000/5000001'])
})

it('ignores a content type that is not valid', async () => {
  await put('/My Drive/a.txt', 'x', { contentType: 'text/html\r\nX-Injected: 1' })
  expect(f.server.child('a.txt')!.mimeType).toBe('text/plain')
})

it('finds names in which an underscore precedes the pattern', async () => {
  f.server.file('report_final.txt', '')
  const found: RemoteItem[] = []
  for await (const page of f.s.features.search!(dir('/My Drive'), '*_final.txt')) found.push(...page)
  expect(names(found)).toEqual(['report_final.txt'])
})

it('lists previous versions together with hidden files', async () => {
  for (const content of ['one', 'two!', 'three']) await put('/My Drive/a.txt', content)
  f.server.file('b.txt', 'single'); f.server.document('Doc', 'document', ''); f.server.folder('d')
  const locked = f.server.foreign(f.server.file('locked.txt', ''))
  locked.parent = f.server.rootId
  f.since()
  const items = await list(f.s, '/My Drive', { versions: true })
  expect(f.since().filter(r => !r.batched)).toHaveLength(2)
  const old = items.filter(i => i.attributes.previousVersion)
  expect(old.map(i => [i.path, i.attributes.size])).toEqual([['/My Drive/a.txt', 4], ['/My Drive/a.txt', 3]])
  expect(await text(f.s, old[1]!)).toBe('one')
  expect((await list(f.s, '/My Drive')).some(i => i.attributes.previousVersion)).toBe(false)
})

it('lets the user enter the account', () => { expect(descriptors[0]!.usernameConfigurable).toBe(true) })
