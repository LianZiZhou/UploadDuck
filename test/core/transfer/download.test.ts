import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, truncateSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { BackendError } from '../../../src/core/errors.ts'
import type { ExistsAction } from '../../../src/core/contracts/index.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, modifiedOf, put, setModified, tree, until } from './support.ts'

const MiB = 1024 * 1024
const open: Harness[] = []
const start = (o?: HarnessOptions) => { const h = harness(o); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const site = (h: Harness, extra: object = {}) => ({ kind: 'download' as const, roots: [{ remote: { path: '/site', type: 'directory' as const }, local: h.local('site') }], ...extra })
const single = (h: Harness, name = 'big.bin', extra: object = {}) => ({ kind: 'download' as const, roots: [{ remote: { path: '/' + name, type: 'file' as const }, local: h.local(name) }], ...extra })
const md5 = (data: Buffer) => createHash('md5').update(data).digest('hex')
const same = (path: string, data: Buffer) => expect(md5(readFileSync(path))).toBe(md5(data))

describe('downloads', () => {
  it('downloads a folder with dates', async () => {
    const h = start()
    h.server.put('/site/index.html', '<html>')
    h.server.put('/site/img/a.png', 'png', { modified: Date.UTC(2020, 5, 6, 7, 8, 9) })
    h.server.dir('/site/empty')
    const t = await h.run(site(h))
    expect(t).toMatchObject({ state: 'complete', name: 'site', transferred: 9, size: 9, files: { done: 2, failed: 0, skipped: 0, total: 2 } })
    expect(tree(h.local())).toEqual({ 'site/': '', 'site/empty/': '', 'site/img/': '', 'site/img/a.png': 'png', 'site/index.html': '<html>' })
    expect(modifiedOf(h.local('site', 'img', 'a.png'))).toBe(Date.UTC(2020, 5, 6, 7, 8, 9))
    expect(modifiedOf(h.local('site', 'img'))).toBe(Date.UTC(2024, 0, 2))
    expect(readdirSync(h.paths.temp)).toEqual([])
    expect(h.pools.every(p => p.closed)).toBe(true)
    expect(h.server.sessions).toBe(0)
    expect(h.notes).toEqual(['Download complete: site'])
  })

  it('marks files as downloaded from the internet', async t => {
    if (process.platform !== 'win32') return t.skip()
    const h = start()
    h.server.put('/site/a b.exe', 'x')
    await h.run(site(h))
    expect(readFileSync(h.local('site', 'a b.exe') + ':Zone.Identifier', 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=memory://a/site/a%20b.exe\r\n')
    expect(modifiedOf(h.local('site', 'a b.exe'))).toBe(Date.UTC(2024, 0, 2, 3, 4, 5))
  })

  it('applies filters, but not to selected items', async () => {
    const h = start({ preferences: { 'queue.download.include.regex': '.*\\.(txt|svn)' } })
    for (const n of ['a.txt', 'b.jpg', '.svn', 'x~.txt', 'CVS/old.txt', 'sub/c.txt', 'a.txt.duckpart']) h.server.put('/site/' + n, n)
    h.server.put('/CVS', 'selected')
    const t = await h.run({ kind: 'download', roots: [...site(h).roots, ...single(h, 'CVS').roots] })
    expect(Object.keys(tree(h.local()))).toEqual(['CVS', 'site/', 'site/a.txt', 'site/sub/', 'site/sub/c.txt'])
    expect(t.files.total).toBe(3)
  })

  it('transfers files with priority first', async () => {
    const h = start({ size: 1, preferences: { 'queue.download.priority.regex': '.*\\.html' } })
    for (const n of ['a.css', 'b.html', 'c.js', 'd.html']) h.server.put('/site/' + n, n)
    const order: string[] = []
    h.server.before = (op, path) => { if (op === 'read') order.push(path.slice(6)) }
    await h.run(site(h))
    expect(order).toEqual(['b.html', 'd.html', 'a.css', 'c.js'])
  })

  it('starts files while folders are still being listed, but not when that is switched off', async () => {
    for (const eager of [true, false]) {
      const h = start({ preferences: { 'queue.download.listing.parallel': String(eager) } })
      for (let i = 0; i < 10; i++) h.server.put(`/site/d${i}/f.txt`, 'x')
      const order: string[] = []
      h.server.before = async op => { order.push(op); if (op === 'list') await new Promise(r => setTimeout(r, 5)) }
      const t = await h.run(site(h))
      expect(t.files.done).toBe(10)
      expect(order.indexOf('read') < order.lastIndexOf('list')).toBe(eager)
      const sizes = h.events.filter(e => e.state === 'preparing' || e.state === 'running').map(e => e.size)
      expect(sizes[0]).toBeUndefined()
    }
  })

  it('lists on the configured share of the connections', async () => {
    for (const [ratio, listers] of [['0', 0], ['0.2', 1], ['0.4', 2]] as const) {
      const h = start({ preferences: { 'queue.connections.list.ratio': ratio } })
      for (let d = 0; d < 12; d++) for (let i = 0; i < 12; i++) h.server.put(`/site/${d}/${i}`, 'x')
      let blocked = 0, lists = 0, listing = 0, most = 0, release = () => {}
      const gate = new Promise<void>(r => { release = r })
      h.server.before = async op => {
        if (op === 'read') { blocked++; return gate }
        if (op !== 'list') return
        lists++; listing++
        await new Promise(r => setTimeout(r, 10))
        // All other connections are busy with files.
        if (blocked === 5 - listers) most = Math.max(most, listing)
        listing--
      }
      const { id } = await h.queue.add({ host: h.host(), ...site(h) })
      await until(() => blocked === 5 - listers && (listers ? lists === 13 : true), 10_000)
      if (!listers) { await new Promise(r => setTimeout(r, 60)); expect(lists).toBeLessThan(13) }
      expect(most).toBe(listers)
      release()
      expect((await h.queue.wait(id)).files.done).toBe(144)
    }
  })

  it('chooses valid and distinct local names', async t => {
    if (process.platform !== 'win32') return t.skip()
    const h = start()
    for (const n of ['Read.me', 'read.ME', 'aux.txt', 'what?.txt', 'dot.']) h.server.put('/site/' + n, n)
    await h.run(site(h))
    expect(tree(h.local('site'))).toEqual({ 'Read.me': 'Read.me', 'read (2).ME': 'read.ME', '_aux.txt': 'aux.txt', 'what_.txt': 'what?.txt', 'dot_': 'dot.' })
  })

  it('uses the download folder for items without a local path', async () => {
    const h = start()
    h.server.put('/x/a.txt', '1'); h.server.put('/y/a.txt', '2')
    const t = await h.run({ kind: 'download', roots: [{ remote: { path: '/x/a.txt', type: 'file' } }, { remote: { path: '/y/a.txt', type: 'file' } }] })
    expect(t.state).toBe('complete')
    expect(tree(h.paths.downloads)).toEqual({ 'a (2).txt': '2', 'a.txt': '1' })
  })

  it('downloads a file of unknown size', async () => {
    const h = start({ features: f => ({ ...f, stat: async (p, o) => { const i = await f.stat(p, o); return { ...i, attributes: { ...i.attributes, size: undefined } } } }) })
    h.server.put('/doc', 'exported')
    expect(await h.run(single(h, 'doc'))).toMatchObject({ state: 'complete', size: 8, transferred: 8 })
  })
})

describe('existing files', () => {
  const prepare = (action: ExistsAction, o: HarnessOptions = {}, excluded: string[] = []) => {
    const h = start({ trash: true, prompter: { exists: async () => ({ action, excluded }) }, ...o })
    h.server.put('/site/same.txt', 'same'); h.server.put('/site/longer.txt', 'longer text'); h.server.put('/site/new.txt', 'new')
    put(h.local('site', 'same.txt'), 'same', Date.UTC(2024, 0, 2, 3, 4, 5))
    put(h.local('site', 'longer.txt'), 'longer', Date.UTC(2023, 0, 1))
    return h
  }

  it('asks once and shows what exists', async () => {
    const h = prepare('overwrite')
    const t = await h.run(site(h))
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]!.snapshot.state).toBe('prompt')
    expect(h.prompts[0]!.items).toEqual([
      expect.objectContaining({ id: '0', name: 'site', folder: true, create: false }),
      expect.objectContaining({ id: '0/same.txt', parentId: '0', name: 'same.txt', folder: false, create: false, remote: { size: 4, modified: Date.UTC(2024, 0, 2, 3, 4, 5) }, local: { size: 4, modified: Date.UTC(2024, 0, 2, 3, 4, 5) } }),
      expect.objectContaining({ id: '0/longer.txt', create: false, warning: 'The size differs from the existing file' }),
      expect.objectContaining({ id: '0/new.txt', create: true }),
    ])
    expect(t).toMatchObject({ state: 'complete', files: { done: 3 } })
    expect(tree(h.local('site'))).toEqual({ 'longer.txt': 'longer text', 'new.txt': 'new', 'same.txt': 'same' })
    expect(h.trashed.sort()).toEqual(['longer', 'same'])
  })

  it('does not ask without conflicts', async () => {
    const h = start()
    h.server.put('/site/a.txt', 'a')
    put(h.local('site', 'other.txt'), 'other')
    expect((await h.run(site(h))).state).toBe('complete')
    expect(h.prompts).toHaveLength(0)
  })

  it('leaves out excluded files and folders', async () => {
    const h = prepare('overwrite', {}, ['0/longer.txt', '0/sub'])
    h.server.put('/site/sub/deep/x.txt', 'x')
    expect((await h.run(site(h))).files).toEqual({ done: 2, failed: 0, skipped: 1, total: 3 })
    expect(tree(h.local('site'))).toEqual({ 'longer.txt': 'longer', 'new.txt': 'new', 'same.txt': 'same' })
  })

  it('stops when the prompt is cancelled', async () => {
    const h = prepare('cancel')
    const t = await h.run(site(h))
    expect(t.state).toBe('stopped')
    expect(t.error).toBeUndefined()
  })

  it('skips existing files', async () => {
    const h = prepare('skip')
    expect(await h.run(site(h))).toMatchObject({ state: 'complete', files: { done: 1, skipped: 2, total: 3 }, size: 3, transferred: 3 })
    expect(tree(h.local('site'))['longer.txt']).toBe('longer')
  })

  it('resumes shorter files and skips complete ones', async () => {
    const h = prepare('resume')
    const offsets: unknown[] = []
    const read = start({ prompter: { exists: async () => ({ action: 'resume', excluded: [] }) }, servers: h.servers, features: f => ({ ...f, read: (p, o) => { offsets.push([p.path, o?.offset]); return f.read(p, o) } }) })
    put(read.local('site', 'same.txt'), 'same'); put(read.local('site', 'longer.txt'), 'longer')
    const t = await read.run(site(read))
    expect(t.files).toMatchObject({ done: 2, skipped: 1 })
    expect(offsets).toContainEqual(['/site/longer.txt', 6])
    expect(tree(read.local('site'))['longer.txt']).toBe('longer text')
  })

  it('compares by checksum first, then by date', async () => {
    const h = start()
    const hash = (s: string) => ({ algorithm: 'md5' as const, hash: md5(Buffer.from(s)) })
    const later = Date.UTC(2025, 0, 1), earlier = Date.UTC(2023, 0, 1)
    h.server.put('/site/equal-hash', 'data', { modified: later, checksum: hash('data') })
    h.server.put('/site/other-hash', 'DATA', { modified: later, checksum: hash('DATA') })
    h.server.put('/site/older-remote', 'DATA', { modified: earlier })
    h.server.put('/site/newer-remote', 'DATA', { modified: later })
    h.server.put('/site/same-date', 'DATA', { modified: Date.UTC(2024, 0, 1, 1, 1, 1, 400) })
    for (const n of ['equal-hash', 'other-hash', 'older-remote', 'newer-remote', 'same-date']) put(h.local('site', n), 'data', Date.UTC(2024, 0, 1, 1, 1, 1))
    const t = await h.run(site(h, { exists: 'compare' }))
    expect(t.files).toEqual({ done: 2, skipped: 3, failed: 0, total: 5 })
    expect(tree(h.local('site'))).toEqual({ 'equal-hash': 'data', 'other-hash': 'DATA', 'older-remote': 'data', 'newer-remote': 'DATA', 'same-date': 'data' })
  })

  it('renames a new file or the existing one', async () => {
    for (const action of ['rename', 'rename-existing'] as const) {
      const h = start()
      h.server.put('/a.txt', 'new')
      put(h.local('a.txt'), 'old')
      await h.run(single(h, 'a.txt', { exists: action }))
      const files = tree(h.local()), other = Object.keys(files).find(n => n !== 'a.txt')!
      expect(other).toMatch(/^a \(\d{4}-\d\d-\d\d \d\d-\d\d-\d\d\)\.txt$/)
      expect([files['a.txt'], files[other]]).toEqual(action === 'rename' ? ['old', 'new'] : ['new', 'old'])
    }
  })

  it('renames a selected folder as a whole', async () => {
    const h = prepare('rename')
    await h.run(site(h))
    const names = readdirSync(h.local())
    expect(names).toHaveLength(2)
    expect(readdirSync(h.local(names.find(n => n !== 'site')!)).sort()).toEqual(['longer.txt', 'new.txt', 'same.txt'])
    expect(readdirSync(h.local('site')).sort()).toEqual(['longer.txt', 'same.txt'])
  })

  it('reports a folder in the place of a file', async () => {
    const h = start()
    h.server.put('/site/x', 'file'); h.server.put('/site/y', 'file')
    put(h.local('site', 'x', 'inner'), '')
    const t = await h.run(site(h, { exists: 'overwrite' }))
    expect(t).toMatchObject({ state: 'failed', files: { done: 1, failed: 1 }, error: { code: 'conflict' } })
  })
})

describe('large files', () => {
  const data = randomBytes(12 * MiB + 12345)
  const checksum = { algorithm: 'md5' as const, hash: md5(data) }

  it('downloads segments over several connections into one file', async () => {
    const h = start()
    h.server.put('/big.bin', data, { checksum })
    h.server.latency = 1
    const reads: string[] = []
    h.server.before = (op, path) => { if (op === 'read') reads.push(path) }
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length, size: data.length })
    same(h.local('big.bin'), data)
    expect(reads).toHaveLength(3)
    expect(h.pools[0]!.busiest).toBe(3)
    expect(readdirSync(h.local())).toEqual(['big.bin'])
  })

  it('uses one stream with a single connection', async () => {
    const h = start({ preferences: { 'queue.transfer.type': 'single' } })
    h.server.put('/big.bin', data)
    await h.run(single(h))
    same(h.local('big.bin'), data)
    expect(h.pools[0]!.busiest).toBe(1)
  })

  it('falls back to one stream when ranges are not supported', async () => {
    const h = start({ features: f => ({ ...f, read: (p, o) => o?.offset || o?.length !== undefined ? Promise.reject(new BackendError('unsupported')) : f.read(p, o) }) })
    h.server.put('/big.bin', data)
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length })
    same(h.local('big.bin'), data)
  })

  for (const segments of [true, false]) {
    it(`continues after a restart of the program (${segments ? 'segments' : 'one stream'})`, async () => {
      const preferences = { 'queue.download.segments': String(segments) }
      const h = start({ preferences })
      h.server.put('/big.bin', data, { checksum })
      h.server.latency = 4
      const { id } = await h.queue.add({ host: h.host(), ...single(h) })
      await until(() => h.queue.list()[0]!.transferred > 3 * MiB)
      await h.queue.close()
      expect(h.queue.list()[0]!.state).toBe('stopped')
      expect(readdirSync(h.local()).sort()).toEqual(['big.bin.duckpart', 'big.bin.duckpart.json'])

      h.server.latency = 0
      let requested = 0
      const again = start({ root: h.root, servers: h.servers, preferences, features: f => ({ ...f, read: (p, o) => { requested += o?.length ?? data.length - (o?.offset ?? 0); return f.read(p, o) } }) })
      await again.queue.load()
      expect(again.queue.list()).toMatchObject([{ id, state: 'stopped', kind: 'download', name: 'big.bin' }])
      await again.queue.restart(id, 'resume')
      const t = await again.queue.wait(id)
      expect(t).toMatchObject({ state: 'complete', transferred: data.length })
      same(h.local('big.bin'), data)
      expect(requested).toBeGreaterThan(0)
      expect(requested).toBeLessThan(data.length - 2 * MiB)
      expect(readdirSync(h.local())).toEqual(['big.bin'])
    })
  }

  it('starts over when the remote file has changed', async () => {
    const h = start({ preferences: { 'queue.download.segments': 'false' } })
    h.server.put('/big.bin', data)
    h.server.latency = 4
    const { id } = await h.queue.add({ host: h.host(), ...single(h) })
    await until(() => h.queue.list()[0]!.transferred > 2 * MiB)
    await h.queue.stop(id)
    h.server.latency = 0
    const other = randomBytes(data.length)
    h.server.put('/big.bin', other, { modified: Date.UTC(2025, 1, 1) })
    await h.queue.restart(id, 'resume')
    expect((await h.queue.wait(id)).state).toBe('complete')
    same(h.local('big.bin'), other)
  })

  it('continues in the middle after a lost connection', async () => {
    let cuts = 0
    const offsets: number[] = []
    const h = start({ preferences: { 'queue.download.segments': 'false', 'connection.retry': '1' }, features: f => ({ ...f, read: async (p, o) => {
      offsets.push(o?.offset ?? 0)
      const stream = await f.read(p, o)
      if (cuts++ >= 5) return stream
      const { Readable } = await import('node:stream')
      return Readable.from((async function* () { let n = 0; for await (const c of stream) { yield c; if ((n += c.length) > 2 * MiB) throw new BackendError('connection-lost') } })(), { objectMode: false })
    } }) })
    h.server.latency = 0.1
    h.server.put('/big.bin', data, { checksum })
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length })
    same(h.local('big.bin'), data)
    // More interruptions than retries, because every attempt made progress.
    expect(offsets).toHaveLength(6)
    expect(offsets.every((o, i) => i === 0 || o > offsets[i - 1]!)).toBe(true)
  })

  it('detects wrong contents by checksum and repeats damaged partial data', async () => {
    const h = start()
    h.server.put('/big.bin', data, { checksum: { algorithm: 'md5', hash: '0'.repeat(32) } })
    expect(await h.run(single(h))).toMatchObject({ state: 'failed', error: { code: 'checksum-mismatch' } })
    expect(readdirSync(h.local())).toEqual([])

    h.server.put('/big.bin', data, { checksum })
    put(h.local('big.bin'), randomBytes(2 * MiB))
    expect(await h.run(single(h, 'big.bin', { exists: 'resume' }))).toMatchObject({ state: 'complete', transferred: data.length })
    same(h.local('big.bin'), data)
  })

  it('asks the file itself before it reports a wrong checksum from a listing', async () => {
    for (const real of ['none', 'right', 'wrong'] as const) {
      const wrong = { algorithm: 'md5' as const, hash: 'f'.repeat(32) }
      const h = start({ features: f => ({ ...f, stat: async (p, o) => {
        const item = await f.stat(p, o), { checksum: _, ...attributes } = item.attributes
        return { ...item, attributes: { ...attributes, ...(real !== 'none' && item.type === 'file' && { checksum: real === 'right' ? { algorithm: 'md5' as const, hash: md5(Buffer.from('kms')) } : wrong }) } }
      } }) })
      h.server.put('/site/a.txt', 'kms', { checksum: wrong })
      expect((await h.run(site(h))).state).toBe(real === 'wrong' ? 'failed' : 'complete')
      expect(Object.keys(tree(h.local('site')))).toEqual(real === 'wrong' ? [] : ['a.txt'])
    }
  })

  it('never alters the existing file before a resumed download is complete', async () => {
    const other = randomBytes(2 * MiB), existing = { 'queue.download.segments': 'false', 'connection.retry': '0' }
    // Another file that only happens to be shorter: the first pass ends with a wrong checksum, the second one breaks.
    let reads = 0
    const h = start({ preferences: existing, trash: true, features: f => ({ ...f, read: (p, o) => ++reads > 1 ? Promise.reject(new BackendError('connection-lost')) : f.read(p, o) }) })
    h.server.put('/big.bin', data, { checksum })
    put(h.local('big.bin'), other)
    expect((await h.run(single(h, 'big.bin', { exists: 'resume' }))).state).toBe('failed')
    expect(reads).toBe(2)
    same(h.local('big.bin'), other)

    // Stopped half-way, the beginning stays where it was, and the next start continues with all that has arrived.
    const beginning = data.subarray(0, 2 * MiB), offsets: (number | undefined)[] = []
    const g = start({ preferences: existing, trash: true, features: f => ({ ...f, read: (p, o) => { if (o?.length === undefined) offsets.push(o?.offset); return f.read(p, o) } }) })
    g.server.put('/big.bin', data, { checksum })
    g.server.latency = 4
    put(g.local('big.bin'), beginning)
    const { id } = await g.queue.add({ host: g.host(), ...single(g, 'big.bin', { exists: 'resume' }) })
    await until(() => g.queue.list()[0]!.transferred > 6 * MiB)
    await g.queue.stop(id)
    same(g.local('big.bin'), beginning)
    g.server.latency = 0
    await g.queue.restart(id, 'resume')
    expect(await g.queue.wait(id)).toMatchObject({ state: 'complete', transferred: data.length })
    same(g.local('big.bin'), data)
    expect(offsets[0]).toBe(2 * MiB)
    expect(offsets[1]).toBeGreaterThan(4 * MiB)
    expect(readdirSync(g.local())).toEqual(['big.bin'])
    // The beginning of the same file is no old version worth keeping.
    expect(g.trashed).toEqual([])
  })

  it('starts over when a server ignores the offset', async () => {
    const h = start({ preferences: { 'queue.download.segments': 'false', 'connection.retry': '0' }, features: f => ({ ...f, read: (p, o) => f.read(p, o?.signal && { signal: o.signal }) }) })
    h.server.put('/big.bin', data)
    put(h.local('big.bin'), data.subarray(0, 2 * MiB))
    expect(await h.run(single(h, 'big.bin', { exists: 'resume' }))).toMatchObject({ state: 'complete', transferred: data.length })
    same(h.local('big.bin'), data)
  })

  it('does not build a file from segments that all start at the beginning', async () => {
    const h = start({ features: f => ({ ...f, read: (p, o) => f.read(p, o && { ...(o.signal && { signal: o.signal }), ...(o.length !== undefined && { length: o.length }) }) }) })
    h.server.put('/big.bin', data)
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length })
    same(h.local('big.bin'), data)
  })

  it('accepts a file that grows while it is read', async () => {
    const h = start({ features: f => ({ ...f, read: async (p, o) => { h.server.put('/log', 'line 1, line 2'); const s = await f.read(p, o); h.server.put('/log', 'line 1, line 2, line 3'); return s } }) })
    h.server.put('/log', 'line 1')
    expect((await h.run(single(h, 'log'))).state).toBe('complete')
    expect(tree(h.local())).toEqual({ log: 'line 1, line 2' })
  })

  it('downloads a file once when listing and file differ in the date but not in the ETag', async () => {
    let reads = 0
    const h = start({ features: f => ({ ...f, stat: async (p, o) => { const i = await f.stat(p, o); return { ...i, attributes: { ...i.attributes, modified: Date.UTC(2001, 1, 1) } } }, read: (p, o) => { reads++; return f.read(p, o) } }) })
    h.server.put('/site/big.bin', data, { etag: 'e1' })
    expect((await h.run(site(h))).state).toBe('complete')
    expect(reads).toBe(3)
  })

  it('reads encrypted files as a whole and gives them their name only when that worked', async () => {
    const requests: unknown[] = []
    let asked = 0, failures = 2
    const h = start({ preferences: { 'connection.retry': '2' }, features: f => ({ ...f, ranges: async () => { asked++; return false }, read: async (p, o) => {
      requests.push([o?.offset, o?.length])
      const stream = await f.read(p, o)
      if (failures-- <= 0) return stream
      const { Readable } = await import('node:stream')
      return Readable.from((async function* () { for await (const c of stream) yield c; throw new BackendError('connection-lost') })(), { objectMode: false })
    } }) })
    h.server.put('/big.bin', data)
    put(h.local('big.bin'), data.subarray(0, 2 * MiB))
    expect(await h.run(single(h, 'big.bin', { exists: 'resume' }))).toMatchObject({ state: 'complete', transferred: data.length })
    expect(requests).toEqual([[undefined, undefined], [undefined, undefined], [undefined, undefined]])
    expect(asked).toBe(1)
    same(h.local('big.bin'), data)
    failures = Infinity
    expect((await h.run(single(h, 'big.bin', { exists: 'overwrite' }))).state).toBe('failed')
    same(h.local('big.bin'), data)
    expect(readdirSync(h.local())).toEqual(['big.bin'])
  })

  it('starts again when the file is replaced during the download', async () => {
    for (const times of [2, Infinity]) {
      let version = 0, current = data
      const h = start({ features: f => ({ ...f, read: async (p, o) => {
        const stream = await f.read(p, o)
        // Between the first and the last segment, and while the whole file is read.
        if (++version <= times && version !== 1) h.server.put('/big.bin', current = randomBytes(data.length), { modified: Date.UTC(2025, 0, 1) + version * 1_234_567 })
        return stream
      } }) })
      h.server.put('/big.bin', data)
      const t = await h.run(single(h))
      if (times === 2) { expect(t.state).toBe('complete'); same(h.local('big.bin'), current) } else {
        expect(t).toMatchObject({ state: 'failed', error: { message: 'The file was changed on the server while it was downloaded' } })
        expect(readdirSync(h.local())).toEqual([])
      }
    }
  })

  it('does not trust a partial file that became shorter', async () => {
    const h = start({ preferences: { 'queue.download.segments': 'false' } })
    h.server.put('/big.bin', data)
    h.server.latency = 4
    const { id } = await h.queue.add({ host: h.host(), ...single(h) })
    await until(() => h.queue.list()[0]!.transferred > 3 * MiB)
    await h.queue.stop(id)
    truncateSync(h.local('big.bin.duckpart'), MiB)
    h.server.latency = 0
    await h.queue.restart(id, 'resume')
    expect((await h.queue.wait(id)).state).toBe('complete')
    same(h.local('big.bin'), data)
  })
})

describe('symbolic links', () => {
  const link = (h: Harness, path: string, target: string) => { h.server.dir(path.slice(0, path.lastIndexOf('/')) || '/'); h.server.nodes.set(path, { type: 'symlink', data: Buffer.alloc(0), attributes: {}, target }) }
  // The memory server does not follow links; real servers do.
  const following = (h: () => Harness): HarnessOptions['features'] => f => {
    const real = (path: string): string => { for (const [p, n] of h().server.nodes) if (n.type === 'symlink' && (path === p || path.startsWith(p + '/'))) return real((n.target!.startsWith('/') ? n.target! : p.slice(0, p.lastIndexOf('/')) + '/' + n.target!) + path.slice(p.length)); return path }
    return { ...f, read: (p, o) => f.read({ ...p, path: real(p.path) }, o), list: async function* (p, o) { for await (const c of f.list({ ...p, path: real(p.path) }, o)) yield c.map(i => ({ ...i, path: `${p.path}/${i.name}` })) } }
  }

  it('recreates links into the folder, follows others, and ends in circles', async () => {
    const h: Harness = start({ features: following(() => h) })
    h.server.put('/site/real/file.txt', 'real')
    h.server.put('/outside/data.txt', 'outside')
    link(h, '/site/dir-link', 'real'); link(h, '/site/other', '/outside'); link(h, '/outside/loop', '/outside'); link(h, '/site/broken', 'nowhere'); link(h, '/site/file-out', '/outside/data.txt')
    const t = await h.run(site(h))
    expect(t).toMatchObject({ state: 'complete', files: { failed: 0, skipped: 2 } })
    expect(lstatSync(h.local('site', 'dir-link')).isSymbolicLink()).toBe(true)
    if (process.platform !== 'win32') expect(readlinkSync(h.local('site', 'dir-link'))).toBe('real')
    expect(readFileSync(h.local('site', 'dir-link', 'file.txt'), 'utf8')).toBe('real')
    expect(readdirSync(h.local('site', 'other'))).toEqual(['data.txt'])
    expect(readFileSync(h.local('site', 'file-out'), 'utf8')).toBe('outside')
    expect(existsSync(h.local('site', 'broken'))).toBe(false)
  })
})

describe('dates', () => {
  it('can leave the modification date alone', async () => {
    const h = start({ preferences: { 'queue.download.timestamp.change': 'false' } })
    h.server.put('/a.txt', 'a')
    await h.run(single(h, 'a.txt'))
    expect(Date.now() - modifiedOf(h.local('a.txt'))).toBeLessThan(60_000)
    setModified(h.local('a.txt'), 0)
  })
})
