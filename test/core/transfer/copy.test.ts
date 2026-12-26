import { createHash, randomBytes } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { BackendError } from '../../../src/core/errors.ts'
import { MemoryServer } from '../../support/memory.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, remoteTree } from './support.ts'

const MiB = 1024 * 1024
const open: Harness[] = []
const start = (o?: HarnessOptions) => { const h = harness(o); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const two = (o: HarnessOptions = {}) => start({ servers: { a: new MemoryServer(), b: new MemoryServer() }, ...o })
const copy = (from: string, to: string, type: 'file' | 'directory' = 'directory') => ({ kind: 'copy' as const, roots: [{ remote: { path: from, type }, target: { path: to, type } }] })
const md5 = (data: Buffer | undefined) => createHash('md5').update(data ?? '').digest('hex')

describe('copies between servers', () => {
  it('streams a folder', async () => {
    const h = two()
    h.servers.a!.put('/src/a.txt', 'a'); h.servers.a!.put('/src/sub/b.txt', 'bb', { modified: Date.UTC(2022, 1, 1) }); h.servers.b!.put('/dst/a.txt', 'old')
    const t = await h.run({ ...copy('/src', '/dst'), targetHost: h.host('b'), exists: 'overwrite' })
    expect(t).toMatchObject({ state: 'complete', size: 3, transferred: 3, files: { done: 2 } })
    expect(remoteTree(h.servers.b!)).toEqual({ 'dst/': '', 'dst/a.txt': 'a', 'dst/sub/': '', 'dst/sub/b.txt': 'bb' })
    expect(h.servers.b!.nodes.get('/dst/sub/b.txt')!.attributes.modified).toBe(Date.UTC(2022, 1, 1))
    expect(h.pools).toHaveLength(2)
  })

  it('sends large files in parts', async () => {
    const h = two(), data = randomBytes(6 * MiB)
    h.servers.a!.put('/big.bin', data)
    h.servers.b!.multipart = { minPartSize: MiB, threshold: 2 * MiB }
    const operations: string[] = []
    h.servers.b!.before = op => { operations.push(op) }
    expect(await h.run({ ...copy('/big.bin', '/big.bin', 'file'), targetHost: h.host('b') })).toMatchObject({ state: 'complete', transferred: data.length })
    expect(operations.filter(o => o === 'multipart-part')).toHaveLength(6)
    expect(md5(h.servers.b!.nodes.get('/big.bin')?.data)).toBe(md5(data))
  })

  it('does not block when two transfers copy in opposite directions', async () => {
    const h = two({ size: 1 })
    for (const s of Object.values(h.servers)) { s.latency = 1; for (let i = 0; i < 10; i++) s.put(`/src/${i}`, randomBytes(70_000)) }
    const there = await h.queue.add({ ...copy('/src', '/dst'), host: h.host('a'), targetHost: h.host('b') })
    const back = await h.queue.add({ ...copy('/src', '/dst'), host: h.host('b'), targetHost: h.host('a') })
    expect([(await h.queue.wait(there.id)).state, (await h.queue.wait(back.id)).state]).toEqual(['complete', 'complete'])
  })

  it('leaves the target alone when the source cannot be read', async () => {
    const h = two()
    h.servers.a!.put('/a.txt', 'new'); h.servers.b!.put('/a.txt', 'old')
    h.servers.a!.before = op => { if (op === 'read') throw new BackendError('access-denied') }
    expect(await h.run({ ...copy('/a.txt', '/a.txt', 'file'), targetHost: h.host('b'), exists: 'overwrite' })).toMatchObject({ state: 'failed', error: { code: 'access-denied' } })
    expect(h.servers.b!.text('/a.txt')).toBe('old')
  })

  it('stores an encrypted file only after it was read completely', async () => {
    for (const damaged of [true, false]) {
      const h = two({ features: (f, s) => s.host.hostname === 'b' ? f : { ...f, ranges: async () => false, read: async (p, o) => {
        const { Readable } = await import('node:stream'), stream = await f.read(p, o)
        return Readable.from((async function* () { for await (const c of stream) yield c; if (damaged) throw new BackendError('vault-failure') })(), { objectMode: false })
      } } })
      h.servers.a!.put('/big.bin', randomBytes(3 * MiB)); h.servers.b!.multipart = { minPartSize: MiB, threshold: MiB }
      expect((await h.run({ ...copy('/big.bin', '/big.bin', 'file'), targetHost: h.host('b') })).state).toBe(damaged ? 'failed' : 'complete')
      expect([h.servers.b!.nodes.has('/big.bin'), h.servers.b!.uploads.size]).toEqual([!damaged, 0])
      expect(readdirSync(h.paths.temp)).toEqual([])
    }
  })

  it('keeps files apart that have the same name, as Google Drive allows', async () => {
    const h = two({ features: (f, s) => s.host.hostname === 'b' ? f : { ...f, list: async function* (p, o) { for await (const c of f.list(p, o)) yield c.map(i => i.type === 'file' ? { ...i, path: '/src/same.txt', name: 'same.txt', fileId: i.name } : i) }, read: (p, o) => f.read({ ...p, path: `/src/${p.fileId}` }, o) } })
    h.servers.a!.put('/src/one', '1'); h.servers.a!.put('/src/two', '2')
    const t = await h.run({ ...copy('/src', '/dst'), targetHost: h.host('b') })
    expect(t.files.done).toBe(2)
    expect(remoteTree(h.servers.b!, '/dst')).toEqual({ 'same (2).txt': '2', 'same.txt': '1' })
  })

  it('never writes outside of the target folder, whatever the names on the source server are', async () => {
    const evil: Record<string, string> = { a: '..', b: '.', c: '../../escaped.txt', d: 'x/y.txt', e: 'fine.txt' }
    const h = two({ features: (f, s) => s.host.hostname === 'b' ? f : { ...f, list: async function* (p, o) { for await (const c of f.list(p, o)) yield c.map(i => ({ ...i, name: evil[i.name] ?? i.name })) } } })
    h.servers.a!.put('/src/a/inner.txt', 'folder'); for (const n of ['b', 'c', 'd', 'e']) h.servers.a!.put('/src/' + n, n)
    h.servers.b!.put('/deep/inner.txt', 'theirs'); h.servers.b!.put('/escaped.txt', 'theirs')
    const t = await h.run({ ...copy('/src', '/deep/dst'), targetHost: h.host('b'), exists: 'overwrite' })
    expect(t).toMatchObject({ state: 'complete', files: { done: 5 } })
    const files = remoteTree(h.servers.b!)
    expect([files['deep/inner.txt'], files['escaped.txt']]).toEqual(['theirs', 'theirs'])
    expect(Object.keys(files).filter(n => !n.startsWith('deep/dst/')).sort()).toEqual(['deep/', 'deep/inner.txt', 'escaped.txt'])
    expect(Object.keys(files).some(n => n.split('/').some(part => part === '..' || part === '.'))).toBe(false)
  })

  it('keeps names apart on a server that ignores case', async () => {
    const h = two({ descriptor: { caseSensitive: false } })
    h.servers.a!.put('/src/A.txt', 'upper'); h.servers.a!.put('/src/a.txt', 'lower'); h.servers.b!.put('/dst/other', '')
    await h.run({ ...copy('/src', '/dst'), targetHost: h.host('b') })
    expect(Object.values(remoteTree(h.servers.b!, '/dst')).sort()).toEqual(['', 'lower', 'upper'])
  })
})

describe('copies on one server', () => {
  it('copies a new folder with one request', async () => {
    const h = start()
    h.server.put('/src/a.txt', 'a'); h.server.put('/src/sub/b.txt', 'b')
    const operations: string[] = []
    h.server.before = op => { operations.push(op) }
    expect((await h.run(copy('/src', '/dst'))).state).toBe('complete')
    expect(remoteTree(h.server, '/dst')).toEqual({ 'a.txt': 'a', 'sub/': '', 'sub/b.txt': 'b' })
    expect(operations.filter(o => ['copy', 'read', 'write'].includes(o))).toEqual(['copy'])
  })

  it('merges into an existing folder file by file', async () => {
    const h = start()
    h.server.put('/src/a.txt', 'a'); h.server.put('/src/b.txt', 'b'); h.server.put('/dst/a.txt', 'old')
    const t = await h.run({ ...copy('/src', '/dst'), exists: 'skip' })
    expect(t.files).toEqual({ done: 1, skipped: 1, failed: 0, total: 2 })
    expect(remoteTree(h.server, '/dst')).toEqual({ 'a.txt': 'old', 'b.txt': 'b' })
  })

  it('goes through this computer when the server cannot copy, even with one connection', async () => {
    for (const exclusive of [true, false]) {
      const h = start({ size: 1, exclusive, features: ({ copy: _, ...f }) => f })
      h.server.put('/src/a.txt', 'a'); h.server.put('/src/big', randomBytes(MiB))
      expect(await h.run(copy('/src', '/dst'))).toMatchObject({ state: 'complete', files: { done: 2 }, transferred: MiB + 1 })
      expect(md5(h.server.nodes.get('/dst/big')?.data)).toBe(md5(h.server.nodes.get('/src/big')?.data))
      expect(readdirSync(h.paths.temp)).toEqual([])
    }
  })

  it('refuses to copy a folder into itself and skips a file that would replace itself', async () => {
    const h = start()
    h.server.put('/src/a.txt', 'a')
    expect(await h.run(copy('/src', '/src/inner'))).toMatchObject({ state: 'failed', error: { code: 'conflict' } })
    expect(await h.run({ ...copy('/src', '/src'), exists: 'overwrite' })).toMatchObject({ state: 'failed', error: { code: 'conflict' } })
    const t = await h.run({ ...copy('/src/a.txt', '/src/a.txt', 'file'), exists: 'overwrite' })
    expect(t).toMatchObject({ state: 'complete', message: 'Skipped files whose source and target are the same', files: { skipped: 1, done: 0 } })
    expect(remoteTree(h.server)).toEqual({ 'src/': '', 'src/a.txt': 'a' })
  })

  it('recognises the server through another bookmark', async () => {
    const server = new MemoryServer(), h = start({ servers: { host: server, 'HOST.': server } })
    server.put('/a.txt', 'precious')
    const operations: string[] = []
    server.before = op => { operations.push(op) }
    const t = await h.run({ ...copy('/a.txt', '/a.txt', 'file'), host: h.host('host'), targetHost: { ...h.host('HOST.'), uuid: 'other', encoding: 'UTF-8' }, exists: 'overwrite' })
    expect(t.files).toMatchObject({ skipped: 1, done: 0 })
    expect(operations).not.toContain('write')
    expect(server.text('/a.txt')).toBe('precious')
  })

  it('duplicates a file next to itself when renaming is chosen', async () => {
    const h = start()
    h.server.put('/a.txt', 'a')
    expect((await h.run({ ...copy('/a.txt', '/a.txt', 'file'), exists: 'rename' })).state).toBe('complete')
    expect(Object.values(remoteTree(h.server))).toEqual(['a', 'a'])
  })
})
