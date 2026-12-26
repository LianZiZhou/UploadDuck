import { createHash, randomBytes } from 'node:crypto'
import { readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MultipartFeature, SessionFeatures, WriteOptions } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createHasher } from '../../../src/core/util/checksum.ts'
import { createCustomVersioning } from '../../../src/core/versioning/index.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, put, remoteTree, until } from './support.ts'

const MiB = 1024 * 1024
const open: Harness[] = []
const start = (o?: HarnessOptions) => { const h = harness(o); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const folder = (h: Harness, extra: object = {}) => ({ kind: 'upload' as const, roots: [{ remote: { path: '/www', type: 'directory' as const }, local: h.local('www') }], ...extra })
const single = (h: Harness, name = 'big.bin', extra: object = {}) => ({ kind: 'upload' as const, roots: [{ remote: { path: '/' + name, type: 'file' as const }, local: h.local(name) }], ...extra })
const md5 = (data: Buffer | undefined) => createHash('md5').update(data ?? '').digest('hex')
const stored = (h: Harness, path: string) => h.server.nodes.get(path)?.data
const uploads = (h: Harness) => { try { return readdirSync(join(h.paths.transfers, 'uploads')) } catch { return [] } }
/** Records the options of every write. */
const spying = (writes: (WriteOptions & { path: string })[], next: (f: SessionFeatures) => Partial<SessionFeatures> = () => ({})) => (f: SessionFeatures): SessionFeatures => ({ ...f, write: (p, s, o) => { writes.push({ ...o, path: p.path }); return f.write!(p, s, o) }, ...next(f) })
/** Breaks the connection after some bytes, but keeps what arrived like an FTP or SFTP server. */
const cutting = (h: () => Harness, after: number, times: number) => (f: SessionFeatures): SessionFeatures => ({ ...f, write: async (p, source, o) => {
  if (times-- <= 0) return f.write!(p, source, o)
  const chunks: Buffer[] = o.append ? [stored(h(), p.path)!.subarray(0, o.offset)] : []
  let n = 0
  for await (const c of source as AsyncIterable<Buffer>) { chunks.push(c); if ((n += c.length) >= after) break }
  h().server.put(p.path, Buffer.concat(chunks), { modified: Date.now() })
  throw new BackendError('connection-lost')
} })

describe('uploads', () => {
  it('uploads a folder with dates, content types and missing parents', async () => {
    const writes: (WriteOptions & { path: string })[] = []
    const h = start({ features: spying(writes) })
    put(h.local('www', 'index.html'), '<html>', Date.UTC(2021, 1, 2)); put(h.local('www', 'img', 'a.png'), 'png'); put(h.local('www', 'empty.txt'), '')
    const t = await h.run({ kind: 'upload', roots: [{ remote: { path: '/new/deep/www', type: 'directory' }, local: h.local('www') }] })
    expect(t).toMatchObject({ state: 'complete', size: 9, transferred: 9, files: { done: 3, total: 3 } })
    expect(remoteTree(h.server)).toEqual({ 'new/': '', 'new/deep/': '', 'new/deep/www/': '', 'new/deep/www/empty.txt': '', 'new/deep/www/img/': '', 'new/deep/www/img/a.png': 'png', 'new/deep/www/index.html': '<html>' })
    expect(h.server.nodes.get('/new/deep/www/index.html')!.attributes.modified).toBe(Date.UTC(2021, 1, 2))
    expect(writes.find(w => w.path.endsWith('.html'))).toMatchObject({ contentType: 'text/html', size: 6, exists: false })
  })

  it('sends attributes from the preferences only where the server has them', async () => {
    for (const supported of [true, false]) {
      const writes: (WriteOptions & { path: string })[] = []
      const h = start({
        preferences: { 'memory.default.storageclass': 'COLD', 'memory.default.acl': 'public-read', 'memory.default.encryption': 'aws:kms|key-1', 'memory.metadata.default': 'Cache-Control=max-age=60 author=me', 'queue.upload.permissions.default': 'true', 'queue.upload.permissions.file.default': '600' },
        features: spying(writes, () => supported ? { acl: {} as never, storageClass: {} as never, encryption: {} as never, metadata: {} as never } : {}),
      })
      put(h.local('a.unknownext'), 'x')
      await h.run(single(h, 'a.unknownext'))
      const { acl, storageClass, encryption, metadata, mode, contentType } = writes[0]!
      expect({ acl, storageClass, encryption, metadata }).toEqual(supported ? { acl: { entries: [], canned: 'public-read' }, storageClass: 'COLD', encryption: { algorithm: 'aws:kms', key: 'key-1' }, metadata: { 'Cache-Control': 'max-age=60', author: 'me' } } : {})
      expect([mode, contentType]).toEqual([0o600, undefined])
      expect(h.server.nodes.get('/a.unknownext')!.attributes.mode).toBe(0o600)
    }
  })

  it('never makes files public because of permissions; only the option for access control lists counts', async () => {
    const chosen = { 'queue.upload.permissions.default': 'true', 'queue.upload.permissions.file.default': '644' }
    for (const [preferences, expected] of [[chosen, undefined], [{ ...chosen, 'memory.default.acl': 'bucket-owner-read' }, 'bucket-owner-read'], [{}, undefined]] as [Record<string, string>, string | undefined][]) {
      const lists: unknown[] = [], writes: (WriteOptions & { path: string })[] = []
      const h = start({ preferences, features: ({ permissions: _, ...f }) => ({ ...spying(writes)(f), acl: { get: async () => ({ entries: [] }), set: async (_p, a) => { lists.push(a) }, roles: () => [], grantees: () => [] } }) })
      put(h.local('a.txt'), 'x')
      expect((await h.run(single(h, 'a.txt'))).state).toBe('complete')
      expect([lists, writes.map(w => w.acl?.canned)]).toEqual([[], [expected]])
    }
  })

  it('sets date and permissions afterwards only when the upload did not', async () => {
    for (const applies of [true, false]) {
      const operations: string[] = []
      const h = start({ features: f => applies ? f : { ...f, write: async (p, s, o) => { const { modified: _, mode: __, ...rest } = o; return f.write!(p, s, rest) } }, preferences: { 'queue.upload.permissions.default': 'true' } })
      put(h.local('a.txt'), 'x', Date.UTC(2021, 1, 2))
      h.server.before = op => { operations.push(op) }
      await h.run(single(h, 'a.txt'))
      expect(operations.filter(o => o === 'utime' || o === 'chmod')).toEqual(applies ? [] : ['utime'])
      expect(h.server.nodes.get('/a.txt')!.attributes.modified).toBe(Date.UTC(2021, 1, 2))
    }
  })

  it('lists the target folder once instead of looking up every file', async () => {
    const h = start({ size: 1 })
    for (let i = 0; i < 30; i++) { put(h.local('www', `${i}.txt`), 'new'); if (i % 2) h.server.put(`/www/${i}.txt`, 'old') }
    const operations: string[] = []
    h.server.before = op => { operations.push(op) }
    const t = await h.run(folder(h, { exists: 'skip' }))
    expect(t.files).toEqual({ done: 15, skipped: 15, failed: 0, total: 30 })
    expect(operations.filter(o => o === 'stat').length).toBeLessThan(5)
    expect(operations.filter(o => o === 'list')).toHaveLength(1)
  })

  it('uploads with a temporary name', async () => {
    const writes: (WriteOptions & { path: string })[] = []
    const h = start({ features: spying(writes), preferences: { 'queue.upload.file.temporary': 'true', 'queue.upload.file.temporary.format': "'.{0}.{1}'" } })
    h.server.put('/a.txt', 'old')
    put(h.local('a.txt'), 'new')
    let during: string | undefined
    h.server.before = (op, path) => { if (op === 'move') { expect(path).toMatch(/^\/\.a\.txt\.[0-9a-f-]{36}$/); during = h.server.text('/a.txt') } }
    expect((await h.run(single(h, 'a.txt', { exists: 'overwrite' }))).state).toBe('complete')
    expect(during).toBe('old')
    expect(remoteTree(h.server)).toEqual({ 'a.txt': 'new' })
  })

  it('keeps replaced files with the version service', async () => {
    for (const temporary of ['true', 'false']) {
      const h: Harness = start({ versioning: createCustomVersioning(() => h.preferences), preferences: { 'versioning.enable': 'true', 'queue.upload.file.temporary': temporary } })
      h.server.put('/a.txt', 'old')
      put(h.local('a.txt'), 'new')
      await h.run(single(h, 'a.txt', { exists: 'overwrite' }))
      const files = remoteTree(h.server), version = Object.keys(files).find(p => /^\.duckversions\/a-\d+\.\d+\.txt$/.test(p))!
      expect([files['a.txt'], files[version]]).toEqual(['new', 'old'])
    }
  })

  it('renames the existing file or the new one', async () => {
    for (const action of ['rename', 'rename-existing'] as const) {
      const h = start()
      h.server.put('/a.txt', 'old')
      put(h.local('a.txt'), 'new')
      await h.run(single(h, 'a.txt', { exists: action }))
      const files = remoteTree(h.server), other = Object.keys(files).find(n => n !== 'a.txt')!
      expect(other).toMatch(/^a \(.+\)\.txt$/)
      expect([files['a.txt'], files[other]]).toEqual(action === 'rename' ? ['old', 'new'] : ['new', 'old'])
    }
  })

  it('renames an existing file once, even when the answer is lost', async () => {
    let lost = false
    const h = start({ features: f => ({ ...f, move: { ...f.move!, run: async (a, b, o) => { const r = await f.move!.run(a, b, o); if (!lost) { lost = true; throw new BackendError('connection-lost') } return r } } }) })
    h.server.put('/a.txt', 'old')
    put(h.local('a.txt'), 'new')
    expect((await h.run(single(h, 'a.txt', { exists: 'rename-existing' }))).state).toBe('complete')
    expect(Object.values(remoteTree(h.server)).sort()).toEqual(['new', 'old'])
  })

  it('never touches the target when the source cannot be read', async () => {
    const operations: string[] = []
    let ready = false
    // The file disappears after it was listed.
    const h: Harness = start({ resume: false, features: f => { if (ready) rmSync(h.local('www', 'a.txt'), { force: true }); return f }, prompter: { failed: async () => 'continue' } })
    h.server.put('/www/a.txt', 'old')
    put(h.local('www', 'a.txt'), 'new'); put(h.local('www', 'b.txt'), 'b')
    h.server.before = op => { operations.push(op) }
    h.queue.onChange(t => { if (t?.state === 'running') ready = true })
    const t = await h.run(folder(h, { exists: 'overwrite' }))
    expect(t).toMatchObject({ state: 'failed', files: { done: 1, failed: 1 }, error: { code: 'local-not-found' } })
    expect(h.server.text('/www/a.txt')).toBe('old')
    expect(operations.filter(o => o === 'write')).toHaveLength(1)
  })

  it('recreates links into the folder and follows others', async t => {
    const h = start()
    put(h.local('www', 'real', 'f.txt'), 'real'); put(h.local('outside', 'o.txt'), 'outside')
    try {
      symlinkSync(h.local('www', 'real'), h.local('www', 'inner'), 'junction'); symlinkSync(h.local('outside'), h.local('www', 'out'), 'junction'); symlinkSync(h.local('outside'), h.local('outside', 'loop'), 'junction')
    } catch { return t.skip() }
    expect(await h.run(folder(h))).toMatchObject({ state: 'complete', files: { skipped: 1, failed: 0 } })
    expect(remoteTree(h.server, '/www')).toEqual({ inner: '-> real', 'out/': '', 'out/o.txt': 'outside', 'real/': '', 'real/f.txt': 'real' })
  })
})

describe('interrupted uploads', () => {
  const data = randomBytes(5 * MiB + 77)

  it('appends after a lost connection', async () => {
    const writes: (WriteOptions & { path: string })[] = []
    const h: Harness = start({ features: f => spying(writes)(cut(f)) })
    const cut = cutting(() => h, 2 * MiB, 2)
    put(h.local('big.bin'), data)
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length })
    expect(writes.map(w => [w.offset ?? 0, w.append ?? false])).toEqual([[0, false], [2 * MiB, true], [4 * MiB, true]])
    expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
    expect(uploads(h)).toEqual([])
  })

  it('starts over where the server refuses to append', async () => {
    const h: Harness = start({ features: f => { const c = cut(f); return { ...c, write: (p, s, o) => o.append ? Promise.reject(new BackendError('unsupported')) : c.write!(p, s, o) } } })
    const cut = cutting(() => h, 2 * MiB, 1)
    put(h.local('big.bin'), data)
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length })
    expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
  })

  it('continues at the offset that a vault demands', async () => {
    const offsets: unknown[] = []
    const h: Harness = start({ features: f => { const c = cut(f); return { ...c, write: (p, s, o) => {
      offsets.push(o.offset)
      return o.append && o.offset! % 32768 ? Promise.reject(new BackendError('conflict', undefined, { status: `resume:${o.offset! - o.offset! % 32768}` })) : c.write!(p, s, o)
    } } } })
    const cut = cutting(() => h, 2 * MiB, 1)
    put(h.local('big.bin'), data)
    const original = h.server.put.bind(h.server)
    h.server.put = (path, d, a) => original(path, (d as Buffer).subarray(0, 2 * MiB - 1000), a)
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length })
    expect(offsets).toEqual([undefined, 2 * MiB - 1000, 2 * MiB - 32768])
    expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
  })

  it('does not continue the previous version of a file', async () => {
    let first = true
    const h = start({ features: f => ({ ...f, write: (p, s, o) => { if (first) { first = false; return Promise.reject(new BackendError('connection-lost')) } return f.write!(p, s, o) } }) })
    h.server.put('/big.bin', randomBytes(2 * MiB))
    put(h.local('big.bin'), data)
    expect((await h.run(single(h, 'big.bin', { exists: 'overwrite' }))).state).toBe('complete')
    expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
  })

  it('continues after a restart of the program, and starts over when the local file has changed', async () => {
    for (const change of [false, true]) {
      const h: Harness = start({ features: f => ({ ...f, write: async (p, source, o) => {
        // Keeps what has arrived when the transfer is stopped.
        const chunks: Buffer[] = []
        try { for await (const c of source as AsyncIterable<Buffer>) { chunks.push(c); await new Promise(r => setTimeout(r, 5)); if (o.signal?.aborted) throw new BackendError('canceled') } } finally { h.server.put(p.path, Buffer.concat(chunks)) }
        return { ref: p, attributes: {} }
      } }) })
      put(h.local('big.bin'), data)
      const { id } = await h.queue.add({ host: h.host(), ...single(h) })
      await until(() => h.queue.list()[0]!.transferred > 2 * MiB)
      await h.queue.close()
      expect(uploads(h)).toHaveLength(1)
      const next = randomBytes(data.length)
      if (change) put(h.local('big.bin'), next, Date.UTC(2030, 1, 1))
      const writes: (WriteOptions & { path: string })[] = []
      const again = start({ root: h.root, servers: h.servers, features: spying(writes) })
      await again.queue.load()
      await again.queue.restart(id, 'resume')
      expect((await again.queue.wait(id)).state).toBe('complete')
      expect((writes[0]!.offset ?? 0) > MiB).toBe(!change)
      expect(md5(stored(h, '/big.bin'))).toBe(md5(change ? next : data))
      expect(uploads(h)).toEqual([])
    }
  })

  it('does not append a new version to the beginning of the old one', async () => {
    const a = Buffer.alloc(5 * MiB, 'a'), b = Buffer.alloc(5 * MiB, 'b')
    // Another transfer with `resume` finds the interrupted upload of a file that has changed since.
    const h: Harness = start({ features: f => cut(f), preferences: { 'connection.retry': '0' } })
    const cut = cutting(() => h, 2 * MiB, 1)
    put(h.local('big.bin'), a, Date.UTC(2024, 1, 1))
    expect((await h.run(single(h))).state).toBe('failed')
    expect([stored(h, '/big.bin')!.length, uploads(h).length]).toEqual([2 * MiB, 1])
    put(h.local('big.bin'), b, Date.UTC(2025, 1, 1))
    expect(await h.run(single(h, 'big.bin', { exists: 'resume' }))).toMatchObject({ state: 'complete', transferred: b.length })
    expect(md5(stored(h, '/big.bin'))).toBe(md5(b))

    // The file changes while the rest of it is appended.
    const offsets: (number | undefined)[] = [], shorter = b.subarray(0, 4 * MiB)
    const g: Harness = start({ features: f => ({ ...f, write: (p, s, o) => { if (offsets.push(o.offset) === 1) put(g.local('big.bin'), shorter); return f.write!(p, s, o) } }) })
    g.server.put('/big.bin', a.subarray(0, MiB))
    put(g.local('big.bin'), a)
    expect((await g.run(single(g, 'big.bin', { exists: 'resume' }))).state).toBe('complete')
    expect(offsets).toEqual([MiB, undefined])
    expect(md5(stored(g, '/big.bin'))).toBe(md5(shorter))
  })

  it('knows an incomplete file of its own in every situation', async () => {
    const a = Buffer.alloc(5 * MiB, 'a'), b = Buffer.alloc(5 * MiB, 'b')
    for (const situation of ['other source', 'small file', 'removed transfer', 'restart'] as const) {
      const small = situation === 'small file'
      const options: HarnessOptions = { preferences: { 'connection.retry': '0' } }
      const h: Harness = start({ ...options, features: f => cut(f) })
      const cut = cutting(() => h, small ? 200_000 : 2 * MiB, 1)
      put(h.local('v1', 'big.bin'), small ? a.subarray(0, 900_000) : a, Date.UTC(2024, 1, 1))
      const remote = { path: '/big.bin', type: 'file' as const }
      const { id, state } = await h.run({ kind: 'upload', roots: [{ remote, local: h.local('v1', 'big.bin') }] })
      expect([situation, state]).toEqual([situation, 'failed'])
      const left = stored(h, '/big.bin')!.length
      expect(left).toBeGreaterThan(0)
      if (situation === 'removed transfer') await h.queue.remove([id])
      const next = h.local(situation === 'other source' ? 'v2' : 'v1', 'big.bin')
      put(next, b, Date.UTC(2025, 1, 1))
      const again = situation === 'restart' ? start({ ...options, root: h.root, servers: h.servers }) : h
      expect((await again.run({ kind: 'upload', exists: 'resume', roots: [{ remote, local: next }] })).state).toBe('complete')
      expect([situation, md5(stored(h, '/big.bin'))]).toEqual([situation, md5(b)])
      expect([situation, uploads(h)]).toEqual([situation, []])
    }
  })

  it('still appends to the partial file of another program', async () => {
    const writes: (WriteOptions & { path: string })[] = []
    const h = start({ features: spying(writes) })
    h.server.put('/big.bin', data.subarray(0, 3 * MiB))
    put(h.local('big.bin'), data)
    expect((await h.run(single(h, 'big.bin', { exists: 'resume' }))).state).toBe('complete')
    expect(writes.map(w => w.offset)).toEqual([3 * MiB])
    expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
  })

  it('finds the renamed file after a lost answer', async () => {
    let lost = false
    const h = start({ preferences: { 'queue.upload.file.temporary': 'true' }, resume: false, features: f => ({ ...f, move: { ...f.move!, run: async (a, b, o) => { const r = await f.move!.run(a, b, o); if (!lost) { lost = true; throw new BackendError('connection-lost') } return r } } }) })
    put(h.local('a.txt'), 'new')
    expect((await h.run(single(h, 'a.txt'))).state).toBe('complete')
    expect(remoteTree(h.server)).toEqual({ 'a.txt': 'new' })
  })
})

describe('uploads in parts', () => {
  const data = randomBytes(10 * MiB + 5)
  const inParts = (o: HarnessOptions = {}) => { const h = start(o); h.server.multipart = { minPartSize: MiB, threshold: 2 * MiB, partMultiple: 'equal' }; put(h.local('big.bin'), data, Date.UTC(2024, 1, 1)); return h }

  it('sends parts over several connections', async () => {
    const h = inParts()
    h.server.before = async op => { if (op === 'multipart-part') await new Promise(r => setTimeout(r, 5)) }
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length })
    expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
    expect(h.pools[0]!.busiest).toBe(5)
    expect(h.server.nodes.get('/big.bin')!.attributes.modified).toBe(Date.UTC(2024, 1, 1))
    expect(uploads(h)).toEqual([])
  })

  it('repeats single parts and a completion whose answer was lost', async () => {
    let lost = false
    const failed = new Set<number>()
    const uploadPart = (f: SessionFeatures): MultipartFeature['uploadPart'] => (u, n, s, p) => {
      if (n % 3 || failed.has(n)) return f.multipart!.uploadPart(u, n, s, p)
      failed.add(n)
      return Promise.reject(new BackendError('retriable', undefined, { retryAfter: 1 }))
    }
    const h = inParts({ features: f => ({ ...f, multipart: f.multipart && { ...f.multipart, uploadPart: uploadPart(f), complete: async (u, p, o) => { const r = await f.multipart!.complete(u, p, o); if (!lost) { lost = true; throw new BackendError('connection-lost') } return r } } }) })
    expect(await h.run(single(h))).toMatchObject({ state: 'complete', transferred: data.length })
    expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
    expect([...failed].sort()).toEqual([3, 6, 9])
  })

  it('continues after a restart with the missing parts only', async () => {
    for (const list of [true, false]) {
      const features = (f: SessionFeatures): SessionFeatures => { if (list || !f.multipart) return f; const { listParts: _, pending: __, ...multipart } = f.multipart; return { ...f, multipart } }
      const h = inParts({ features })
      let parts = 0
      h.server.before = async op => { if (op === 'multipart-part') { parts++; await new Promise(r => setTimeout(r, 30)) } }
      const { id } = await h.queue.add({ host: h.host(), ...single(h) })
      await until(() => [...h.server.uploads.values()].some(u => u.parts.size >= 4))
      await h.queue.close()
      const [upload] = h.server.uploads.values(), before = upload!.parts.size
      const again = start({ root: h.root, servers: h.servers, features })
      await again.queue.load()
      parts = 0
      await again.queue.restart(id, 'resume')
      expect(await again.queue.wait(id)).toMatchObject({ state: 'complete', transferred: data.length })
      expect(parts).toBeLessThanOrEqual(11 - before + (list ? 0 : 5))
      expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
      expect(h.server.uploads.size).toBe(0)
      h.server.before = undefined
    }
  })

  it('starts over when the server has dropped the upload or the local file has changed', async () => {
    for (const reason of ['dropped', 'changed']) {
      const h = inParts()
      h.server.before = async op => { if (op === 'multipart-part') await new Promise(r => setTimeout(r, 20)) }
      const { id } = await h.queue.add({ host: h.host(), ...single(h) })
      await until(() => [...h.server.uploads.values()].some(u => u.parts.size >= 2))
      await h.queue.stop(id)
      const next = reason === 'changed' ? randomBytes(data.length) : data
      if (reason === 'dropped') h.server.uploads.clear(); else put(h.local('big.bin'), next, Date.UTC(2025, 1, 1))
      h.server.before = undefined
      await h.queue.restart(id, 'resume')
      expect((await h.queue.wait(id)).state).toBe('complete')
      expect(md5(stored(h, '/big.bin'))).toBe(md5(next))
      expect(h.server.uploads.size).toBe(0)
    }
  })

  it('continues the upload of another program only if its parts match', async () => {
    for (const matching of [true, false]) {
      const h = inParts({ features: f => ({ ...f, multipart: f.multipart && { ...f.multipart, listParts: async (u, o) => (await f.multipart!.listParts!(u, o)).map(p => ({ ...p, checksum: { algorithm: 'md5' as const, hash: md5(h.server.uploads.get(u.id)!.parts.get(p.number)) } })) } }) })
      h.server.put('/big.bin', 'short')
      h.server.uploads.set('foreign', { upload: { id: 'foreign', file: { path: '/big.bin', type: 'file' } }, modified: undefined, parts: new Map([[1, matching ? data.subarray(0, MiB) : randomBytes(MiB)]]) })
      let parts = 0
      h.server.before = op => { if (op === 'multipart-part') parts++ }
      expect((await h.run(single(h, 'big.bin', { exists: 'resume' }))).state).toBe('complete')
      expect(parts).toBe(matching ? 10 : 11)
      expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
    }
  })

  it('never combines a new file with parts of the old one that the server kept', async () => {
    // Azure cannot drop the blocks of an unfinished upload, and does not tell checksums of them.
    const h = inParts({ features: f => ({ ...f, multipart: f.multipart && { ...f.multipart, abort: () => Promise.reject(new BackendError('unsupported')) } }) })
    h.server.put('/big.bin', 'short')
    h.server.before = async op => { if (op === 'multipart-part') await new Promise(r => setTimeout(r, 20)) }
    const { id } = await h.queue.add({ host: h.host(), ...single(h, 'big.bin', { exists: 'resume' }) })
    await until(() => [...h.server.uploads.values()].some(u => u.parts.size >= 3))
    await h.queue.stop(id)
    h.server.before = undefined
    const next = randomBytes(data.length)
    put(h.local('big.bin'), next, Date.UTC(2025, 1, 1))
    await h.queue.restart(id, 'resume')
    expect((await h.queue.wait(id)).state).toBe('complete')
    expect(md5(stored(h, '/big.bin'))).toBe(md5(next))
  })

  it('obeys part size, order and support as decided by the server', async () => {
    const numbers: number[] = [], sizes: number[] = []
    const h = inParts({ features: f => ({ ...f, multipart: f.multipart && { ...f.multipart, create: async (p, o) => ({ ...await f.multipart!.create(p, o), partSize: 3 * MiB, parallel: false }), uploadPart: (u, n, s, p) => { numbers.push(n); sizes.push(p.size); return f.multipart!.uploadPart(u, n, s, p) } } }) })
    await h.run(single(h))
    expect([numbers, sizes]).toEqual([[1, 2, 3, 4], [3 * MiB, 3 * MiB, 3 * MiB, MiB + 5]])
    const other = inParts({ features: f => ({ ...f, multipart: f.multipart && { ...f.multipart, supported: () => false } }) })
    let operations = ''
    other.server.before = op => { operations += op + ' ' }
    await other.run(single(other))
    expect(operations).toContain('write')
    expect(operations).not.toContain('multipart')
  })

  it('calculates the checksum that the server needs for completion', async () => {
    const created: WriteOptions[] = []
    const h = inParts({ features: f => ({ ...f, multipart: f.multipart && { ...f.multipart, checksum: 'sha1', create: (p, o) => { created.push(o); return f.multipart!.create(p, o) } } }) })
    await h.run(single(h))
    expect(created[0]!.checksum).toEqual({ algorithm: 'sha1', hash: createHash('sha1').update(data).digest('hex') })
  })
})

describe('checksums of uploads', () => {
  const text = 'checksum me'
  const hash = (algorithm: 'sha256' | 'crc32c', data: string) => { const x = createHasher(algorithm); x.update(Buffer.from(data)); return { algorithm, hash: x.digest() } }

  it('sends the checksum in the algorithm of the server', async () => {
    const writes: (WriteOptions & { path: string })[] = []
    const h = start({ preferences: { 'queue.upload.checksum.calculate': 'true' }, features: spying(writes, () => ({ checksumAlgorithm: 'sha256' })) })
    put(h.local('a.txt'), text)
    await h.run(single(h, 'a.txt'))
    expect(writes[0]!.checksum).toEqual(hash('sha256', text))
  })

  it('compares with what the server reports, whatever the algorithm', async () => {
    for (const good of [true, false]) {
      const h = start({ preferences: { 'queue.upload.checksum.calculate': 'true' }, features: f => ({ ...f, write: async (p, s, o) => { expect(o.checksum).toBeUndefined(); const r = await f.write!(p, s, o); return { ...r, attributes: { ...r.attributes, checksum: hash('crc32c', good ? text : 'other') } } } }) })
      put(h.local('a.txt'), text)
      expect(await h.run(single(h, 'a.txt'))).toMatchObject(good ? { state: 'complete' } : { state: 'failed', error: { code: 'checksum-mismatch' } })
    }
  })

  it('does not hash unless asked to', async () => {
    const writes: (WriteOptions & { path: string })[] = []
    const h = start({ features: spying(writes, () => ({ checksumAlgorithm: 'sha256' })) })
    put(h.local('a.txt'), text)
    await h.run(single(h, 'a.txt'))
    expect(writes[0]!.checksum).toBeUndefined()
  })
})

it('starts once more when the local file changes while it is sent, and then reports it', async () => {
  for (const changes of [1, Infinity]) {
    let n = 0
    const h = start({ features: f => ({ ...f, write: async (p, s, o) => { if (n < changes) writeFileSync(h.local('a.bin'), 'x'.repeat(2 * MiB / ++n)); return f.write!(p, s, o) } }) })
    put(h.local('a.bin'), randomBytes(3 * MiB))
    const t = await h.run(single(h, 'a.bin'))
    if (changes === 1) { expect(t).toMatchObject({ state: 'complete', size: 2 * MiB, transferred: 2 * MiB }); expect(h.server.text('/a.bin') === 'x'.repeat(2 * MiB)).toBe(true) } else expect(t).toMatchObject({ state: 'failed', error: { code: 'local-io', message: 'The file has changed during the upload' } })
  }
})
