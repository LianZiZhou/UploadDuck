import { randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionFeatures } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { MemoryServer } from '../../support/memory.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { gradual, harness, put, remoteTree, tree, until } from './support.ts'

const MiB = 1024 * 1024
const open: Harness[] = []
const start = (o?: HarnessOptions) => { const h = harness(o); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const old = Date.UTC(2023, 0, 1, 1, 1, 1), recent = Date.UTC(2024, 6, 1, 1, 1, 1)
const roots = (h: Harness) => [{ remote: { path: '/data', type: 'directory' as const }, local: h.local('data') }]

describe('answers', () => {
  it('asks about files that appear after nothing was there to ask about, for each of them', async () => {
    for (const kind of ['download', 'upload'] as const) {
      const asked: string[][] = []
      const h: Harness = start({ size: 1, trash: true, prompter: { exists: async (_t, items) => { asked.push(items.map(i => i.name)); return { action: items[0]!.name === '2' ? 'skip' : 'overwrite', excluded: [] } } } })
      for (const n of ['1', '2', '3']) if (kind === 'download') h.server.put(`/data/${n}`, 'new'); else put(h.local('data', n), 'new')
      if (kind === 'upload') h.server.dir('/data')
      let appeared = false
      // While the first file is transferred, or listed, somebody stores the others.
      h.server.before = op => {
        if (appeared || op !== (kind === 'download' ? 'read' : 'list') || (kind === 'upload' && h.events.at(-1)?.state !== 'preparing')) return
        if (kind === 'upload' && ++listings < 2) return
        appeared = true
        for (const n of ['2', '3']) if (kind === 'download') put(h.local('data', n), 'theirs'); else h.server.put(`/data/${n}`, 'theirs')
      }
      let listings = 0
      const t = await h.run({ kind, roots: roots(h) })
      expect([kind, asked.sort(), t.state, t.files.skipped]).toEqual([kind, [['2'], ['3']], 'complete', 1])
      expect(kind === 'download' ? tree(h.local('data')) : remoteTree(h.server, '/data')).toEqual({ 1: 'new', 2: 'theirs', 3: 'new' })
    }
  })

  it('does not take silence for an answer when a transfer is continued', async () => {
    let action: 'skip' | 'overwrite' = 'overwrite'
    const h: Harness = start({ size: 1, prompter: { exists: async () => ({ action, excluded: [] }), failed: async () => 'cancel' } })
    for (const n of ['1', '2', '3']) h.server.put(`/data/${n}`, 'new')
    let broken = true
    h.server.before = (op, path) => { if (broken && op === 'read' && path === '/data/2') throw new BackendError('access-denied') }
    const { id } = await h.run({ kind: 'download', roots: roots(h) })
    expect(h.prompts).toHaveLength(0)
    put(h.local('data', '3'), 'mine')
    broken = false; action = 'skip'
    await h.queue.restart(id, 'resume')
    expect((await h.queue.wait(id)).state).toBe('complete')
    // Only the new file is a question, not the one that the transfer has stored itself.
    expect(h.prompts.map(p => p.items.filter(i => !i.folder && !i.create).map(i => i.name))).toEqual([['3']])
    expect(tree(h.local('data'))).toEqual({ 1: 'new', 2: 'new', 3: 'mine' })
  })

  it('leaves a file alone that somebody stores while its replacement is downloaded', async () => {
    const h: Harness = start({ trash: true })
    h.server.put('/data/a.txt', 'new')
    h.server.before = op => { if (op === 'read') put(h.local('data', 'a.txt'), 'mine') }
    expect(await h.run({ kind: 'download', exists: 'skip', roots: roots(h) })).toMatchObject({ state: 'complete', files: { skipped: 1, done: 0 } })
    expect(tree(h.local('data'))).toEqual({ 'a.txt': 'mine' })
  })

  it('tells when more files exist than the question shows', async () => {
    const h = start()
    for (let i = 0; i < 2100; i++) { h.server.put(`/data/${i}`, 'x'); put(h.local('data', String(i)), 'y') }
    expect((await h.run({ kind: 'download', roots: roots(h) })).files.done).toBe(2100)
    expect(h.prompts[0]!.items[0]).toMatchObject({ id: '0', warning: 'Not all files are shown. The action applies to the others as well.' })
  }, 60_000)

  /** Several files with the same name, as Google Drive allows. The server lists them in the order of `order`. */
  const twins = (order: () => string[]) => (f: SessionFeatures): SessionFeatures => ({
    ...f,
    list: async function* (p, o) {
      for await (const c of f.list(p, o)) yield c.filter(i => order().includes(i.name)).sort((a, b) => order().indexOf(a.name) - order().indexOf(b.name)).map(i => ({ ...i, path: '/data/same.txt', name: 'same.txt', fileId: i.name }))
    },
    stat: async (p, o) => p.fileId ? { ...await f.stat({ ...p, path: `/data/${p.fileId}` }, o), path: '/data/same.txt', name: 'same.txt', fileId: p.fileId } : f.stat(p, o),
    read: (p, o) => f.read({ ...p, path: `/data/${p.fileId}` }, o),
    write: (p, s, o) => f.write!({ ...p, path: `/data/${p.fileId ?? 'created'}` }, s, o),
  })

  it('leaves out the very file that was excluded, whatever the order of the next listing', async () => {
    let order = ['one', 'two']
    const h: Harness = start({ features: f => twins(() => order)(f), prompter: { exists: async (_t, items) => { order = ['two', 'one']; return { action: 'overwrite', excluded: [items.find(i => i.remote?.size === 3 && !i.folder)!.id] } } } })
    h.server.put('/data/one', '1  '); h.server.put('/data/two', '2')
    put(h.local('data', 'same.txt'), 'x')
    expect((await h.run({ kind: 'download', roots: roots(h) })).files).toMatchObject({ done: 1, skipped: 1 })
    expect(Object.values(tree(h.local('data')))).toEqual(['2'])
  })

  it('replaces the newest of several files with the same name, by its identifier', async () => {
    for (const order of [['one', 'two'], ['two', 'one']]) {
      const h: Harness = start({ resume: false, features: twins(() => order) })
      h.server.put('/data/one', '1', { modified: recent }); h.server.put('/data/two', '2', { modified: old })
      put(h.local('data', 'same.txt'), 'new')
      expect((await h.run({ kind: 'upload', exists: 'overwrite', roots: roots(h) })).state).toBe('complete')
      expect(remoteTree(h.server, '/data')).toEqual({ one: 'new', two: '2' })
    }
  })

  it('transfers a file and a folder of the same name, as object stores allow', async () => {
    const h = start({ features: f => ({ ...f, list: async function* (p, o) { for await (const c of f.list(p, o)) yield c.map(i => i.name === 'x-file' ? { ...i, name: 'x', path: '/data/x' } : i) }, read: (p, o) => f.read(p.path === '/data/x' ? { ...p, path: '/data/x-file' } : p, o) }) })
    h.server.put('/data/x-file', 'file'); h.server.put('/data/x/inner.txt', 'inner')
    expect(await h.run({ kind: 'download', roots: roots(h) })).toMatchObject({ state: 'complete', files: { done: 2 } })
    expect(Object.values(tree(h.local('data'))).sort()).toEqual(['', 'file', 'inner'])
  })

  it('does not store two files under one name when only the form of the accents differs', async () => {
    if (process.platform === 'darwin') return
    const composed = '\u00e9.txt', decomposed = 'e\u0301.txt', h = start()
    h.server.put('/data/' + composed, 'old')
    put(h.local('data', composed), 'composed'); put(h.local('data', decomposed), 'decomposed')
    expect((await h.run({ kind: 'upload', exists: 'overwrite', roots: roots(h) })).files.done).toBe(2)
    expect(Object.values(remoteTree(h.server, '/data')).sort()).toEqual(['composed', 'decomposed'])
  })
})

describe('synchronisation', () => {
  const sync = (h: Harness, extra: object = {}) => ({ kind: 'sync' as const, roots: roots(h), ...extra })

  it('does not replace files that changed while the user decided', async () => {
    const h: Harness = start({ prompter: { sync: async () => {
      put(h.local('data', 'down.txt'), 'edited here', Date.UTC(2025, 1, 1)); put(h.local('data', 'created.txt'), 'created here')
      h.server.put('/data/up.txt', 'edited there', { modified: Date.UTC(2025, 1, 1) }); h.server.put('/data/new.txt', 'created there')
      return { action: 'mirror', excluded: [] }
    } } })
    h.server.put('/data/down.txt', 'newer', { modified: recent }); put(h.local('data', 'down.txt'), 'older', old)
    h.server.put('/data/up.txt', 'older', { modified: old }); put(h.local('data', 'up.txt'), 'newer', recent)
    h.server.put('/data/created.txt', 'there'); put(h.local('data', 'new.txt'), 'here')
    h.server.put('/data/fine.txt', 'fine')
    const t = await h.run(sync(h))
    expect(t).toMatchObject({ state: 'failed', files: { done: 1, failed: 4 }, error: { code: 'conflict', message: 'The file has changed since it was compared' } })
    expect(tree(h.local('data'))).toEqual({ 'created.txt': 'created here', 'down.txt': 'edited here', 'fine.txt': 'fine', 'new.txt': 'here', 'up.txt': 'newer' })
    expect(remoteTree(h.server, '/data')).toEqual({ 'created.txt': 'there', 'down.txt': 'newer', 'fine.txt': 'fine', 'new.txt': 'created there', 'up.txt': 'edited there' })
  })

  it('never downloads what an interrupted synchronisation has left on the server', async () => {
    const text = 'precious '.repeat(100_000)
    for (const kind of ['sync', 'upload'] as const) {
      const h: Harness = start({ size: 1, features: (f, s) => gradual(() => h)(f, s) })
      h.server.put('/data/a.txt', 'old', { modified: old }); put(h.local('data', 'a.txt'), text, recent)
      const { id } = await h.queue.add({ host: h.host(), ...sync(h, { sync: 'mirror' }), kind, exists: 'overwrite', bandwidth: MiB })
      await until(() => h.queue.list()[0]!.transferred > 100_000)
      await h.queue.stop(id)
      if (kind === 'sync') expect(h.server.text('/data/a.txt')).toBe('old')
      const t = await h.run(sync(h, { sync: 'mirror' }))
      expect([kind, t.state, readFileSync(h.local('data', 'a.txt'), 'utf8') === text, h.server.text('/data/a.txt') === text]).toEqual([kind, 'complete', true, true])
      expect(readdirSync(h.local('data'))).toEqual(['a.txt'])
    }
  })

  it('stores files directly where the server does not let the user rename them', async () => {
    const h = start({ features: f => ({ ...f, move: { ...f.move!, run: () => Promise.reject(new BackendError('access-denied')) } }) })
    h.server.put('/data/b.txt', 'old', { modified: old })
    put(h.local('data', 'a.txt'), 'a'); put(h.local('data', 'b.txt'), 'newer', recent)
    expect((await h.run(sync(h, { sync: 'mirror' }))).state).toBe('complete')
    expect(remoteTree(h.server, '/data')).toEqual({ 'a.txt': 'a', 'b.txt': 'newer' })
  })

  it('keeps mode, owner and group of the files that it replaces', async () => {
    for (const preferences of [{}, { 'queue.upload.permissions.default': 'true', 'queue.upload.permissions.file.default': '644' }, { 'queue.upload.permissions.change': 'false' }]) {
      const h: Harness = start({ preferences: preferences as Record<string, string>, features: f => ({ ...f, permissions: { ...f.permissions!, setOwner: async (p, owner) => { h.server.nodes.get(p.path)!.attributes.owner = owner }, setGroup: async (p, group) => { Object.assign(h.server.nodes.get(p.path)!.attributes, { group, mode: 0o644 }) } } }) })
      h.server.put('/data/run.sh', 'old', { modified: old, mode: 0o755, owner: 'www', group: 'staff' }); put(h.local('data', 'run.sh'), 'newer', recent)
      expect((await h.run(sync(h, { sync: 'mirror' }))).state).toBe('complete')
      expect(h.server.text('/data/run.sh')).toBe('newer')
      expect([preferences, h.server.nodes.get('/data/run.sh')!.attributes]).toMatchObject([preferences, { mode: 0o755, owner: 'www', group: 'staff', modified: recent }])
    }
  })

  it('replaces files in place where incomplete ones are marked, and repairs them the next time', async () => {
    const torn = new Set<string>(), text = 'precious '.repeat(200_000), written = new Set<string>()
    const mark = <T extends { path: string; attributes: object }>(i: T): T => torn.has(i.path) ? { ...i, attributes: { ...i.attributes, size: undefined, modified: undefined } } : i
    const h: Harness = start({ size: 1, features: (f, s) => { const g = gradual(() => h)(f, s); return { ...g, marksIncomplete: true,
      stat: async (p, o) => mark(await g.stat(p, o)), list: async function* (p, o) { for await (const c of g.list(p, o)) yield c.map(mark) },
      write: async (p, source, o) => { torn.add(p.path); written.add(p.path); const r = await g.write!(p, source, o); torn.delete(p.path); return r } } } })
    h.server.put('/data/a.txt', 'old', { modified: old }); put(h.local('data', 'a.txt'), text, recent)
    const { id } = await h.queue.add({ host: h.host(), ...sync(h, { sync: 'mirror' }), bandwidth: MiB })
    await until(() => h.queue.list()[0]!.transferred > 100_000)
    await h.queue.stop(id)
    expect([...torn]).toEqual(['/data/a.txt'])
    expect((await h.run(sync(h, { sync: 'mirror' }))).state).toBe('complete')
    expect([readFileSync(h.local('data', 'a.txt'), 'utf8') === text, h.server.text('/data/a.txt') === text, [...written]]).toEqual([true, true, ['/data/a.txt']])
  })

  it('does not claim to be complete when a folder or file could not be compared', async () => {
    const h = start({ features: f => ({ ...f, checksum: async p => { if (p.path.endsWith('locked.txt')) throw new BackendError('login-failure'); return undefined } }) })
    h.server.put('/data/broken/x.txt', 'x'); h.server.put('/data/ok.txt', 'ok'); put(h.local('data', 'broken', 'mine.txt'), 'mine')
    h.server.before = (op, path) => { if (op === 'list' && path === '/data/broken') throw new BackendError('access-denied') }
    const t = await h.run(sync(h, { sync: 'mirror' }))
    expect(t).toMatchObject({ state: 'failed', files: { done: 1, failed: 1 }, error: { code: 'access-denied' } })
    expect(remoteTree(h.server, '/data')).toEqual({ 'broken/': '', 'broken/x.txt': 'x', 'ok.txt': 'ok' })
    expect(tree(h.local('data'))).toEqual({ 'broken/': '', 'broken/mine.txt': 'mine', 'ok.txt': 'ok' })
  })

  it('goes on with the other files of a folder when one cannot be read', async () => {
    // The file disappears before its checksum is calculated.
    const h: Harness = start({ features: f => ({ ...f, checksum: async () => { rmSync(h.local('data', '1.txt')); return { algorithm: 'md5', hash: '0'.repeat(32) } } }) })
    h.server.put('/data/1.txt', 'one', { modified: recent }); put(h.local('data', '1.txt'), 'two', old)
    h.server.put('/data/2.txt', '2')
    expect(await h.run(sync(h, { sync: 'mirror' }))).toMatchObject({ state: 'failed', files: { done: 1, failed: 1 }, error: { code: 'local-not-found' } })
    expect(tree(h.local('data'))).toEqual({ '2.txt': '2' })
  })

  it('pairs files with the same name in the same way every time', async () => {
    let order = ['one', 'two']
    const server = new MemoryServer()
    server.put('/data/one', 'first', { modified: old }); server.put('/data/two', 'second', { modified: recent })
    const features = (f: SessionFeatures): SessionFeatures => ({
      ...f,
      list: async function* (p, o) { for await (const c of f.list(p, o)) yield [...c].sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)).map(i => ({ ...i, path: '/data/same.txt', name: 'same.txt', fileId: i.name })) },
      stat: async (p, o) => p.fileId ? { ...await f.stat({ ...p, path: `/data/${p.fileId}` }, o), path: '/data/same.txt', name: 'same.txt', fileId: p.fileId } : f.stat(p, o),
      read: (p, o) => f.read({ ...p, path: `/data/${p.fileId}` }, o), write: (p, s, o) => f.write!({ ...p, path: `/data/${p.fileId ?? 'created'}` }, s, o),
    })
    const h = start({ servers: { a: server }, features, resume: false })
    expect((await h.run(sync(h, { sync: 'mirror' }))).files.done).toBe(2)
    order = ['two', 'one']
    expect((await h.run(sync(h, { sync: 'mirror' }))).files).toMatchObject({ done: 0, total: 0 })
    expect(remoteTree(server, '/data')).toEqual({ one: 'first', two: 'second' })
  })
})

describe('leftovers on the server', () => {
  const file = (h: Harness, name: string, extra: object = {}) => ({ kind: 'upload' as const, host: h.host(), roots: [{ remote: { path: '/' + name, type: 'file' as const }, local: h.local(name) }], ...extra })
  const temporary = { 'queue.upload.file.temporary': 'true' }

  it('deletes the temporary file of a small upload that fails or is stopped', async () => {
    for (const how of ['fails', 'is stopped'] as const) {
      const h: Harness = start({ preferences: temporary, features: (f, s) => { const g = gradual(() => h)(f, s); return { ...g, write: async (p, source, o) => { const r = await g.write!(p, source, o); if (how === 'fails') throw new BackendError('access-denied'); return r } } } })
      put(h.local('a.txt'), 'x'.repeat(500_000)); h.server.put('/a.txt', 'old')
      const { id } = await h.queue.add(file(h, 'a.txt', { exists: 'overwrite', ...(how === 'is stopped' && { bandwidth: 500_000 }) }))
      if (how === 'is stopped') { await until(() => Object.keys(remoteTree(h.server)).length === 2); await h.queue.stop(id) }
      expect((await h.queue.wait(id)).state).toBe(how === 'fails' ? 'failed' : 'stopped')
      expect([how, remoteTree(h.server)]).toEqual([how, { 'a.txt': 'old' }])
    }
  })

  it('uses the temporary name of a crashed run again', async () => {
    const h: Harness = start({ preferences: temporary, features: (f, s) => gradual(() => h)(f, s) })
    put(h.local('a.txt'), 'new'); h.server.put('/a.txt', 'old')
    const image = h.root + '-image'
    let nodes: MemoryServer['nodes'] | undefined
    h.server.before = op => { if (op === 'move') { cpSync(h.root, image, { recursive: true, preserveTimestamps: true }); nodes = new Map(h.server.nodes) } }
    const { id } = await h.run(file(h, 'a.txt', { exists: 'overwrite' }))
    await h.queue.close()
    expect(nodes!.size).toBe(3)
    rmSync(h.root, { recursive: true }); cpSync(image, h.root, { recursive: true, preserveTimestamps: true }); rmSync(image, { recursive: true })
    const server = new MemoryServer(); server.nodes = nodes!
    const again = start({ root: h.root, servers: { a: server }, preferences: temporary })
    await again.queue.load(); await again.queue.restart(id, 'resume')
    expect((await again.queue.wait(id)).state).toBe('complete')
    expect(remoteTree(server)).toEqual({ 'a.txt': 'new' })
  })

  it('aborts the unfinished upload of a removed transfer, and deletes its temporary file', async () => {
    for (const parts of [true, false]) {
      const h: Harness = start({ preferences: temporary, features: (f, s) => gradual(() => h)(f, s) })
      if (parts) h.server.multipart = { minPartSize: MiB, threshold: 2 * MiB }
      put(h.local('big.bin'), randomBytes(6 * MiB)); h.server.put('/big.bin', 'old')
      const { id } = await h.queue.add(file(h, 'big.bin', { exists: 'overwrite', bandwidth: 8 * MiB }))
      await until(() => h.queue.list()[0]!.transferred > 2 * MiB)
      await h.queue.stop(id)
      expect([parts, h.server.uploads.size + Object.keys(remoteTree(h.server)).length]).toEqual([parts, 2])
      const from = Date.now()
      await h.queue.remove([id])
      expect(Date.now() - from).toBeLessThan(1000)
      await until(() => h.server.uploads.size === 0 && Object.keys(remoteTree(h.server)).length === 1)
      expect(remoteTree(h.server)).toEqual({ 'big.bin': 'old' })
      await until(() => readdirSync(join(h.paths.transfers, 'uploads')).length === 0 && h.server.sessions === 0)
    }
  })

  it('keeps the record of an upload that cannot be aborted, or that another transfer still needs', async () => {
    for (const reason of ['unreachable', 'shared'] as const) {
      const h: Harness = start({ features: f => f })
      h.server.multipart = { minPartSize: MiB, threshold: 2 * MiB }
      const data = randomBytes(6 * MiB)
      put(h.local('big.bin'), data)
      const ids: string[] = []
      for (let n = 0; n < (reason === 'shared' ? 2 : 1); n++) {
        const { id } = await h.queue.add(file(h, 'big.bin', { exists: 'overwrite', bandwidth: 8 * MiB }))
        ids.push(id)
        await until(() => h.queue.list().find(t => t.id === id)!.transferred > (2 + n) * MiB)
        await h.queue.stop(id)
      }
      expect(h.server.uploads.size).toBe(1)
      if (reason === 'unreachable') h.server.before = op => { if (op === 'connect' || op === 'multipart-abort') throw new BackendError('connection-refused') }
      await h.queue.remove([ids[0]!])
      await new Promise(r => setTimeout(r, 200))
      expect([reason, h.server.uploads.size, readdirSync(join(h.paths.transfers, 'uploads')).length]).toEqual([reason, 1, 1])
      h.server.before = undefined
      const t = reason === 'shared' ? (await h.queue.restart(ids[1]!, 'resume'), await h.queue.wait(ids[1]!)) : await h.run(file(h, 'big.bin'))
      expect([reason, t.state, h.server.uploads.size, h.server.nodes.get('/big.bin')!.data.equals(data)]).toEqual([reason, 'complete', 0, true])
    }
  })
})

it('keeps the position in the list when an upload fails, and the record as long as its transfer', async () => {
  const h: Harness = start({ preferences: { 'connection.retry': '0' }, features: (f, s) => { const g = gradual(() => h)(f, s); return { ...g, write: async (p, source, o) => {
    if (!cut) return g.write!(p, source, o)
    const { Readable } = await import('node:stream')
    let sent = 0
    return g.write!(p, Readable.from((async function* () { for await (const c of source as AsyncIterable<Buffer>) { yield c; if ((sent += c.length) > 2 * MiB) throw new BackendError('connection-lost') } })(), { objectMode: false }), o)
  } } } })
  let cut = true
  const data = randomBytes(5 * MiB)
  put(h.local('big.bin'), data)
  const t = await h.run({ kind: 'upload', roots: [{ remote: { path: '/big.bin', type: 'file' }, local: h.local('big.bin') }] })
  expect(t.state).toBe('failed')
  expect(t.transferred).toBeGreaterThan(2 * MiB)
  await h.queue.close()
  // Two months later.
  const uploads = join(h.paths.transfers, 'uploads'), [record] = readdirSync(uploads), then = new Date(Date.now() - 60 * 86_400_000)
  utimesSync(join(uploads, record!), then, then)
  writeFileSync(join(uploads, 'other.json'), '{}'); utimesSync(join(uploads, 'other.json'), then, then)
  cut = false
  const again = start({ root: h.root, servers: h.servers })
  await again.queue.load()
  expect(readdirSync(uploads)).toEqual([record])
  await again.queue.restart(t.id, 'resume')
  expect((await again.queue.wait(t.id)).state).toBe('complete')
  expect(h.server.nodes.get('/big.bin')!.data.equals(data)).toBe(true)
})

it('moves the old file to the trash when the server file is replaced while it is continued', async () => {
  const first = Buffer.alloc(4 * MiB, 'a'), second = Buffer.alloc(4 * MiB, 'b')
  let reads = 0
  const h: Harness = start({ trash: true, preferences: { 'queue.download.segments': 'false' }, features: f => ({ ...f, read: async (p, o) => {
    const stream = await f.read(p, o)
    if (o?.length === undefined && ++reads === 1) h.server.put('/big.bin', second, { modified: Date.UTC(2025, 1, 1) })
    return stream
  } }) })
  h.server.put('/big.bin', first)
  put(h.local('big.bin'), first.subarray(0, 2 * MiB))
  expect((await h.run({ kind: 'download', exists: 'resume', roots: [{ remote: { path: '/big.bin', type: 'file' }, local: h.local('big.bin') }] })).state).toBe('complete')
  expect(readFileSync(h.local('big.bin')).equals(second)).toBe(true)
  expect(h.trashed.map(t => t.length)).toEqual([2 * MiB])
})

it('copes with names that are almost too long', async () => {
  const name = 'n'.repeat(245) + '.txt', limit = (n: string) => Buffer.byteLength(n.slice(n.lastIndexOf('/') + 1)) > 255 ? Promise.reject(new BackendError('invalid-filename')) : undefined
  const h = start({ preferences: { 'queue.upload.file.temporary': 'true' }, features: f => ({ ...f, write: async (p, s, o) => { await limit(p.path); return f.write!(p, s, o) }, move: { ...f.move!, run: async (a, b, o) => { await limit(b.path); return f.move!.run(a, b, o) } } }) })
  h.server.put('/' + name, 'old')
  const local = join(h.paths.downloads, name)
  for (const exists of ['overwrite', 'rename', 'rename-existing'] as const) {
    put(h.local(name.slice(0, 100)), 'new ' + exists)
    expect([exists, (await h.run({ kind: 'upload', exists, roots: [{ remote: { path: '/' + name, type: 'file' }, local: h.local(name.slice(0, 100)) }] })).state]).toEqual([exists, 'complete'])
  }
  expect(Object.keys(remoteTree(h.server))).toHaveLength(3)
  mkdirSync(h.paths.downloads, { recursive: true })
  writeFileSync(local, 'mine')
  expect((await h.run({ kind: 'download', exists: 'rename', roots: [{ remote: { path: '/' + name, type: 'file' }, local }] })).state).toBe('complete')
  expect(readdirSync(h.paths.downloads)).toHaveLength(2)
})
