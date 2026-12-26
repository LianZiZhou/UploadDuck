import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger, RemoteItem, Session, VaultService } from '../../../src/core/contracts/index.ts'
import { storageOwners } from '../../../src/core/cryptomator/approach.ts'
import { createVaultService } from '../../../src/core/cryptomator/index.ts'
import { layout7 } from '../../../src/core/cryptomator/layout.ts'
import { openMasterkey } from '../../../src/core/cryptomator/masterkey.ts'
import { Vault } from '../../../src/core/cryptomator/vault.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { MemoryServer } from '../../support/memory.ts'
import { altered, get, lenient, memorySession, newVault, objectStore, openFixture, PASSPHRASE, pattern, put } from './support.ts'
import type { Opened } from './support.ts'

const LONG = 'a very long name '.repeat(12)
const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'))
/** Remote folder with the entries at the top of the vault. */
const rootOf = (server: MemoryServer) => dirOf([...server.nodes].find(([p, n]) => p.endsWith('dirid.c9r') && n.data.length === 96)![0])
const storages = (server: MemoryServer) => [...server.nodes.keys()].filter(p => /^\/vault\/d\/..\/[^/]+$/.test(p)).sort()
const names = async (session: Session, path = '/vault') => (await listAll(session, folder(path))).map(i => i.name).sort()
/** A second client with the same vault. */
async function secondClient(o: Opened): Promise<Session> {
  const service = createVaultService()
  await service.unlock(o.raw, folder('/vault'), PASSPHRASE)
  return service.wrap(o.raw)
}
/** Lets some seconds pass, but fewer than folder ids are remembered for listings. */
function later(seconds: number): void { vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + seconds * 1000 }) }
afterEach(() => { vi.useRealTimers() })

describe('entries that cannot be read', () => {
  async function collect(session: Session, path = '/vault') {
    const items: RemoteItem[] = [], unreadable: { path: string; reason: string }[] = []
    for await (const chunk of session.features.list(folder(path), { onUnreadable: e => unreadable.push(e) })) items.push(...chunk)
    return { names: items.map(i => i.name).sort(), unreadable }
  }
  async function damaged(raw?: (s: Session, server: MemoryServer) => Session) {
    const o = await newVault({ ...(raw && { raw }) })
    await put(o.session, '/vault/good', 'x')
    await put(o.session, '/vault/' + LONG, 'y')
    const root = rootOf(o.server)
    o.server.put(`${root}/AAAAAAAAAAAAAAAAAAAAAAAAAAAA.c9r`, 'x')
    return { ...o, root, bad: `${root}/AAAAAAAAAAAAAAAAAAAAAAAAAAAA.c9r` }
  }
  it('are reported to callers that ask for them', async () => {
    const o = await damaged()
    expect(await collect(o.session)).toEqual({ names: [LONG, 'good'], unreadable: [{ path: o.bad, reason: expect.any(String) }] })
  })
  it('make a listing fail otherwise, but only after everything else', async () => {
    const o = await damaged()
    const seen: string[] = []
    const listing = (async () => { for await (const chunk of o.session.features.list(folder('/vault'))) seen.push(...chunk.map(i => i.name)) })()
    await expect(listing).rejects.toMatchObject({ code: 'vault-failure', path: '/vault' })
    expect(seen.sort()).toEqual([LONG, 'good'])
  })
  it('include lost and changed long names, incomplete entries, misplaced and renamed files', async () => {
    const o = await damaged()
    const mapping = [...o.server.nodes.keys()].find(p => p.endsWith('/name.c9s'))!
    const other = await secondClient(o)
    o.server.nodes.delete(mapping)
    o.server.dir(`${o.root}/${'B'.repeat(28)}.c9r`)
    o.server.put(`${o.root}/${'C'.repeat(27)}=.c9s`, 'x')
    const good = [...o.server.nodes].find(([p, n]) => dirOf(p) === o.root && n.data.length === 97)!
    o.server.nodes.set(good[0].replace('.c9r', ' (1).c9r'), good[1])
    const { names: found, unreadable } = await collect(other)
    expect(found).toEqual(['good'])
    expect(unreadable.map(u => u.path).sort()).toEqual([o.bad, dirOf(mapping), `${o.root}/${'B'.repeat(28)}.c9r`, `${o.root}/${'C'.repeat(27)}=.c9s`, good[0].replace('.c9r', ' (1).c9r')].sort())
  })
  it('are not confused with entries that vanish during the listing or with files of the system', async () => {
    const o = await damaged()
    o.server.nodes.delete(o.bad)
    o.server.put(`${o.root}/desktop.ini`, 'x')
    const mapping = [...o.server.nodes.keys()].find(p => p.endsWith('/name.c9s'))!
    const other = await secondClient(o)
    o.server.before = (operation, path) => { if (operation === 'read' && path === mapping) for (const p of [...o.server.nodes.keys()]) if (p.startsWith(dirOf(mapping))) o.server.nodes.delete(p) }
    expect(await collect(other)).toEqual({ names: ['good'], unreadable: [] })
  })
  it('stop copies and deletions of the folder before anything has changed', async () => {
    for (const raw of [undefined, (s: Session, server: MemoryServer) => altered(s, objectStore(server))]) {
      const o = await newVault({ ...(raw && { raw }) })
      await o.session.features.mkdir!(folder('/vault/sub'))
      await put(o.session, '/vault/sub/good', 'x')
      const storage = storages(o.server).find(p => p !== rootOf(o.server))!
      o.server.put(`${storage}/AAAAAAAAAAAAAAAAAAAAAAAAAAAA.c9r`, 'x')
      await expect(o.session.features.copy!.run(folder('/vault/sub'), folder('/vault/copy'))).rejects.toMatchObject({ code: 'vault-failure' })
      const before = [...o.server.nodes.keys()]
      await expect(o.session.features.delete!.run([folder('/vault/sub')])).rejects.toMatchObject({ code: 'vault-failure', path: '/vault/sub' })
      expect([...o.server.nodes.keys()]).toEqual(before)
      expect((await get(o.session, '/vault/sub/good')).toString()).toBe('x')
      // The vault as a whole can always be removed.
      if (!raw) await o.session.features.delete!.run([folder('/vault')])
    }
  })
  it('do not stop a search', async () => {
    const o = await damaged(s => altered(s, f => ({ ...f, async *search() { /* no index */ } })))
    const found: string[] = []
    for await (const items of o.session.features.search!(folder('/vault'), 'goo*')) found.push(...items.map(i => i.name))
    expect(found).toEqual(['good'])
  })
  it('are logged without clear text', async () => {
    const lines: string[] = []
    const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(k => [k, (...a: unknown[]) => { lines.push(JSON.stringify(a)) }])) as unknown as Logger
    const o = await newVault()
    await o.session.features.mkdir!(folder('/vault/Confidential'))
    await put(o.session, '/vault/Confidential/' + LONG, 'x')
    for (const [p, n] of o.server.nodes) if (p.endsWith('/name.c9s')) n.data = Buffer.from('AAAA.c9r')
    const service = createVaultService({ log })
    await service.unlock(o.raw, folder('/vault'), PASSPHRASE)
    await expect(names(service.wrap(o.raw), '/vault/Confidential')).rejects.toMatchObject({ code: 'vault-failure' })
    await expect(service.unlock(o.raw, folder('/vault'), 'wrong passphrase')).rejects.toMatchObject({ status: 'passphrase' })
    expect(lines.length).toBeGreaterThan(0)
    for (const secret of ['Confidential', 'very long', PASSPHRASE, 'wrong passphrase']) expect(lines.join('\n')).not.toContain(secret)
  })
})

describe('two clients', () => {
  it('agree on one folder when both create it at the same time', async () => {
    for (const raw of [undefined, (s: Session, server: MemoryServer) => altered(s, objectStore(server))]) {
      const o = await newVault({ ...(raw && { raw }) })
      const other = await secondClient(o)
      // Both have looked for the folder before either has created it.
      let waiting = 0
      let go = () => {}
      const both = new Promise<void>(resolve => { go = resolve })
      const root = rootOf(o.server)
      o.server.before = async (operation, path) => {
        if (operation !== 'mkdir' || dirOf(path) === '/vault/d' || path.startsWith(root + '/') || dirOf(dirOf(path)) !== '/vault/d') return
        if (++waiting === 2) go()
        await both
      }
      const results = await Promise.allSettled([o.session, other].map(s => s.features.mkdir!(folder('/vault/new'))))
      o.server.before = undefined
      expect(results.some(r => r.status === 'fulfilled')).toBe(true)
      await put(o.session, '/vault/new/mine', '1')
      await put(other, '/vault/new/theirs', '2')
      expect(await names(await secondClient(o), '/vault/new')).toEqual(['mine', 'theirs'])
    }
  })
  it('do not change the contents of a folder that has another name now', async () => {
    const o = await newVault()
    const other = await secondClient(o)
    await o.session.features.mkdir!(folder('/vault/a'))
    await put(o.session, '/vault/a/x', 'precious')
    await other.features.move!.run(folder('/vault/a'), folder('/vault/b'))
    await other.features.mkdir!(folder('/vault/a'))
    await put(other, '/vault/a/x', 'new')
    later(10)
    await put(o.session, '/vault/a/y', 'added')
    await o.session.features.delete!.run([file('/vault/a/x')])
    expect(await names(other, '/vault/b')).toEqual(['x'])
    expect((await get(other, '/vault/b/x')).toString()).toBe('precious')
    expect(await names(other, '/vault/a')).toEqual(['y'])
  })
  it('do not lose files written to a folder that was replaced', async () => {
    // Object stores create the remote folder on the fly, so that nothing fails.
    const o = await newVault({ raw: (s, server) => altered(s, f => ({ ...objectStore(server)(f), write: async (ref, source, options) => { server.dir(dirOf(ref.path)); return f.write!(ref, source, options) } })) })
    const other = await secondClient(o)
    await o.session.features.mkdir!(folder('/vault/a'))
    await other.features.delete!.run([folder('/vault/a')])
    await other.features.mkdir!(folder('/vault/a'))
    later(10)
    await put(o.session, '/vault/a/y', 'added')
    expect(await names(other, '/vault/a')).toEqual(['y'])
  })
  it('do not delete a folder in place of the file that had its name', async () => {
    const o = await newVault()
    const other = await secondClient(o)
    await put(o.session, '/vault/' + LONG, 'x')
    await other.features.delete!.run([file('/vault/' + LONG)])
    await other.features.mkdir!(folder('/vault/' + LONG))
    await put(other, `/vault/${LONG}/precious`, 'x')
    await expect(o.session.features.delete!.run([file('/vault/' + LONG)])).rejects.toMatchObject({ code: 'not-found' })
    expect(await names(other, '/vault/' + LONG)).toEqual(['precious'])
  })
})

describe('operations that fail half-way', () => {
  const refuse = (server: MemoryServer, operation: string, match: RegExp, times = Infinity) => { server.before = (op, path) => { if (op === operation && match.test(path) && times-- > 0) throw new BackendError('invalid-filename', 'Refused', { path }) } }
  it('leave nothing of a folder whose name the server refuses', async () => {
    for (const name of ['new', LONG]) for (const [operation, match] of [['mkdir', /\.c9[rs]$/], ['write', /\/(dir|name)\.c9[rs]$/]] as const) {
      const o = await newVault()
      const before = [...o.server.nodes.keys()]
      refuse(o.server, operation, match)
      await expect(o.session.features.mkdir!(folder('/vault/' + name))).rejects.toMatchObject({ code: 'invalid-filename', path: '/vault/' + name })
      o.server.before = undefined
      // The folder with the first two characters of an id may stay.
      expect([...o.server.nodes.keys()].filter(p => !before.includes(p) && !/^\/vault\/d\/..$/.test(p))).toEqual([])
      expect(await names(o.session)).toEqual([])
      await o.session.features.mkdir!(folder('/vault/' + name))
    }
  })
  it('leave no incomplete entry of a file with a long name', async () => {
    const o = await newVault()
    refuse(o.server, 'write', /contents\.c9r$/)
    await expect(put(o.session, '/vault/' + LONG, 'x')).rejects.toMatchObject({ code: 'invalid-filename' })
    o.server.before = undefined
    expect(await names(o.session)).toEqual([])
  })
  it('keep the old name of a file or folder', async () => {
    for (const from of ['old', LONG + '1']) for (const to of ['new', LONG + '2']) for (const type of ['file', 'directory'] as const) {
      for (const operation of ['mkdir', 'write', 'move', 'delete']) {
        const o = await newVault()
        if (type === 'file') await put(o.session, '/vault/' + from, 'x')
        else { await o.session.features.mkdir!(folder('/vault/' + from)); await put(o.session, `/vault/${from}/inside`, 'x') }
        refuse(o.server, operation, /./, 1)
        const moved = await o.session.features.move!.run({ path: '/vault/' + from, type }, { path: '/vault/' + to, type }).then(() => true, () => false)
        o.server.before = undefined
        const found = await names(o.session)
        // Two names for one folder would let the deletion of one destroy the contents of the other.
        expect(found, `${type} ${from.length} ${to.length} ${operation} ${moved}`).toEqual([moved ? to : from])
        expect((await get(o.session, type === 'file' ? `/vault/${found[0]}` : `/vault/${found[0]}/inside`)).toString()).toBe('x')
      }
    }
  })
  it('rename folders in one step where the server can', async () => {
    const o = await newVault()
    await o.session.features.mkdir!(folder('/vault/old'))
    const operations: string[] = []
    o.server.before = operation => { operations.push(operation) }
    await o.session.features.move!.run(folder('/vault/old'), folder('/vault/new'))
    expect(operations.filter(i => ['move', 'write', 'delete', 'mkdir'].includes(i))).toEqual(['move'])
  })
  it('do not report success when the server has appended at another position', async () => {
    const o = await newVault({ raw: s => altered(s, f => ({ ...f, async write(ref, source, options) {
      if (!options.append) return f.write!(ref, source, options)
      const { size } = (await f.stat(ref)).attributes
      return f.write!(ref, source, { ...options, offset: size! })
    } })) })
    const data = pattern(100_000)
    await put(o.session, '/vault/f', data)
    const node = [...o.server.nodes.values()].find(n => n.data.length > 100_000)!
    node.data = node.data.subarray(0, 68 + 32796 + 500)
    await expect(o.session.features.write!(file('/vault/f'), bufferStream(data.subarray(32768)), { append: true, offset: 32768, size: data.length - 32768 })).rejects.toMatchObject({ code: 'interoperability' })
  })
})

describe('a server that is busy for a moment', () => {
  it('does not make an existing folder look like a missing one', async () => {
    for (const code of ['conflict', 'invalid-argument'] as const) {
      const o = await newVault({ raw: (s, server) => altered(s, objectStore(server)) })
      await o.session.features.mkdir!(folder('/vault/a'))
      await put(o.session, '/vault/a/precious', 'x')
      const other = await secondClient(o)
      o.server.before = (operation, path) => { if (operation === 'list' && path.endsWith('.c9r')) throw new BackendError(code, 'Busy', { path }) }
      // A new id for the folder would put everything in it out of reach.
      await expect(other.features.mkdir!(folder('/vault/a'))).rejects.toMatchObject({ code })
      o.server.before = undefined
      expect(await names(await secondClient(o), '/vault/a')).toEqual(['precious'])
    }
  })
  it('does not lose a file to a removal that it carries out late', async () => {
    for (const recursive of [true, false]) {
      const o = await newVault({ raw: (s, server) => altered(s, f => ({ ...(recursive ? f : objectStore(server)(f)), delete: { ...(recursive ? f : objectStore(server)(f)).delete!, async run(items, options) {
        if (!lost) return f.delete!.run(items, options)
        // The connection breaks, but the request is on its way.
        lost = false
        setTimeout(() => { for (const i of items) for (const p of [...server.nodes.keys()]) if (p === i.path || (recursive && p.startsWith(i.path + '/'))) server.nodes.delete(p) }, 400)
        throw new BackendError('connection-lost')
      } } })) })
      let lost = false, broken = true
      const name = '/vault/' + LONG
      o.server.before = (operation, path) => { if (operation === 'write' && path.endsWith('/contents.c9r') && broken) { broken = false; lost = true; throw new BackendError('connection-lost') } }
      await expect(put(o.session, name, 'precious')).rejects.toMatchObject({ code: 'connection-lost' })
      // Whoever repeats this deletes the original when it succeeds.
      const stored = await put(o.session, name, 'precious').then(() => true, () => false)
      await new Promise(r => setTimeout(r, 600))
      const other = await secondClient(o)
      if (stored) { expect(await names(other)).toEqual([LONG]); expect((await get(other, name)).toString()).toBe('precious') }
      else await put(o.session, name, 'precious')
      expect(await names(await secondClient(o))).toEqual([LONG])
    }
  }, 30_000)
  it('does not keep what an interrupted removal has left from being removed', async () => {
    for (const name of ['short', LONG]) {
      const o = await newVault({ raw: (s, server) => altered(s, objectStore(server)) })
      const before = [...o.server.nodes.keys()]
      await o.session.features.mkdir!(folder('/vault/' + name))
      // The removal got as far as the id of the folder.
      const storage = storages(o.server).find(p => p !== rootOf(o.server))!
      for (const p of [...o.server.nodes.keys()]) if (p.endsWith('/dir.c9r') || p === storage || p.startsWith(storage + '/')) o.server.nodes.delete(p)
      await (await secondClient(o)).features.delete!.run([folder('/vault/' + name)])
      expect([...o.server.nodes.keys()].filter(p => !before.includes(p) && !/^\/vault\/d\/..$/.test(p))).toEqual([])
    }
  })
})

describe('folders and links', () => {
  it('cannot be moved or copied into themselves through a link', async () => {
    const o = await newVault()
    const { mkdir, symlink, move, copy } = o.session.features
    await mkdir!(folder('/vault/a')); await mkdir!(folder('/vault/a/b'))
    await put(o.session, '/vault/a/b/precious', 'x')
    await symlink!(file('/vault/link'), 'a/b')
    const before = [...o.server.nodes.keys()]
    for (const run of [move!.run, copy!.run]) for (const target of ['/vault/link/c', '/vault/a/c', '/vault/a/b/c']) {
      await expect(run(folder('/vault/a'), folder(target)), target).rejects.toMatchObject({ code: 'invalid-argument' })
    }
    expect([...o.server.nodes.keys()]).toEqual(before)
    // The other way round is possible.
    await move!.run(folder('/vault/a/b'), folder('/vault/c'))
    expect((await get(o.session, '/vault/c/precious')).toString()).toBe('x')
  })
  it('do not replace anything when the link itself is damaged', async () => {
    for (const how of ['move', 'copy'] as const) {
      const o = await newVault()
      await o.session.features.symlink!(file('/vault/link'), 'elsewhere')
      await put(o.session, '/vault/kept', 'x')
      const link = [...o.server.nodes].find(([p]) => p.endsWith('/symlink.c9r'))![1]
      link.data = Buffer.from(link.data.map(b => b ^ 1))
      await expect(o.session.features[how]!.run({ path: '/vault/link', type: 'symlink' }, { path: '/vault/kept', type: 'symlink' }, { overwrite: true })).rejects.toMatchObject({ code: 'vault-failure' })
      expect((await get(o.session, '/vault/kept')).toString()).toBe('x')
    }
  })
  it('become visible again when a file with a lost long name is uploaded', async () => {
    const o = await newVault()
    await put(o.session, '/vault/' + LONG, 'old')
    o.server.nodes.delete([...o.server.nodes.keys()].find(p => p.endsWith('/name.c9s'))!)
    const other = await secondClient(o)
    await put(other, '/vault/' + LONG, 'new')
    expect(await names(await secondClient(o))).toEqual([LONG])
  })
  it('do not report a long name as unreadable while its file is being uploaded here', async () => {
    const server = new MemoryServer()
    server.multipart = { minPartSize: 1, threshold: 1 }
    const o = await newVault({ server })
    const { multipart } = o.session.features
    const upload = await multipart!.create(file('/vault/' + LONG), { size: 1 })
    expect(await names(o.session)).toEqual([])
    const part = await multipart!.uploadPart(upload, 1, bufferStream('x'), { offset: 0, size: 1 })
    await multipart!.complete(upload, [part])
    expect(await names(o.session)).toEqual([LONG])
    const given = await multipart!.create(file('/vault/' + LONG + '2'), { size: 1 })
    await multipart!.abort(given)
    expect(await names(await secondClient(o))).toEqual([LONG])
  })
})

it('does not collect a whole file when the server ignores the range of the header', async () => {
  const o = await newVault({ raw: s => altered(s, f => ({ ...f, read: (ref, options) => f.read(ref, options?.length === 68 ? {} : options) })) })
  await put(o.session, '/vault/f', pattern(100_000))
  await expect(get(o.session, '/vault/f', { offset: 40_000, length: 5 })).rejects.toMatchObject({ code: 'interoperability' })
})
it('tells protocols that damaged ranges are detected here', async () => {
  const asked: unknown[] = []
  const o = await newVault({ raw: s => altered(s, f => ({ ...f, ranges: async () => false, read: (ref, options) => { if (options?.offset || options?.length) asked.push(options.unverified); return f.read(ref, options) } })) })
  await put(o.session, '/vault/f', pattern(100_000))
  await get(o.session, '/vault/f', { offset: 40_000, length: 5 }); await get(o.session, '/vault/f', { length: 5 })
  expect(asked).toEqual([true, true, true])
  expect([await o.session.features.ranges!(file('/vault/f')), await o.session.features.ranges!(file('/f'))]).toEqual([true, false])
})

describe('a locked vault', () => {
  const stored = (server: MemoryServer) => [...server.nodes.keys()].filter(p => p.startsWith('/vault/'))
  it('takes everything that belongs to a vault, but nothing readable, wherever it is put', async () => {
    for (const open of [() => newVault(), () => newVault({ format: 7 }), () => openFixture('v6'), () => openFixture('uvf'), () => openFixture('uvf-cryptolib')]) {
      const o = await open(), { write, mkdir, copy } = o.session.features
      o.service.lockAll()
      const put = (path: string) => write!(file(path), bufferStream('x'), { size: 1 })
      // Restoring what was stored has to be possible, also with temporary names.
      for (const p of stored(o.server)) if (o.server.nodes.get(p)!.type === 'file') { await put(p); await put(p + '-1a2b') }
      const clear = ['x.txt', 'd/x.txt', 'd/report', 'd/AB/x.txt', 'd/AB/report/x', 'd/ab/x.c9r', 'm/x.txt', 'm/AB/x', 'other/d', `d/AB/${'A'.repeat(30)}/x.txt`, `d/AB/${'A'.repeat(30)}/x.c9r/x.txt`]
      const before = stored(o.server)
      for (const path of clear) {
        await expect(put('/vault/' + path), path).rejects.toMatchObject({ code: 'vault-failure' })
        if (path !== 'd/report') await expect(copy!.run(file('/vault'), file('/vault/' + path)), path).rejects.toMatchObject({ code: 'vault-failure' })
      }
      for (const path of ['d/report', 'd/holiday/2024', 'photos']) await expect(mkdir!(folder('/vault/' + path)), path).rejects.toMatchObject({ code: 'vault-failure' })
      expect(stored(o.server)).toEqual(before)
    }
  })
  it('is not filled with readable files when nobody wanted to open it', async () => {
    const o = await newVault(), service = createVaultService(), session = service.wrap(o.raw)
    service.detect(folder('/vault'), await listAll(o.raw, folder('/vault')))
    await expect(put(session, '/vault/x.txt', 'x')).rejects.toMatchObject({ code: 'vault-failure' })
    await expect(put(session, '/vault/d/x.txt', 'x')).rejects.toMatchObject({ code: 'vault-failure' })
    await put(session, '/vault/masterkey.cryptomator', o.server.text('/vault/masterkey.cryptomator')!)
  })
})

describe('the storage of a vault', () => {
  it('is recognised in paths, but the drives of Windows are not', () => {
    expect(storageOwners('/a/D./x/m/y')).toEqual(['/a', '/a/D./x'])
    expect(storageOwners('/v/d::$INDEX_ALLOCATION/x')).toEqual(['/v'])
    for (const path of ['/D:/work/ab', '/data/x', '/', '/v/dm/x']) expect(storageOwners(path), path).toEqual([])
  })
  const all = (server: MemoryServer) => [...server.nodes.keys()].sort()
  const item = (path: string) => /\.(cryptomator|uvf)$/i.test(path) ? file(path) : folder(path)
  const withTrash = (s: Session) => altered(s, f => ({ ...f, delete: { ...f.delete!, trash: f.delete!.run } }))
  const refused = { code: 'unsupported' }
  it.each(['locked', 'open', 'never seen'] as const)('is not removed without the vault, however the path is spelled (vault %s)', async state => {
    const o = await newVault({ raw: (s, server) => withTrash(altered(s, lenient(server))) })
    await o.session.features.mkdir!(folder('/vault/d')); await put(o.session, '/vault/d/mine', 'x')
    const service = state === 'never seen' ? createVaultService() : o.service
    if (state === 'locked') service.lockAll()
    const session = service.wrap(o.raw), f = session.features, before = all(o.server), short = before.find(p => /^\/vault\/d\/..$/.test(p))!.slice('/vault/d/'.length)
    // Through an open vault, its own spelling leads to the decrypted files.
    const roots = state === 'open' ? ['/VAULT', '/vault.'] : ['/vault', '/VAULT', '/vault.']
    for (const root of roots) for (const name of ['d', 'D', 'd.', 'd ', 'd\u200d', 'd::$INDEX_ALLOCATION', 'D:$I30:$INDEX_ALLOCATION', `d/${short}`, `D./${short.toLowerCase()}`, 'masterkey.cryptomator', 'Vault.Cryptomator']) {
      const ref = item(`${root}/${name}`)
      for (const attempt of [() => f.delete!.run([ref]), () => f.delete!.trash!([ref]), () => f.delete!.run([file('/other'), ref]), () => f.move!.run(ref, { ...ref, path: '/elsewhere' }), () => service.protect(session, [ref.path])]) await expect(attempt(), ref.path).rejects.toMatchObject(refused)
    }
    expect(all(o.server)).toEqual(before)
    // The vault as a whole is the business of the user.
    await service.protect(session, ['/vault/d', '/vault']); await service.protect(session, ['/VAULT'])
    await f.delete!.run([folder('/VAULT')])
    expect(all(o.server)).toEqual(['/'])
  })
  it('is not reached in another spelling of an open vault', async () => {
    const o = await newVault({ raw: (s, server) => altered(s, lenient(server)) }), f = o.session.features
    const before = all(o.server)
    for (const path of ['/VAULT/x.txt', '/vault./x.txt', '/Vault/docs/x.txt', '/VAULT/d/x.txt']) await expect(put(o.session, path, 'readable'), path).rejects.toMatchObject({ code: 'vault-failure' })
    await expect(f.mkdir!(folder('/VAULT/new'))).rejects.toMatchObject({ code: 'vault-failure' })
    expect(all(o.server)).toEqual(before)
    // Inside of it, `d` in any spelling is a name like all others.
    await f.mkdir!(folder('/vault/D')); await put(o.session, '/vault/D/x', 'x')
    expect(await names(o.session)).toEqual(['D'])
    await f.delete!.run([folder('/vault/D')])
    expect(await names(o.session)).toEqual([])
  })
  it('does not make other folders and copies of key files untouchable', async () => {
    // This server tells `vault` from `Vault`.
    const o = await newVault(), f = o.session.features
    for (const root of ['/Vault', '/plain']) {
      await put(o.session, '/x', 'x'); await f.mkdir!(folder(root)); await f.mkdir!(folder(root + '/d')); await f.mkdir!(folder(root + '/d/AB')); await put(o.session, root + '/d/file', 'x')
      await f.delete!.run([folder(root + '/d/AB')]); await f.move!.run(folder(root + '/d'), folder(root + '/m')); await f.delete!.run([folder(root + '/m')])
      await put(o.session, root + '/masterkey.cryptomator', 'copy'); await f.delete!.run([file(root + '/masterkey.cryptomator')])
    }
    // An entry of a vault that is in the way, the copy of a key and single encrypted files can be removed from a locked vault.
    o.service.lockAll()
    const backup = all(o.server).find(p => p.endsWith('.bkup'))!, single = all(o.server).find(p => p.endsWith('/dirid.c9r'))!
    await f.move!.run(file(backup), file('/vault/masterkey.cryptomator.old')); await f.delete!.run([file(single)])
  })
  it('can be taken apart as it is stored, by those who have asked before', async () => {
    const o = await newVault({ raw: withTrash }), view = o.service.unwrap(o.session), f = view.features
    await put(o.session, '/vault/x', 'x')
    const before = all(o.server)
    // `/vault/d` is the storage here, although the vault is open.
    for (const path of ['/vault/d', '/vault/D::$INDEX_ALLOCATION', '/vault/masterkey.cryptomator']) await expect(o.service.protect(view, [path]), path).rejects.toMatchObject({ ...refused, path })
    await o.service.protect(view, ['/vault'])
    const files = before.filter(p => o.server.nodes.get(p)!.type === 'file'), folders = before.filter(p => p !== '/' && !files.includes(p)).reverse()
    for (const p of files) await f.delete!.run([file(p)])
    for (const p of folders) await f.delete!.run([folder(p)])
    expect(all(o.server)).toEqual(['/'])
  })
  it('is not shared by two open vaults, one inside of the other', async () => {
    const raw = await memorySession(new MemoryServer()), service = createVaultService()
    await raw.features.mkdir!(folder('/outer')); await raw.features.mkdir!(folder('/outer/inner'))
    await service.create(raw, folder('/outer/inner'), 'x')
    await expect(service.create(raw, folder('/outer'), 'x')).rejects.toMatchObject({ code: 'unsupported' })
  })
})
describe('locking', () => {
  it('overwrites the keys', async () => {
    const { keys } = await openMasterkey((await newVault()).server.nodes.get('/vault/masterkey.cryptomator')!.data, PASSPHRASE)
    const vault = new Vault(folder('/vault'), 8, layout7('/vault', keys, { cipherCombo: 'SIV_GCM', shorteningThreshold: 220 }, 8))
    const release = vault.hold()
    vault.retire()
    expect(keys.encryption.every(b => b === 0)).toBe(false)
    release()
    expect([...keys.encryption, ...keys.mac].every(b => b === 0)).toBe(true)
    // Nothing may be encrypted with zeros.
    expect(() => vault.hold()).toThrow('locked')
  })
  it('lets running transfers end and then removes the keys', async () => {
    for (const format of [7, 8] as const) {
      const o = await newVault({ format })
      const data = pattern(200_000)
      const source = new PassThrough()
      const writing = o.session.features.write!(file('/vault/f'), source, { size: data.length })
      source.write(data.subarray(0, 100_000))
      await new Promise(r => setTimeout(r, 5))
      o.service.lock(folder('/vault'))
      source.end(data.subarray(100_000))
      expect((await writing).attributes.size).toBe(data.length)
      const other = await secondClient(o)
      expect((await get(other, '/vault/f')).equals(data)).toBe(true)
    }
  })
  it('lets a running download end', async () => {
    const o = await newVault({ format: 7 })
    await put(o.session, '/vault/f', pattern(500_000))
    o.server.latency = 2
    const stream = await o.session.features.read(file('/vault/f'))
    o.service.lockAll()
    expect((await readAll(stream)).equals(pattern(500_000))).toBe(true)
  })
})

describe('creating', () => {
  it('is refused where the server does not take all encrypted names', async () => {
    const raw = await memorySession(new MemoryServer())
    const refused = (service: VaultService, session: Session) => expect(service.create(session, folder('/v'), 'x')).rejects.toMatchObject({ code: 'unsupported', path: '/v' })
    await refused(createVaultService({ preferences: layeredOptions({ 'cryptomator.vault.create': 'false' }) }), raw)
    await refused(createVaultService(), { ...altered(raw, f => f), descriptor: { ...raw.descriptor, properties: { 'cryptomator.vault.create': 'false' } } } as Session)
  })
  it('fails when the server has not stored the keys as they were sent', async () => {
    const raw = altered(await memorySession(new MemoryServer()), f => ({ ...f, write: async (ref, source, options) => {
      const data = await readAll(source)
      return f.write!(ref, bufferStream(ref.path.endsWith('masterkey.cryptomator') ? data.toString().replaceAll('\n', '\r\n') : data), { ...options, size: undefined } as typeof options)
    } }))
    const service = createVaultService()
    await expect(service.create(raw, folder('/v'), 'x')).rejects.toMatchObject({ code: 'interoperability' })
    expect(service.find('/v/x')).toBeUndefined()
  })
  it('does not hide files that are in the folder already', async () => {
    const server = new MemoryServer()
    server.put('/v/report.txt', 'x')
    const service = createVaultService()
    await expect(service.create(await memorySession(server), folder('/v'), 'x')).rejects.toMatchObject({ code: 'conflict' })
    expect([...server.nodes.keys()].sort()).toEqual(['/', '/v', '/v/report.txt'])
  })
  it('keeps a copy of the masterkey file on this computer', async () => {
    const server = new MemoryServer(), values: Record<string, string> = {}
    const service = createVaultService({ preferences: { ...layeredOptions(key => values[key]), set: async (key: string, value: string) => { values[key] = value } } })
    await service.create(await memorySession(server), folder('/secret place'), 'x')
    const [[key, value]] = Object.entries(values) as [[string, string]]
    expect(key).toMatch(/^cryptomator\.vault\.masterkey\.[0-9a-f]{32}$/)
    expect(Buffer.from(value, 'base64').equals(server.nodes.get('/secret place/masterkey.cryptomator')!.data)).toBe(true)
  })
  it('can be repeated after a failure', async () => {
    const server = new MemoryServer()
    const service = createVaultService(), raw = await memorySession(server)
    server.before = (operation, path) => { if (operation === 'write' && path === '/v/vault.cryptomator') throw new BackendError('connection-lost') }
    await expect(service.create(raw, folder('/v'), 'x')).rejects.toMatchObject({ code: 'connection-lost' })
    server.before = undefined
    await service.create(raw, folder('/v'), 'x')
    await put(service.wrap(raw), '/v/a', 'x')
  })
})

it('gives access to the encrypted files of an unlocked vault', async () => {
  const o = await newVault()
  await put(o.session, '/vault/x', 'secret')
  expect(o.service.unwrap(o.session)).toBe(o.raw)
  expect(o.service.unwrap(o.raw)).toBe(o.raw)
  expect(o.service.wrap(o.raw)).toBe(o.session)
  expect(await names(o.service.unwrap(o.session))).toContain('vault.cryptomator')
})
