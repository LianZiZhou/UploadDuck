import { randomBytes } from 'node:crypto'
import { cpSync, readdirSync, rmSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { TransferRequest } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { MemoryServer } from '../../support/memory.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, put, remoteTree, tree } from './support.ts'

/** Large enough for segments, parts and appending; text, so that comparisons of trees show differences. */
const large = randomBytes(1_600_000).toString('hex')
const files: Record<string, string> = { 'big.bin': large, 'a.txt': 'a', 'empty': '', 'sub/b.txt': 'b', 'sub/deep/c.txt': 'c' }
const folders = { 'sub/': '', 'sub/deep/': '' }
const sorted = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a < b ? -1 : 1))

interface Scenario { name: string; options?: HarnessOptions; prepare(h: Harness): void; request(h: Harness): Pick<TransferRequest, 'kind' | 'roots'> & Partial<TransferRequest>; check(h: Harness): void }
const serve = (server: MemoryServer, root: string) => { for (const [n, d] of Object.entries(files)) server.put(root + '/' + n, d) }
const store = (h: Harness) => { for (const [n, d] of Object.entries(files)) put(h.local('data', ...n.split('/')), d, Date.UTC(2024, 3, 3)) }
const segments = { 'queue.download.segments.threshold': '2000000', 'queue.download.segments.size': '1048576' }
const complete = (actual: Record<string, string>) => {
  expect(Object.keys(sorted(actual))).toEqual(Object.keys(sorted({ ...files, ...folders })))
  for (const [n, d] of Object.entries(files)) expect(actual[n] === d, n).toBe(true)
}
const up = (h: Harness, exists?: TransferRequest['exists']) => ({ kind: 'upload' as const, roots: [{ remote: { path: '/data', type: 'directory' as const }, local: h.local('data') }], ...(exists && { exists }) })

const scenarios: Scenario[] = [
  {
    name: 'download over old files', options: { preferences: segments },
    prepare: h => { serve(h.server, '/data'); put(h.local('data', 'a.txt'), 'old text'); put(h.local('data', 'big.bin'), 'x'.repeat(large.length)) },
    request: h => ({ kind: 'download', exists: 'overwrite', roots: [{ remote: { path: '/data', type: 'directory' }, local: h.local('data') }] }), check: h => complete(tree(h.local('data'))),
  },
  {
    name: 'download with new names', options: { preferences: segments },
    prepare: h => { serve(h.server, '/data'); put(h.local('data', 'a.txt'), 'old') },
    request: h => ({ kind: 'download', exists: 'rename', roots: [{ remote: { path: '/data', type: 'directory' }, local: h.local('data') }] }),
    check: h => {
      const names = readdirSync(h.local())
      expect(names).toHaveLength(2)
      complete(tree(h.local(names.find(n => n !== 'data')!)))
      expect(tree(h.local('data'))).toEqual({ 'a.txt': 'old' })
    },
  },
  {
    name: 'upload as streams over old files', prepare: h => { store(h); h.server.put('/data/big.bin', 'y'.repeat(large.length)); h.server.put('/data/a.txt', 'old') },
    request: h => up(h, 'overwrite'), check: h => complete(remoteTree(h.server, '/data')),
  },
  {
    name: 'upload with temporary names', options: { preferences: { 'queue.upload.file.temporary': 'true' } },
    prepare: h => { store(h); h.server.put('/data/a.txt', 'old') }, request: h => up(h, 'overwrite'),
    check: h => {
      const actual = remoteTree(h.server, '/data')
      // The program cannot know whether a small file was already stored under its temporary name.
      for (const n of Object.keys(actual)) if (/-[0-9a-f-]{36}$/.test(n)) { expect(n).not.toMatch(/^big/); delete actual[n] }
      complete(actual)
    },
  },
  {
    name: 'upload in parts', prepare: h => { store(h); h.server.multipart = { minPartSize: 1_000_000, threshold: 1_000_000, partMultiple: 'equal' } },
    request: h => up(h), check: h => complete(remoteTree(h.server, '/data')),
  },
  {
    name: 'copy between servers', options: { servers: { a: new MemoryServer(), b: new MemoryServer() } }, prepare: h => serve(h.server, '/data'),
    request: h => ({ kind: 'copy', targetHost: h.host('b'), roots: [{ remote: { path: '/data', type: 'directory' }, target: { path: '/copy', type: 'directory' } }] }), check: h => complete(remoteTree(h.servers.b!, '/copy')),
  },
  {
    name: 'synchronisation',
    prepare: h => {
      for (const [i, [n, d]] of Object.entries(files).entries()) if (i % 2) h.server.put('/data/' + n, d); else put(h.local('data', ...n.split('/')), d, Date.UTC(2024, 3, 3))
    },
    request: h => ({ kind: 'sync', sync: 'mirror', roots: [{ remote: { path: '/data', type: 'directory' }, local: h.local('data') }] }),
    check: h => { complete(tree(h.local('data'))); complete(remoteTree(h.server, '/data')) },
  },
]

/** Calls `at` for every operation on any server of the harness. */
function watch(h: Harness, at: (n: number, op: string) => void | Promise<void>): void {
  let n = 0
  for (const s of Object.values(h.servers)) s.before = op => at(n++, op)
}
function clone(server: MemoryServer): MemoryServer {
  const copy = new MemoryServer()
  copy.multipart = server.multipart
  copy.nodes = new Map([...server.nodes].map(([path, n]) => [path, { ...n, attributes: { ...n.attributes } }]))
  copy.uploads = new Map([...server.uploads].map(([id, u]) => [id, { ...u, parts: new Map(u.parts) }]))
  return copy
}
const fresh = (s: Scenario): Harness => harness({ ...s.options, ...(s.options?.servers && { servers: Object.fromEntries(Object.keys(s.options.servers).map(k => [k, new MemoryServer()])) }) })

describe('interruptions', () => {
  for (const s of scenarios) {
    it(`${s.name}: stop at every operation and resume`, async () => {
      let operations = 0
      const probe = fresh(s)
      s.prepare(probe)
      watch(probe, n => { operations = n + 1 })
      expect((await probe.run(s.request(probe))).state).toBe('complete')
      s.check(probe)
      await probe.close()
      expect(operations).toBeGreaterThan(8)
      for (let stopAt = 0; stopAt < operations; stopAt++) {
        const h = fresh(s)
        s.prepare(h)
        watch(h, async n => { if (n === stopAt) { void h.queue.stopAll(); await new Promise(r => setTimeout(r, 1)) } })
        const first = await h.run(s.request(h))
        expect([stopAt, first.state === 'stopped' || first.state === 'complete']).toEqual([stopAt, true])
        expect(Object.values(h.servers).map(x => x.sessions).every(x => x === 0), `open sessions after a stop at ${stopAt}`).toBe(true)
        await h.queue.close()
        const again = harness({ ...s.options, root: h.root, servers: h.servers })
        watch(again, () => undefined)
        await again.queue.load()
        if (first.state === 'stopped') await again.queue.restart(first.id, 'resume')
        const t = await again.queue.wait(first.id)
        expect([stopAt, t.state, t.error]).toEqual([stopAt, 'complete', undefined])
        expect(t.transferred).toBe(t.size)
        s.check(again)
        await again.close()
      }
    }, 120_000)

    it(`${s.name}: temporary failures at random operations`, async () => {
      let seed = 7
      const random = () => (seed = seed * 48271 % 2147483647) / 2147483647
      for (let round = 0; round < 15; round++) {
        const h = harness({ ...s.options, preferences: { ...s.options?.preferences, 'connection.retry': '200', 'connection.retry.max': '0.01' }, ...(s.options?.servers && { servers: { a: new MemoryServer(), b: new MemoryServer() } }) })
        s.prepare(h)
        watch(h, () => { if (random() < 0.25) throw new BackendError(random() < 0.5 ? 'connection-lost' : 'retriable') })
        const t = await h.run(s.request(h))
        expect([round, t.state, t.error, h.failures]).toEqual([round, 'complete', undefined, []])
        s.check(h)
        await h.close()
      }
    }, 120_000)

    it(`${s.name}: end of the program without notice`, async () => {
      let resumed = 0
      for (const at of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 17, 20, 25, 30, 40]) {
        const h = fresh(s)
        s.prepare(h)
        // What is on the disk and on the servers at this moment is all that the next start can use.
        const image = `${h.root}-image`
        let frozen: Harness['servers'] | undefined
        watch(h, n => {
          if (n !== at) return
          cpSync(h.root, image, { recursive: true, preserveTimestamps: true })
          frozen = Object.fromEntries(Object.entries(h.servers).map(([name, server]) => [name, clone(server)]))
        })
        const { id } = await h.run(s.request(h))
        await h.close()
        if (!frozen) continue
        rmSync(h.root, { recursive: true })
        cpSync(image, h.root, { recursive: true, preserveTimestamps: true })
        rmSync(image, { recursive: true })
        const again = harness({ ...s.options, root: h.root, servers: frozen })
        await again.queue.load()
        const [loaded] = again.queue.list()
        // The very first moments may not have been saved.
        if (loaded) {
          resumed++
          expect(loaded).toMatchObject({ id, state: 'stopped' })
          await again.queue.restart(id, 'resume')
          const t = await again.queue.wait(id)
          expect([at, t.state, t.error]).toEqual([at, 'complete', undefined])
          s.check(again)
        }
        await again.close()
      }
      expect(resumed).toBeGreaterThan(2)
    }, 120_000)
  }
})
