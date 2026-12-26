import { randomBytes } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PathRef, SessionFeatures } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { gradual, harness, put, remoteTree, until } from './support.ts'

const MiB = 1024 * 1024
const open: Harness[] = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

type Operation = 'delete' | 'move' | 'abort'
interface Late {
  /** The answer to the first of these requests is lost. */
  lose: Operation
  /** After how many further requests the server carries it out. */
  after: number
  /** Files have identifiers, and requests that are on the way mean the file and not its name. */
  ids: boolean
  waiting?: { left: number; run(): void }
  done?: boolean
  /** Fails uploads for good. */
  refuse?: (path: string) => boolean
}

/** A server that carries out a request whose answer was lost some time later, in the middle of whatever is going on then. */
const late = (l: Late, h: () => Harness) => (f: SessionFeatures): SessionFeatures => {
  const { server } = h(), { nodes } = server
  const step = () => { if (l.waiting && l.waiting.left-- <= 0) { const { run } = l.waiting; delete l.waiting; run() } }
  const locate = (path: string) => { const node = nodes.get(path); return () => l.ids ? [...nodes].find(([, n]) => n === node)?.[0] : nodes.has(path) ? path : undefined }
  const lose = (operation: Operation, run: () => void): boolean => {
    if (l.lose !== operation || l.done) return false
    l.done = true; l.waiting = { left: l.after, run }
    return true
  }
  return {
    ...f,
    stat: async (p, o) => { step(); return f.stat(p, o) },
    list: async function* (p, o) { step(); yield* f.list(p, o) },
    write: async (p, source, o) => {
      step()
      // The file is there, but not complete.
      if (o.size) { const old = nodes.get(p.path); if (old && l.ids) old.data = Buffer.from('to'); else server.put(p.path, 'to') }
      const node = nodes.get(p.path)
      step()
      const before = node, result = await f.write!(p, source, o)
      // Whoever has the file open goes on writing to it, whatever it is called now.
      const written = nodes.get(p.path)!
      if (before && l.ids) { Object.assign(before, { data: written.data, attributes: written.attributes }); nodes.set(p.path, before) }
      if (l.refuse?.(p.path)) throw new BackendError('access-denied')
      return result
    },
    move: { ...f.move!, run: async (from, to, o) => {
      step()
      const source = locate(from.path)
      if (lose('move', () => { const at = source(); if (at !== undefined && at !== to.path) { nodes.set(to.path, nodes.get(at)!); nodes.delete(at) } })) throw new BackendError('connection-lost')
      const node = nodes.get(from.path), item = await f.move!.run(from, to, o)
      if (node && l.ids) nodes.set(to.path, node)
      return item
    } },
    delete: { ...f.delete!, run: async (items: PathRef[], o) => {
      step()
      const found = items.map(i => locate(i.path))
      if (lose('delete', () => { for (const at of found) { const path = at(); if (path !== undefined) nodes.delete(path) } })) throw new BackendError('connection-lost')
      return f.delete!.run(items, o)
    } },
    ...(f.multipart && { multipart: { ...f.multipart, abort: async (u, o) => { step(); if (lose('abort', () => { server.uploads.delete(u.id) })) throw new BackendError('connection-lost'); return f.multipart!.abort(u, o) } } }),
  }
}
/** The server catches up with everything. */
const finish = (l: Late) => { l.waiting?.run(); delete l.waiting }

const temporary = { 'queue.upload.file.temporary': 'true', 'connection.retry': '0' }
const moments = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15]
const request = (h: Harness, name: string, extra: object = {}) => ({ kind: 'upload' as const, host: h.host(), exists: 'overwrite' as const, roots: [{ remote: { path: '/' + name, type: 'file' as const }, local: h.local(name) }], ...extra })

describe('requests that a server carries out after their answer was lost', () => {
  for (const ids of [false, true]) for (const lose of ['delete', 'move'] as const) for (const how of ['the user repeats at once', 'the transfer is resumed'] as const) for (const size of [300, 1_300_000]) {
    it(`do not hit the next attempt: ${lose}, ${how}, ${size} bytes${ids ? ', files with identifiers' : ''}`, async () => {
      for (const after of moments) {
        let refusals = lose === 'delete' ? 1 : 0
        const l: Late = { lose, after, ids, refuse: () => refusals-- > 0 }, data = randomBytes(size)
        const h: Harness = harness({ size: 1, exclusive: false, resume: size > 1000, preferences: temporary, features: f => late(l, () => h)(f), prompter: { failed: async () => 'cancel' }, deps: {} } satisfies HarnessOptions)
        open.push(h)
        // Two files, because nobody is asked when there is only one.
        put(h.local('data', 'a.bin'), data); put(h.local('data', 'other'), 'o'); h.server.put('/data/a.bin', 'the old contents')
        const roots = [{ remote: { path: '/data', type: 'directory' as const }, local: h.local('data') }]
        // At every moment the file is the old one or the new one.
        const wrong: string[] = []
        const look = () => { const now = h.server.nodes.get('/data/a.bin')?.data; if (!now || (now.toString() !== 'the old contents' && !now.equals(data))) wrong.push(now ? `${now.length} bytes` : 'missing') }
        h.server.before = look
        let t = await h.run({ kind: 'upload', exists: 'overwrite', roots })
        for (let n = 0; t.state !== 'complete' && n < 3; n++) {
          if (how === 'the transfer is resumed') { await h.queue.restart(t.id, 'resume'); t = await h.queue.wait(t.id) } else t = await h.run({ kind: 'upload', exists: 'overwrite', roots })
        }
        look()
        finish(l)
        look()
        expect([after, t.state, wrong, h.server.nodes.get('/data/a.bin')?.data.equals(data)]).toEqual([after, 'complete', [], true])
      }
    })
  }

  for (const lose of ['delete', 'abort'] as const) it(`do not hit a new transfer of a file whose transfer was removed (${lose})`, async () => {
    for (const after of moments) for (const answer of ['lost', 'slow'] as const) {
      const l: Late = { lose, after, ids: false, done: answer === 'slow' }, data = randomBytes(3 * MiB)
      const h: Harness = harness({ exclusive: false, preferences: temporary, features: (f, s) => late(l, () => h)(lose === 'delete' ? gradual(() => h)(f, s) : f) })
      open.push(h)
      if (lose === 'abort') h.server.multipart = { minPartSize: MiB / 2, threshold: MiB }
      put(h.local('a.bin'), data); h.server.put('/a.bin', 'the old contents')
      const { id } = await h.queue.add(request(h, 'a.bin', { bandwidth: 6 * MiB }))
      await until(() => h.queue.list()[0]!.transferred > 1.6 * MiB)
      await h.queue.stop(id)
      const removed = h.queue.remove([id])
      const t = await h.run(request(h, 'a.bin', answer === 'slow' ? { bandwidth: 60 * MiB } : {}))
      await removed
      finish(l)
      expect([after, answer, t.state, t.error, h.server.nodes.get('/a.bin')?.data.equals(data)]).toEqual([after, answer, 'complete', undefined, true])
      await h.queue.close()
      expect([after, answer, Object.keys(remoteTree(h.server)), h.server.uploads.size]).toEqual([after, answer, ['a.bin'], 0])
      expect(readdirSync(join(h.paths.transfers, 'uploads'))).toEqual([])
    }
  }, 60_000)
})
