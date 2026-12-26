import { describe, expect, it } from 'vitest'
import type { RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { ApiError } from './schema.ts'
import { connect, fixture, list } from './support.ts'

const f = fixture()
const dir = (path: string) => ({ path, type: 'directory' as const })
const file = (path: string) => ({ path, type: 'file' as const })
async function search(s: Session, path: string, query: string): Promise<RemoteItem[]> {
  const items: RemoteItem[] = []
  for await (const chunk of s.features.search!(dir(path), query)) items.push(...chunk)
  return items
}
const found = async (path: string, query: string) => (await search(f.s, path, query)).map(i => i.path).sort()

describe('search', () => {
  const create = () => {
    const { server } = f
    const work = server.folder('work'), deep = server.folder('deep', work.id), twin = server.folder('work')
    const drive = server.drive('Team'), theirs = server.foreign(server.folder('Theirs'))
    server.file('report one.txt', 'alpha', deep.id); server.file('notes.txt', 'the quarterly report', work.id); server.file('unreported.pdf', '', server.rootId)
    server.file('report twin.txt', '', twin.id); server.file('report team.txt', '', drive); server.file('report theirs.txt', '', theirs.id)
    server.file('report trashed.txt', '', work.id, { trashed: true })
    return { work, twin }
  }
  it('finds names and contents below a folder', async () => {
    const { work, twin } = create()
    f.server.maxPage = 1
    const mine = ['/My Drive/work/deep/report one.txt', '/My Drive/work/notes.txt', '/My Drive/work/report twin.txt'].sort()
    expect(await found('/My Drive', 'report')).toEqual(mine)
    expect(await found('/', 'report')).toEqual([...mine, '/Shared Drives/Team/report team.txt', '/Shared with me/Theirs/report theirs.txt'].sort())
    expect(await found('/Shared Drives', 'report')).toEqual(['/Shared Drives/Team/report team.txt'])
    expect(await found('/Shared Drives/Team', 'report')).toEqual(['/Shared Drives/Team/report team.txt'])
    expect(await found('/Shared with me', 'report')).toEqual(['/Shared with me/Theirs/report theirs.txt'])
    expect(await found('/Trash', 'report')).toEqual(['/Trash/report trashed.txt'])
    // Two folders have the same path; the id decides.
    const below = async (id: string) => { const items = []; for await (const c of f.s.features.search!({ ...dir('/My Drive/work'), fileId: id }, 'report')) items.push(...c); return items.map(i => i.name).sort() }
    expect(await below(work.id)).toEqual(['notes.txt', 'report one.txt'])
    expect(await below(twin.id)).toEqual(['report twin.txt'])
  })
  it('supports wildcards anywhere in the name', async () => {
    create()
    expect(await found('/My Drive', 'rep*.txt')).toEqual(['/My Drive/work/deep/report one.txt', '/My Drive/work/report twin.txt'])
    expect(await found('/My Drive', '*.pdf')).toEqual(['/My Drive/unreported.pdf'])
    expect(await found('/My Drive', '*report*')).toEqual(['/My Drive/unreported.pdf', '/My Drive/work/deep/report one.txt', '/My Drive/work/report twin.txt'])
    expect(await found('/My Drive', 'note?.txt')).toEqual(['/My Drive/work/notes.txt'])
  })
  it('escapes quotes and backslashes', async () => {
    f.server.file("it's \\ here.txt", '')
    expect(await found('/My Drive', "it's \\ here")).toEqual(["/My Drive/it's \\ here.txt"])
    expect(await found('/My Drive', "x' or name contains 'it")).toEqual([])
    expect(await found('/My Drive', '  ')).toEqual([])
  })
  it('returns items that can be used', async () => {
    create()
    f.server.shortcut('report link', f.server.child('unreported.pdf')!.id)
    const [link] = (await search(f.s, '/My Drive', 'report')).filter(i => i.type === 'symlink')
    expect(link).toMatchObject({ path: '/My Drive/report link', linkTargetType: 'file' })
  })
})

describe('sharing', () => {
  it('creates a public link once', async () => {
    const node = f.server.file('a.txt', '')
    const { download, password } = f.s.features.share!
    expect(password).toBe(false)
    for (let i = 0; i < 2; i++) {
      f.since()
      expect(await download!.create(file('/My Drive/a.txt'))).toEqual({ kind: 'share', url: `https://drive.google.com/file/d/${node.id}/view?usp=drivesdk`, label: 'Shared Link' })
      expect(f.since().filter(r => r.method === 'POST')).toHaveLength(1 - i)
    }
    expect(node.permissions.filter(p => p.type === 'anyone')).toEqual([{ id: 'anyoneWithLink', type: 'anyone', role: 'reader' }])
  })
  it('never publishes with less protection than asked for', async () => {
    const node = f.server.file('a.txt', '')
    for (const options of [{ password: 'x' }, { expires: Date.now() + 1e6 }]) await expect(f.s.features.share!.download!.create(file('/My Drive/a.txt'), options)).rejects.toMatchObject({ code: 'unsupported' })
    expect(node.permissions.some(p => p.type === 'anyone')).toBe(false)
  })
  it('does not reduce an existing permission, and is offered for files and folders only', async () => {
    const node = f.server.file('a.txt', '')
    node.permissions.push({ id: 'anyoneWithLink', type: 'anyone', role: 'writer' })
    await f.s.features.share!.download!.create(file('/My Drive/a.txt'))
    expect(node.permissions.at(-1)!.role).toBe('writer')
    const { supported } = f.s.features.share!.download!
    expect(['/My Drive/a', '/Shared Drives/x/a', '/My Drive', '/Shared Drives/x', '/Trash/a'].map(p => supported(dir(p)))).toEqual([true, true, false, false, false])
  })
  it('knows web URLs without a request', async () => {
    const node = f.server.file('a.txt', '')
    f.server.drive('Team')
    const items = [...await list(f.s, '/'), ...await list(f.s, '/My Drive'), ...await list(f.s, '/Shared Drives')]
    f.since()
    const urls = await Promise.all(items.map(i => f.s.features.urls!(i)))
    expect(f.since()).toEqual([])
    expect(urls[3]).toEqual([{ kind: 'web', url: `https://drive.google.com/file/d/${node.id}/view?usp=drivesdk`, label: 'Google Drive Web URL' }])
    expect(urls[4]![0]!.url).toMatch(/^https:\/\/drive\.google\.com\/drive\/folders\/0A/)
    expect(urls[1]).toEqual([])
  })
})

it('reports the storage quota', async () => {
  expect(await f.s.features.quota!()).toEqual({ used: 250_000, available: 750_000 })
  f.server.limit = undefined
  expect(await f.s.features.quota!()).toEqual({ used: 250_000 })
  f.server.limit = '1'
  expect(await f.s.features.quota!()).toEqual({ used: 250_000, available: 0 })
})

describe('login', () => {
  it('saves the account and proposes it for the next login', async () => {
    const hints: unknown[] = []
    await f.open({ username: 'me@example.com', oauth: { authorize: async (_h, _d, config) => { hints.push(config.authorizationParams); return { accessToken: 'test-token' } } } })
    expect(hints).toEqual([{ access_type: 'offline', login_hint: 'me@example.com' }])
    expect(f.context.saved).toEqual([{ username: 'me@example.com', oauth: { accessToken: 'test-token' } }])
  })
  it('refreshes a rejected token once for parallel requests', async () => {
    let refreshed = 0
    const s = await f.open({ oauth: { refresh: async () => { refreshed++; await new Promise(r => setTimeout(r, 20)); return { accessToken: 'second' } } } })
    f.server.file('a.txt', '')
    f.server.tokens.clear(); f.server.tokens.add('second')
    await Promise.all(Array.from({ length: 5 }, () => list(s, '/My Drive')))
    expect(refreshed).toBe(1)
  })
  it('asks for consent again when the grant is gone or lacks access to Drive', async () => {
    for (const broken of ['revoked', 'no-scope']) {
      f.server.tokens.add('no-scope')
      f.server.intercept = r => r.headers.authorization === 'Bearer no-scope' ? new ApiError(403, 'insufficientPermissions', 'Request had insufficient authentication scopes.') : undefined
      const forced: unknown[] = []
      await f.open({ oauth: { authorize: async (_h, _d, _c, o) => { forced.push(o?.force); return { accessToken: o?.force ? 'test-token' : broken } }, refresh: async () => ({ accessToken: broken }) } })
      expect(forced).toEqual([false, true])
    }
  })
  it('fails when the server rejects every token', async () => {
    f.server.tokens.clear()
    await expect(connect(f.server)).rejects.toMatchObject({ code: 'login-failure', message: 'Invalid Credentials' })
  })
  it('renews tokens before they expire', async () => {
    f.server.tokens.add('fresh')
    let calls = 0
    const s = await f.open({ oauth: { authorize: async () => calls++ === 0 ? { accessToken: 'test-token', expiresAt: Date.now() + 1000 } : { accessToken: 'fresh', expiresAt: Date.now() + 1e6 } } })
    await list(s, '/My Drive')
    expect(calls).toBe(2)
  })
})

describe('limits', () => {
  it('repeats throttled requests although retries are off', async () => {
    for (const [status, reason] of [[403, 'userRateLimitExceeded'], [403, 'rateLimitExceeded'], [429, 'rateLimitExceeded']] as const) {
      let count = 0
      f.server.intercept = () => count++ < 2 ? new ApiError(status, reason, 'Rate Limit Exceeded', { 'retry-after': '0' }) : undefined
      expect(await list(f.s, '/My Drive')).toEqual([])
      expect(count).toBe(3)
    }
  })
  it('gives up with a retriable error', async () => {
    f.server.intercept = () => new ApiError(403, 'userRateLimitExceeded', 'User Rate Limit Exceeded', { 'retry-after': '0' })
    await expect(list(f.s, '/My Drive')).rejects.toMatchObject({ code: 'retriable', status: 403, retriable: true })
    f.server.intercept = () => new ApiError(403, 'dailyLimitExceeded', 'Daily Limit Exceeded')
    await expect(list(f.s, '/My Drive')).rejects.toMatchObject({ code: 'access-denied', message: 'Daily Limit Exceeded' })
  })
  it('can be canceled while waiting', async () => {
    f.server.intercept = () => new ApiError(403, 'userRateLimitExceeded', 'User Rate Limit Exceeded', { 'retry-after': '60' })
    const signal = AbortSignal.timeout(50)
    await expect(f.s.features.stat(file('/My Drive/a.txt'), { signal })).rejects.toMatchObject({ code: 'canceled' })
  })
})

it('offers no changes on read-only connections', async () => {
  f.server.file('a.txt', 'x')
  const s = await f.open({ readOnly: true })
  const { write, mkdir, move, copy, delete: remove, multipart, timestamps, metadata, share } = s.features
  expect([write, mkdir, move, copy, remove, multipart, timestamps, metadata, share].every(x => x === undefined)).toBe(true)
  expect(await list(s, '/My Drive')).toHaveLength(1)
})

it('fails after closing', async () => {
  const { features } = f.s
  await f.s.close()
  await expect(features.stat(dir('/My Drive/x'))).rejects.toMatchObject({ code: 'connection-lost' })
  await expect(features.write!(file('/My Drive/x'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'connection-lost' })
})
