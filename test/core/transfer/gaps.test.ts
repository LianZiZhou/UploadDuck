import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProtocolModule, Session, SessionFeatures } from '../../../src/core/contracts/index.ts'
import { createVaultService } from '../../../src/core/cryptomator/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { MemoryServer, memoryProtocol } from '../../support/memory.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, put, until } from './support.ts'

const open: Harness[] = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const BLOCK = 16_384, WINDOW = 20 * BLOCK

/** Repeatable numbers from 0 to 1. */
function numbers(seed: number): () => number { return () => (seed = seed * 48271 % 2147483647) / 2147483647 }

interface Behaviour {
  random: () => number
  /** Bytes until the connection breaks, asked for every write; Infinity never. */
  breaks(): number
  /** What happens to the data behind the position where a write continues. */
  below: 'cut' | 'keep' | 'refuse'
  interruptions: number
  /** Offsets of the writes that continue a file. */
  continued: number[]
  /** Interruptions that have left a gap in front of the end. */
  gaps: number
}
const behaviour = (o: Partial<Behaviour> = {}): Behaviour => ({ random: numbers(11), breaks: () => Infinity, below: 'cut', interruptions: 0, continued: [], gaps: 0, ...o })

/**
 * A server that carries out the blocks of an upload in any order, like SFTP servers with several threads. Between the first
 * block that is missing and the last one sent there are never more than WINDOW bytes. When the connection breaks, a random
 * part of what is on the way is still stored. Gaps read as zeros.
 */
const scattering = (b: Behaviour, servers: () => Record<string, MemoryServer>) => (f: SessionFeatures, session: Session): SessionFeatures => ({ ...f, writeWindow: WINDOW, write: async (p, source, o) => {
  const server = servers()[session.host.hostname]!, start = o.append ? o.offset! : 0
  const present = server.nodes.get(p.path)?.data ?? Buffer.alloc(0)
  if (o.append) {
    expect(start).toBeLessThanOrEqual(present.length)
    if (b.below === 'refuse' && start < present.length) throw new BackendError('conflict', 'Not below the end')
    b.continued.push(start)
  }
  const total = start + o.size!, data = Buffer.alloc(total)
  let size = o.append && b.below === 'keep' ? present.length : start
  present.copy(data, 0, 0, size)
  const waiting: { at: number; block: Buffer }[] = [], limit = b.breaks()
  const save = () => { server.put(p.path, data.subarray(0, size), { modified: o.modified !== undefined && size === total && !waiting.length ? o.modified : Date.now() }) }
  const store = () => { const [{ at, block }] = waiting.splice(Math.floor(b.random() * waiting.length), 1) as [{ at: number; block: Buffer }]; block.copy(data, at); size = Math.max(size, at + block.length) }
  save()
  let sent = start
  const iterator = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  let rest = Buffer.alloc(0)
  const fail = (code: 'connection-lost' | 'canceled') => {
    b.interruptions++
    for (let n = Math.floor(b.random() * (waiting.length + 1)); n > 0; n--) store()
    if (waiting.some(w => w.at < size)) b.gaps++
    save()
    source.destroy()
    throw new BackendError(code)
  }
  for (;;) {
    while (rest.length < BLOCK) { const next = await iterator.next().catch(() => undefined); if (!next) return fail(o.signal?.aborted ? 'canceled' : 'connection-lost'); if (next.done) break; rest = Buffer.concat([rest, next.value]) }
    if (!rest.length) break
    const block = rest.subarray(0, BLOCK)
    rest = rest.subarray(block.length)
    while (waiting.length && (b.random() < 0.4 || sent + block.length - Math.min(...waiting.map(w => w.at)) > WINDOW)) store()
    waiting.push({ at: sent, block: Buffer.from(block) })
    sent += block.length
    if (o.signal?.aborted) return fail('canceled')
    if (sent - start >= limit) return fail('connection-lost')
  }
  while (waiting.length) store()
  save()
  return { ref: { path: p.path, type: 'file' }, attributes: { ...server.nodes.get(p.path)!.attributes, size } }
} })

const start = (b: Behaviour, o: HarnessOptions = {}): Harness => { const h: Harness = harness({ features: (f, s) => scattering(b, () => h.servers)(f, s), ...o }); open.push(h); return h }
const request = (h: Harness, name: string, extra: object = {}) => ({ kind: 'upload' as const, host: h.host(), roots: [{ remote: { path: '/' + name, type: 'file' as const }, local: h.local(name) }], ...extra })
const same = (h: Harness, name: string, data: Buffer) => h.server.nodes.get('/' + name)?.data.equals(data)

describe('uploads to servers that store blocks in any order', () => {
  for (const below of ['cut', 'keep', 'refuse'] as const) it(`never leaves a gap, however often the connection breaks (${below})`, async () => {
    const random = numbers(below.length * 97), b = behaviour({ random, below, breaks: () => random() < 0.8 ? Math.ceil(random() * 1_500_000) : Infinity })
    // Each start sends as much as it can, then the user resumes, also as a new transfer without the old one.
    const h = start(b, { preferences: { 'connection.retry': '2' }, prompter: { failed: async () => 'cancel' } })
    const wrong: number[] = []
    for (let round = 0; b.interruptions < 250; round++) {
      const name = `${round}.bin`, data = randomBytes(1_100_000 + Math.floor(random() * 2_000_000))
      put(h.local(name), data)
      let t = await h.run(request(h, name))
      while (t.state !== 'complete') {
        if (random() < 0.5) { await h.queue.restart(t.id, 'resume'); t = await h.queue.wait(t.id) } else {
          await h.queue.remove([t.id])
          t = await h.run(request(h, name, { exists: 'resume' }))
        }
      }
      if (!same(h, name, data)) wrong.push(round)
      h.server.nodes.delete('/' + name)
    }
    expect(wrong).toEqual([])
    expect(b.gaps).toBeGreaterThan(80)
    // It does continue.
    if (below !== 'refuse') expect(b.continued.length).toBeGreaterThan(50)
  }, 180_000)

  it('does not take a file of the full size for complete while its record says otherwise', async () => {
    for (const exists of ['resume', 'skip', 'compare'] as const) {
      const data = randomBytes(1_600_000), b = behaviour({ breaks: () => broken ? Infinity : data.length })
      let broken = false
      const h = start(b, { preferences: { 'connection.retry': '0' }, prompter: { failed: async () => 'cancel' } })
      put(h.local('a.bin'), data, Date.UTC(2023, 1, 1))
      const { id, state } = await h.run(request(h, 'a.bin'))
      expect(state).toBe('failed')
      broken = true
      // All blocks but one in the middle of the window have arrived.
      const stored = Buffer.from(data)
      stored.fill(0, data.length - 200_000, data.length - 150_000)
      h.server.put('/a.bin', stored, { modified: Date.now() })
      await h.queue.remove([id])
      expect((await h.run(request(h, 'a.bin', { exists }))).state).toBe('complete')
      expect([exists, same(h, 'a.bin', data)]).toEqual([exists, true])
    }
  })

  it('does not download the rest of an interrupted upload, even when it is smaller than the window', async () => {
    for (const size of [150_000, 1_500_000]) {
      const data = randomBytes(size)
      let limit = 140_000
      const h = start(behaviour({ random: numbers(5), breaks: () => limit }), { preferences: { 'connection.retry': '0' }, prompter: { failed: async () => 'cancel' } })
      put(h.local('data', 'a.bin'), data, Date.UTC(2023, 1, 1))
      const roots = [{ remote: { path: '/data', type: 'directory' as const }, local: h.local('data') }]
      expect((await h.run({ kind: 'upload', roots })).state).toBe('failed')
      expect(h.server.nodes.get('/data/a.bin')!.data.length).toBeGreaterThan(0)
      limit = Infinity
      expect((await h.run({ kind: 'sync', sync: 'mirror', roots })).state).toBe('complete')
      expect([size, readFileSync(h.local('data', 'a.bin')).equals(data), h.server.nodes.get('/data/a.bin')!.data.equals(data)]).toEqual([size, true, true])
    }
  })

  it('continues a download only up to what was certainly on the disk', async () => {
    const data = randomBytes(6_000_000), offsets: (number | undefined)[] = []
    const h = harness({ preferences: { 'queue.download.segments': 'false' }, features: f => ({ ...f, read: (p, o) => { if (o?.length === undefined) offsets.push(o?.offset); return f.read(p, o) } }) })
    open.push(h)
    h.server.put('/a.bin', data)
    h.server.latency = 40
    const { id } = await h.queue.add({ kind: 'download', host: h.host(), roots: [{ remote: { path: '/a.bin', type: 'file' }, local: h.local('a.bin') }] })
    const state = h.local('a.bin.duckpart.json'), position = () => { try { return (JSON.parse(readFileSync(state, 'utf8')) as { stored: number }).stored } catch { return 0 } }
    await until(() => position() > 1_100_000, 15_000)
    const saved = position()
    await until(() => h.queue.list()[0]!.transferred > saved + 1_300_000, 15_000)
    // The power fails: the state is the last one saved, and a part of the data behind it never reached the disk.
    const record = readFileSync(state)
    await h.queue.stop(id)
    writeFileSync(state, record)
    const partial = readFileSync(h.local('a.bin.duckpart'))
    partial.fill(0, saved + 100_000, partial.length - 200_000)
    writeFileSync(h.local('a.bin.duckpart'), partial)
    h.server.latency = 0
    await h.queue.restart(id, 'resume')
    expect((await h.queue.wait(id)).state).toBe('complete')
    expect(offsets).toEqual([undefined, saved])
    expect(readFileSync(h.local('a.bin')).equals(data)).toBe(true)
  }, 40_000)

  it('gets on although the connection always breaks before a whole window was sent', async () => {
    const b = behaviour({ random: numbers(3), breaks: () => WINDOW + 3 * BLOCK }), data = randomBytes(1_400_000)
    const h = start(b, { preferences: { 'connection.retry': '1' }, prompter: { failed: async () => 'cancel' } })
    put(h.local('a.bin'), data)
    let t = await h.run(request(h, 'a.bin'))
    for (let n = 0; t.state !== 'complete' && n < 40; n++) { await h.queue.restart(t.id, 'resume'); t = await h.queue.wait(t.id) }
    expect([t.state, same(h, 'a.bin', data)]).toEqual(['complete', true])
    // Never back behind a position from which a file was continued before.
    expect(b.continued.every((at, i) => !i || at >= b.continued[i - 1]!)).toBe(true)
  })

  it('finds out when the server damages the file at the place where it was continued', async () => {
    const data = randomBytes(2_000_000)
    let limit = 1_200_000, damaged = 0
    const b = behaviour({ random: numbers(9), breaks: () => limit })
    const h: Harness = start(b, { features: (f, s) => { const g = scattering(b, () => h.servers)(f, s); return { ...g, write: async (p, source, o) => {
      limit = o.append ? Infinity : damaged ? Infinity : 1_200_000
      const r = await g.write!(p, source, o)
      // A late request of the broken connection cuts the file, and what follows is written behind the cut.
      if (o.append) { damaged++; h.server.nodes.get(p.path)!.data.fill(0, o.offset! + 50_000, o.offset! + 400_000) }
      return r
    } } } })
    put(h.local('a.bin'), data)
    const t = await h.run(request(h, 'a.bin'))
    expect([t.state, damaged, same(h, 'a.bin', data)]).toEqual(['complete', 1, true])
  })

  it('keeps the promise inside of a vault', async () => {
    const servers = { a: new MemoryServer() }, service = createVaultService(), random = numbers(21)
    let calm = true
    const b = behaviour({ random, breaks: () => !calm && random() < 0.8 ? Math.ceil(random() * 1_500_000) : Infinity }), module = memoryProtocol(servers.a)
    const plain: ProtocolModule = { ...module, createSession: (host, descriptor, context) => {
      const session = module.createSession(host, descriptor, context)
      return new Proxy(session, { get(target, key) {
        const value: unknown = Reflect.get(target, key, target)
        if (key !== 'features') return typeof value === 'function' ? value.bind(target) as unknown : value
        const scattered = scattering(b, () => servers)(target.features, target)
        // Only the contents of files; the small files of the vault itself are written at once.
        return { ...scattered, write: (p, s, o) => (o.size ?? 0) > 100_000 ? scattered.write!(p, s, o) : target.features.write!(p, s, o) } satisfies SessionFeatures
      } })
    } }
    const raw = plain.createSession(testHost(plain.descriptors[0]!, { hostname: 'a' }), plain.descriptors[0]!, createTestContext())
    await raw.connect()
    servers.a.dir('/vault')
    await service.create(raw, { path: '/vault', type: 'directory' }, 'secret')
    await raw.close()
    const h = harness({ servers, exclusive: false, preferences: { 'connection.retry': '2' }, prompter: { failed: async () => 'cancel' }, modules: { a: { ...plain, createSession: (...args) => service.wrap(plain.createSession(...args)) } } })
    open.push(h)
    calm = false
    const wrong: number[] = []
    for (let round = 0; b.interruptions < 80; round++) {
      const name = `${round}.bin`, data = randomBytes(1_100_000 + Math.floor(random() * 2_000_000)), at = { path: '/vault/' + name, type: 'file' as const }
      put(h.local(name), data)
      let t = await h.run({ kind: 'upload', roots: [{ remote: at, local: h.local(name) }] })
      while (t.state !== 'complete') { expect(t.error?.code).toBe('connection-lost'); await h.queue.restart(t.id, 'resume'); t = await h.queue.wait(t.id) }
      expect((await h.run({ kind: 'download', roots: [{ remote: at, local: h.local('back', name) }] })).error).toBeUndefined()
      if (!readFileSync(h.local('back', name)).equals(data)) wrong.push(round)
    }
    expect(wrong).toEqual([])
    expect(readdirSync(join(h.root, 'local', 'back')).length).toBeGreaterThan(10)
    expect(b.gaps).toBeGreaterThan(20)
    expect(b.continued.length).toBeGreaterThan(10)
  }, 120_000)
})
