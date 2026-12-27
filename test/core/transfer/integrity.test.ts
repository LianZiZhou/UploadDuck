import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionFeatures, WriteOptions } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { MemoryServer } from '../../support/memory.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { gradual, harness, put, remoteTree, tree, until } from './support.ts'

const MiB = 1024 * 1024
const open: Harness[] = []
const start = (o?: HarnessOptions) => { const h = harness(o); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const md5 = (data: Buffer | string | undefined) => createHash('md5').update(data ?? '').digest('hex')
const stored = (h: Harness, path: string) => h.server.nodes.get(path)?.data
const up = (h: Harness, name = 'big.bin', extra: object = {}) => ({ kind: 'upload' as const, roots: [{ remote: { path: '/' + name, type: 'file' as const }, local: h.local(name) }], ...extra })
const down = (h: Harness, name = 'big.bin', extra: object = {}) => ({ kind: 'download' as const, roots: [{ remote: { path: '/' + name, type: 'file' as const }, local: h.local(name) }], ...extra })
const oneStream = { 'queue.download.segments': 'false' }

describe('uploads of files that change', () => {
  const a = Buffer.alloc(4 * MiB, 'a'), b = Buffer.alloc(4 * MiB, 'b')
  for (const parts of [false, true]) it(`never mixes two versions of a file that is rewritten in place (${parts ? 'parts' : 'one stream'})`, async () => {
    let rewritten = false
    const rewrite = (h: Harness) => { if (!rewritten) { rewritten = true; writeFileSync(h.local('big.bin'), b); utimesSync(h.local('big.bin'), new Date(), new Date(Date.UTC(2025, 1, 1))) } }
    const h: Harness = start({ size: 1, features: f => ({ ...f, write: async (p, source, o) => {
      const chunks: Buffer[] = []
      for await (const c of source as AsyncIterable<Buffer>) { chunks.push(c); if (chunks.length === 4) rewrite(h) }
      h.server.put(p.path, Buffer.concat(chunks), { modified: o.modified! })
      return { ref: p, attributes: { size: chunks.reduce((n, c) => n + c.length, 0) } }
    } }) })
    if (parts) { h.server.multipart = { minPartSize: MiB, threshold: MiB }; let n = 0; h.server.before = op => { if (op === 'multipart-part' && ++n === 3) rewrite(h) } }
    put(h.local('big.bin'), a, Date.UTC(2024, 1, 1))
    const t = await h.run(up(h))
    expect([t.state, md5(stored(h, '/big.bin'))]).toEqual(['complete', md5(b)])
  })

  it('does not claim success for a file that never stands still, but takes the beginning of a growing one', async () => {
    for (const grows of [false, true]) {
      let n = 0
      const h: Harness = start({ features: f => ({ ...f, write: async (p, s, o) => {
        const r = await f.write!(p, s, o)
        put(h.local('log.txt'), grows ? 'line\n'.repeat(10 + ++n) : 'x'.repeat(50 - ++n), Date.UTC(2025, 1, 1 + n))
        return r
      } }) })
      put(h.local('log.txt'), grows ? 'line\n'.repeat(10) : 'x'.repeat(50), Date.UTC(2024, 1, 1))
      const t = await h.run(up(h, 'log.txt'))
      expect([grows, t.state, t.error?.message]).toEqual([grows, grows ? 'complete' : 'failed', grows ? undefined : 'The file has changed during the upload'])
      if (grows) expect(h.server.text('/log.txt')).toBe('line\n'.repeat(11))
    }
  })
})

describe('replacing the target of an upload', () => {
  it('checks a file with a temporary name before it replaces the old one', async () => {
    for (const wrong of ['size', 'checksum'] as const) {
      const h: Harness = start({ preferences: { 'queue.upload.file.temporary': 'true', 'queue.upload.checksum.calculate': 'true' }, features: f => ({ ...f, write: async (p, s, o) => { const r = await f.write!(p, s, o); return { ...r, attributes: { ...r.attributes, ...(wrong === 'size' ? { size: 1 } : { checksum: { algorithm: 'md5' as const, hash: '0'.repeat(32) } }) } } } }) })
      h.server.put('/a.txt', 'old')
      put(h.local('a.txt'), 'new')
      expect((await h.run(up(h, 'a.txt', { exists: 'overwrite' }))).error?.code).toBe(wrong === 'size' ? 'interoperability' : 'checksum-mismatch')
      expect([wrong, remoteTree(h.server)]).toEqual([wrong, { 'a.txt': 'old' }])
    }
  })

  it('does not take an old file of the same size for the result of a lost completion', async () => {
    const data = randomBytes(4 * MiB), old = randomBytes(4 * MiB)
    let tries = 0
    const h: Harness = start({ features: f => ({ ...f, multipart: f.multipart && { ...f.multipart, complete: async (u, p, o) => {
      if (++tries === 1) { h.server.uploads.clear(); throw new BackendError('connection-lost') }
      return f.multipart!.complete(u, p, o)
    } } }) })
    h.server.multipart = { minPartSize: MiB, threshold: MiB }
    h.server.put('/big.bin', old)
    put(h.local('big.bin'), data)
    const t = await h.run(up(h, 'big.bin', { exists: 'overwrite' }))
    expect([t.state, md5(stored(h, '/big.bin'))]).toEqual(['complete', md5(data)])
  })

  it('does not take an old file of the same size for the result of a lost renaming', async () => {
    let tries = 0
    const h: Harness = start({ preferences: { 'queue.upload.file.temporary': 'true' }, features: f => ({ ...f, move: { ...f.move!, run: async (s, t, o) => {
      if (++tries === 1) { h.server.nodes.delete(s.path); throw new BackendError('connection-lost') }
      return f.move!.run(s, t, o)
    } } }) })
    h.server.put('/a.txt', 'old')
    put(h.local('a.txt'), 'new')
    const t = await h.run(up(h, 'a.txt', { exists: 'overwrite' }))
    expect([t.state, h.server.text('/a.txt')]).toEqual(t.state === 'complete' ? ['complete', 'new'] : ['failed', 'old'])
  })

  it('keeps an existing file when the link that is to replace it cannot be created', async t => {
    const { symlinkSync } = await import('node:fs')
    for (const code of ['access-denied', 'unsupported'] as const) {
      const h = start({ features: f => ({ ...f, symlink: () => Promise.reject(new BackendError(code)) }) })
      put(h.local('www', 'real', 'f.txt'), 'real')
      h.server.put('/www/inner', 'old')
      try { symlinkSync(h.local('www', 'real'), h.local('www', 'inner'), 'junction') } catch { return t.skip() }
      const result = await h.run({ kind: 'upload', exists: 'overwrite', roots: [{ remote: { path: '/www', type: 'directory' }, local: h.local('www') }] })
      expect([code, result.state, h.server.text('/www/inner')]).toEqual([code, 'failed', 'old'])
    }
  })
})

describe('appending', () => {
  const data = randomBytes(5 * MiB + 77), other = randomBytes(2 * MiB)

  it('compares the existing part of an upload before it continues', async () => {
    for (const [name, existing] of [['unrelated', other], ['same start', Buffer.concat([data.subarray(0, MiB), other.subarray(MiB)])], ['same end', Buffer.concat([other.subarray(0, MiB), data.subarray(MiB, 2 * MiB)])]] as const) {
      const writes: WriteOptions[] = []
      const h = start({ features: f => ({ ...f, write: (p, s, o) => { writes.push(o); return f.write!(p, s, o) } }) })
      h.server.put('/big.bin', existing)
      put(h.local('big.bin'), data)
      expect((await h.run(up(h, 'big.bin', { exists: 'resume' }))).state).toBe('complete')
      expect([name, md5(stored(h, '/big.bin')), writes.map(w => w.append)]).toEqual([name, md5(data), [undefined]])
    }
  })

  it('starts over when the existing part cannot be compared', async () => {
    const h = start({ features: f => ({ ...f, read: () => Promise.reject(new BackendError('access-denied')) }) })
    h.server.put('/big.bin', data.subarray(0, 2 * MiB))
    put(h.local('big.bin'), data)
    expect((await h.run(up(h, 'big.bin', { exists: 'resume' }))).state).toBe('complete')
    expect(md5(stored(h, '/big.bin'))).toBe(md5(data))
  })

  it('does not continue a file that somebody else has stored in the meantime', async () => {
    for (const moment of ['between two attempts', 'between two runs'] as const) {
      let failed = false
      const h: Harness = start({ preferences: { 'connection.retry': moment === 'between two runs' ? '0' : '1' }, features: f => ({ ...f, write: async (p, s, o) => {
        if (failed) return f.write!(p, s, o)
        failed = true
        if (moment === 'between two attempts') h.server.put(p.path, other)
        else h.server.put(p.path, data.subarray(0, 2 * MiB))
        throw new BackendError('connection-lost')
      } }) })
      put(h.local('big.bin'), data)
      let t = await h.run(up(h))
      if (moment === 'between two runs') {
        h.server.put('/big.bin', other)
        await h.queue.restart(t.id, 'resume')
        t = await h.queue.wait(t.id)
      }
      expect([moment, t.state, md5(stored(h, '/big.bin'))]).toEqual([moment, 'complete', md5(data)])
    }
  })

  it('compares the existing part of a download before it continues', async () => {
    const offsets: (number | undefined)[] = []
    const h = start({ trash: true, preferences: oneStream, features: f => ({ ...f, read: (p, o) => { offsets.push(o?.offset); return f.read(p, o) } }) })
    // Without a checksum only the data itself can tell.
    h.server.put('/big.bin', data)
    put(h.local('big.bin'), other)
    const t = await h.run(down(h, 'big.bin', { exists: 'resume' }))
    expect([t.state, md5(readFileSync(h.local('big.bin')))]).toEqual(['complete', md5(data)])
    // The file that was replaced had nothing to do with the new one.
    expect(h.trashed).toHaveLength(1)
  })

  it('does not trust the end of a partial file, which a power failure leaves empty', async () => {
    for (const segments of ['false', 'true']) {
      const h = start({ preferences: { 'queue.download.segments': segments, 'queue.download.segments.threshold': '2000000', 'queue.download.segments.size': '1048576' } })
      h.server.put('/big.bin', data)
      h.server.latency = 3
      const { id } = await h.queue.add({ host: h.host(), ...down(h) })
      await until(() => h.queue.list()[0]!.transferred > 2.5 * MiB)
      await h.queue.stop(id)
      h.server.latency = 0
      const partial = h.local('big.bin.duckpart'), size = readFileSync(partial).length
      if (segments === 'true') truncateSync(partial, 100_000)
      else { const bytes = readFileSync(partial); bytes.fill(0, size - 200_000); writeFileSync(partial, bytes) }
      await h.queue.restart(id, 'resume')
      expect((await h.queue.wait(id)).state).toBe('complete')
      expect([segments, md5(readFileSync(h.local('big.bin')))]).toEqual([segments, md5(data)])
    }
  })

  it('notices a server that ignores ranges when the last segment is short', async () => {
    const short = data.subarray(0, MiB + 1000)
    const h = start({ preferences: { 'queue.download.segments.threshold': '1', 'queue.download.segments.size': '1048576' }, features: f => ({ ...f, read: (p, o) => f.read(p, o && { ...(o.length !== undefined && { length: o.length }) }) }) })
    h.server.put('/big.bin', short)
    expect((await h.run(down(h))).state).toBe('complete')
    expect(md5(readFileSync(h.local('big.bin')))).toBe(md5(short))
  })
})

describe('two transfers with the same target', () => {
  const a = randomBytes(3 * MiB), b = randomBytes(2 * MiB)

  it('downloads one after the other', async () => {
    for (const segments of ['true', 'false']) {
      const h = start({ preferences: { 'queue.download.segments': segments, 'queue.download.segments.threshold': '1000000', 'queue.download.segments.size': '1048576' } })
      h.server.put('/a/big.bin', a); h.server.put('/b/big.bin', b)
      h.server.latency = 2
      const add = (from: string) => h.queue.add({ kind: 'download', host: h.host(), exists: 'overwrite', roots: [{ remote: { path: `/${from}/big.bin`, type: 'file' }, local: h.local('big.bin') }] })
      const both = [await add('a'), await add('b')]
      const results = await Promise.all(both.map(t => h.queue.wait(t.id)))
      expect([segments, results.map(t => t.state)]).toEqual([segments, ['complete', 'complete']])
      expect([md5(a), md5(b)]).toContain(md5(readFileSync(h.local('big.bin'))))
      expect(readdirSync(h.local())).toEqual(['big.bin'])
    }
  })

  it('uploads one after the other, and applies the action to what the first one has stored', async () => {
    for (const exists of ['overwrite', 'skip'] as const) {
      const h: Harness = start({ features: (f, s) => gradual(() => h)(f, s) })
      put(h.local('a', 'big.bin'), a); put(h.local('b', 'big.bin'), b)
      const add = (from: string) => h.queue.add({ kind: 'upload', host: h.host(), exists, bandwidth: 20 * MiB, roots: [{ remote: { path: '/big.bin', type: 'file' }, local: h.local(from, 'big.bin') }] })
      const both = [await add('a'), await add('b')]
      const results = await Promise.all(both.map(t => h.queue.wait(t.id)))
      expect(results.map(t => t.state)).toEqual(['complete', 'complete'])
      const result = md5(stored(h, '/big.bin'))
      expect([md5(a), md5(b)]).toContain(result)
      expect([exists, results.reduce((n, t) => n + t.files.skipped, 0)]).toEqual([exists, exists === 'skip' ? 1 : 0])
    }
  })
})

describe('continuing a transfer', () => {
  it('transfers finished files again that have disappeared from the target', async () => {
    for (const kind of ['download', 'upload'] as const) {
      const h = start({ size: 1, prompter: { failed: async () => 'cancel' } })
      let broken = true
      for (const n of ['1', '2', '3']) if (kind === 'download') h.server.put(`/data/${n}`, n); else put(h.local('data', n), n)
      // Late enough for the other files to be complete.
      h.server.before = async (op, path) => { if (broken && path === '/data/3' && (op === 'read' || op === 'write')) { await new Promise(done => setTimeout(done, 300)); throw new BackendError('access-denied') } }
      const t = await h.run({ kind, exists: 'overwrite', roots: [{ remote: { path: '/data', type: 'directory' }, local: h.local('data') }] })
      expect(t).toMatchObject({ state: 'failed', files: { done: 2 } })
      const { rmSync } = await import('node:fs')
      if (kind === 'download') rmSync(h.local('data', '1')); else h.server.nodes.delete('/data/1')
      // Changed by the user since: that is no reason to transfer it again.
      if (kind === 'download') put(h.local('data', '2'), 'edited')
      broken = false
      await h.queue.restart(t.id, 'resume')
      expect(await h.queue.wait(t.id)).toMatchObject({ state: 'complete', files: { done: 3, total: 3 }, size: 3, transferred: 3 })
      expect([kind, kind === 'download' ? tree(h.local('data')) : remoteTree(h.server, '/data')]).toEqual([kind, { 1: '1', 2: kind === 'download' ? 'edited' : '2', 3: '3' }])
    }
  })

  it('finishes files that a crash has left incomplete, even when existing files are skipped', async () => {
    const h: Harness = start({ size: 1, features: (f, s) => gradual(() => h)(f, s) })
    h.server.put('/www/mine.txt', 'keep')
    put(h.local('www', 'mine.txt'), 'other'); put(h.local('www', 'new.txt'), 'n'.repeat(600_000))
    const image = h.root + '-image'
    const { cpSync, rmSync } = await import('node:fs')
    let nodes: MemoryServer['nodes'] | undefined
    const poll = setInterval(() => {
      const node = h.server.nodes.get('/www/new.txt')
      if (nodes || !node?.data.length) return
      cpSync(h.root, image, { recursive: true, preserveTimestamps: true })
      nodes = new Map([...h.server.nodes].map(([p, n]) => [p, { ...n, data: Buffer.from(n.data) }]))
    }, 1)
    const { id } = await h.run({ kind: 'upload', exists: 'skip', bandwidth: 2_000_000, roots: [{ remote: { path: '/www', type: 'directory' }, local: h.local('www') }] })
    clearInterval(poll)
    await h.queue.close()
    expect(nodes!.get('/www/new.txt')!.data.length).toBeLessThan(600_000)
    const server = new MemoryServer()
    server.nodes = nodes!
    rmSync(h.root, { recursive: true }); cpSync(image, h.root, { recursive: true, preserveTimestamps: true }); rmSync(image, { recursive: true })
    const again = start({ root: h.root, servers: { a: server } })
    await again.queue.load()
    await again.queue.restart(id, 'resume')
    expect(await again.queue.wait(id)).toMatchObject({ state: 'complete', files: { done: 1, skipped: 1 } })
    expect(server.text('/www/new.txt')!.length).toBe(600_000)
    expect(server.text('/www/mine.txt')).toBe('keep')
  })

  it('survives state files of another version', async () => {
    const h = start()
    h.server.put('/a', 'a')
    const { id } = await h.run(down(h, 'a'))
    await h.queue.close()
    const record = JSON.parse(readFileSync(join(h.paths.transfers, id + '.json'), 'utf8')) as Record<string, unknown>
    const { decisions: _, pending: __, uploads: ___, files: ____, ...less } = record
    writeFileSync(join(h.paths.transfers, 'less.json'), JSON.stringify({ ...less, id: 'less', state: 'stopped' }))
    writeFileSync(join(h.paths.transfers, 'odd.json'), JSON.stringify({ ...record, id: 'odd', state: 'paused', decisions: 7, pending: { a: 1 }, uploads: 'x' }))
    writeFileSync(join(h.paths.transfers, 'roots.json'), JSON.stringify({ ...record, id: 'roots', request: { kind: 'download', roots: [{}] } }))
    const again = start({ root: h.root, servers: h.servers })
    await again.queue.load()
    expect(again.queue.list().map(t => t.id).sort()).toEqual([id, 'less', 'odd'].sort())
    for (const n of ['less', 'odd']) { await again.queue.restart(n, 'resume'); expect(await again.queue.wait(n)).toMatchObject({ state: 'complete' }) }
  })

  it('ignores partial states that do not fit the file', async () => {
    const data = randomBytes(3 * MiB)
    const h = start({ preferences: { 'queue.download.segments.threshold': '1000000', 'queue.download.segments.size': '1048576' } })
    h.server.put('/big.bin', data)
    h.server.latency = 5
    const { id } = await h.queue.add({ host: h.host(), ...down(h) })
    await until(() => h.queue.list()[0]!.transferred > MiB)
    await h.queue.stop(id)
    h.server.latency = 0
    const state = h.local('big.bin.duckpart.json'), saved = JSON.parse(readFileSync(state, 'utf8')) as { done: number[] }
    writeFileSync(state, JSON.stringify({ ...saved, done: saved.done.slice(0, 1).map(() => MiB) }))
    await h.queue.restart(id, 'resume')
    expect((await h.queue.wait(id)).state).toBe('complete')
    expect(md5(readFileSync(h.local('big.bin')))).toBe(md5(data))
  })
})

describe('copies', () => {
  it('does not destroy a file that is reached under two host names', async () => {
    const server = new MemoryServer(), data = randomBytes(3 * MiB)
    const h: Harness = start({ servers: { nas: server, '192.168.1.10': server }, features: (f, s) => gradual(() => h)(f, s) })
    server.put('/a.bin', data); server.put('/small.txt', 'precious')
    for (const path of ['/a.bin', '/small.txt']) {
      const t = await h.run({ kind: 'copy', host: h.host('nas'), targetHost: h.host('192.168.1.10'), exists: 'overwrite', roots: [{ remote: { path, type: 'file' }, target: { path, type: 'file' } }] })
      expect([path, t.state]).toEqual([path, 'complete'])
    }
    expect([md5(server.nodes.get('/a.bin')!.data), server.text('/small.txt')]).toEqual([md5(data), 'precious'])
  })

  it('completes a folder that the server has copied although the answer was lost', async () => {
    for (const partly of [false, true]) {
      let lost = false
      const h: Harness = start({ features: f => ({ ...f, copy: { ...f.copy!, run: async (s, t, o) => {
        const r = await f.copy!.run(s, t, o)
        if (!lost) { lost = true; if (partly) h.server.nodes.delete('/dst/b.txt'); throw new BackendError('connection-lost') }
        return r
      } } }) })
      h.server.put('/src/a.txt', 'a'); h.server.put('/src/b.txt', 'b')
      const t = await h.run({ kind: 'copy', roots: [{ remote: { path: '/src', type: 'directory' }, target: { path: '/dst', type: 'directory' } }] })
      expect([partly, t.state, remoteTree(h.server, '/dst')]).toEqual([partly, 'complete', { 'a.txt': 'a', 'b.txt': 'b' }])
    }
  })

  it('does not mix two versions of a file that changes on the source server', async () => {
    const a = Buffer.alloc(4 * MiB, 'a'), b = Buffer.alloc(4 * MiB, 'b')
    const h = start({ size: 1, servers: { a: new MemoryServer(), b: new MemoryServer() } })
    h.servers.a!.put('/big.bin', a)
    h.servers.b!.multipart = { minPartSize: MiB, threshold: MiB }
    let n = 0
    h.servers.b!.before = op => { if (op === 'multipart-part' && ++n === 3) h.servers.a!.put('/big.bin', b, { modified: Date.UTC(2025, 1, 1) }) }
    const t = await h.run({ kind: 'copy', targetHost: h.host('b'), roots: [{ remote: { path: '/big.bin', type: 'file' }, target: { path: '/big.bin', type: 'file' } }] })
    expect([t.state, md5(h.servers.b!.nodes.get('/big.bin')?.data)]).toEqual(['complete', md5(b)])
  })
})

it('reads the size and date of a file behind a link, and notices when the end is missing', async () => {
  const text = 'behind the link'.repeat(100)
  let cut = true
  const h: Harness = start({ features: (f: SessionFeatures) => ({ ...f, read: async (p, o) => {
    const { bufferStream } = await import('../../../src/core/util/streams.ts')
    if (cut && p.path === '/data/link.txt') { cut = false; return bufferStream(Buffer.from(text.slice(0, 100))) }
    return f.read(p.path === '/data/link.txt' ? { ...p, path: '/elsewhere/real.txt' } : p, o)
  }, stat: (p, o) => p.path === '/data/link.txt' && p.type === 'file' ? f.stat({ path: '/elsewhere/real.txt', type: 'file' }, o) : f.stat(p, o) }) })
  h.server.put('/elsewhere/real.txt', text, { modified: Date.UTC(2020, 1, 1) })
  h.server.dir('/data')
  h.server.nodes.set('/data/link.txt', { type: 'symlink', data: Buffer.alloc(0), attributes: { modified: Date.UTC(2024, 1, 1) }, target: '/elsewhere/real.txt' })
  expect((await h.run({ kind: 'download', roots: [{ remote: { path: '/data', type: 'directory' }, local: h.local('data') }] })).state).toBe('complete')
  expect(readFileSync(h.local('data', 'link.txt'), 'utf8')).toBe(text)
  const { statSync } = await import('node:fs')
  expect(Math.round(statSync(h.local('data', 'link.txt')).mtimeMs)).toBe(Date.UTC(2020, 1, 1))
})
