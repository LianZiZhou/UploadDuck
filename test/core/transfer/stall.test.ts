import { randomBytes } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionFeatures, TransferPromptItem, TransferRequest } from '../../../src/core/contracts/index.ts'
import { MemoryServer } from '../../support/memory.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, put, remoteTree, tree, until } from './support.ts'

const open: Harness[] = []
const start = (o?: HarnessOptions) => { const h = harness(o); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const data = randomBytes(3_000_000)
/** Usually half a second at most. A busy computer needs longer, but a wait for the server would take much longer. */
const PROMPT_MS = 5000

describe('stalled servers', () => {
  const streams: Readable[] = []
  /** Sends the beginning and then nothing any more. */
  const stream = (first: Buffer): Readable => { const s = new PassThrough(); s.write(first); streams.push(s); return s }
  /** Like `stream`, but a generator, which cannot be ended while it waits. */
  const generator = (first: Buffer): Readable => { const s = Readable.from((async function* () { yield first; await new Promise(() => undefined) })(), { objectMode: false }); return s }
  const stalling = (make: (first: Buffer) => Readable) => (f: SessionFeatures): SessionFeatures => ({ ...f, read: async (p, o) => make((await f.read(p, o)).read() as Buffer ?? data.subarray(0, 100_000)) })
  const requests: Record<string, (h: Harness) => Pick<TransferRequest, 'kind' | 'roots'> & Partial<TransferRequest>> = {
    download: h => ({ kind: 'download', roots: [{ remote: { path: '/a.bin', type: 'file' }, local: h.local('a.bin') }] }),
    copy: h => ({ kind: 'copy', targetHost: h.host('b'), roots: [{ remote: { path: '/a.bin', type: 'file' }, target: { path: '/a.bin', type: 'file' } }] }),
    'copy in parts': h => { h.servers.b!.multipart = { minPartSize: 1_000_000, threshold: 1_000_000 }; return requests.copy!(h) },
  }
  for (const [name, request] of Object.entries(requests)) for (const make of [stream, generator]) {
    it(`stops a ${name} promptly (${make.name})`, async () => {
      const h = start({ servers: { a: new MemoryServer(), b: new MemoryServer() }, features: stalling(make) })
      h.server.put('/a.bin', data)
      const { id } = await h.queue.add({ host: h.host('a'), ...request(h) })
      await until(() => h.queue.list()[0]!.state === 'running')
      await new Promise(r => setTimeout(r, 100))
      const from = Date.now()
      await h.queue.stop(id)
      expect(Date.now() - from).toBeLessThan(PROMPT_MS)
      expect(h.queue.list()[0]!.state).toBe('stopped')
      expect(streams.splice(0).every(s => s.destroyed)).toBe(true)
    })
  }

  it('stops an upload whose server does not read, and one that waits for bandwidth', async () => {
    for (const bandwidth of [-1, 10]) {
      const h = start({ features: f => bandwidth > 0 ? f : { ...f, write: () => new Promise(() => undefined) } })
      put(h.local('a.bin'), data)
      const { id } = await h.queue.add({ kind: 'upload', host: h.host(), bandwidth, roots: [{ remote: { path: '/a.bin', type: 'file' }, local: h.local('a.bin') }] })
      await until(() => h.queue.list()[0]!.state === 'running')
      await new Promise(r => setTimeout(r, 100))
      const from = Date.now()
      await h.queue.stop(id)
      expect(Date.now() - from).toBeLessThan(PROMPT_MS)
    }
  })
})

describe('folders with unreadable entries', () => {
  /** Listings of `/data` contain two entries whose names cannot be decrypted. */
  const damaged = (f: SessionFeatures): SessionFeatures => ({ ...f, list: async function* (p, o) {
    yield* f.list(p, o)
    if (p.path !== '/data') return
    if (!o?.onUnreadable) { const { BackendError } = await import('../../../src/core/errors.ts'); throw new BackendError('vault-failure') }
    for (const n of [1, 2]) o.onUnreadable({ path: `/d/${n}`, reason: 'The name cannot be decrypted' })
  } })
  const roots = (h: Harness) => [{ remote: { path: '/data', type: 'directory' as const }, local: h.local('data') }]

  it('downloads the others and does not claim to be complete', async () => {
    const h = start({ features: damaged })
    h.server.put('/data/a.txt', 'a')
    expect(await h.run({ kind: 'download', roots: roots(h) })).toMatchObject({ state: 'failed', files: { done: 1, failed: 2 }, error: { code: 'vault-failure', message: 'The name cannot be decrypted' } })
    expect(tree(h.local('data'))).toEqual({ 'a.txt': 'a' })
  })

  it('does not upload files that may be the unreadable ones', async () => {
    let items: TransferPromptItem[] = []
    const h = start({ features: damaged, prompter: { sync: async (_t, describe) => { items = describe('mirror'); return { action: 'mirror', excluded: [] } } } })
    h.server.put('/data/a.txt', 'a'); put(h.local('data', 'local.txt'), 'l')
    expect(await h.run({ kind: 'sync', roots: roots(h) })).toMatchObject({ state: 'failed', files: { done: 1, failed: 2 } })
    expect(remoteTree(h.server, '/data')).toEqual({ 'a.txt': 'a' })
    expect(items.find(i => i.id === '0')!.warning).toMatch(/^2 files on the server cannot be read/)
    const up = start({ features: damaged })
    up.server.put('/data/a.txt', 'a'); put(up.local('data', 'local.txt'), 'l')
    expect(await up.run({ kind: 'upload', roots: roots(up), exists: 'overwrite' })).toMatchObject({ state: 'failed', error: { code: 'vault-failure' } })
    expect(remoteTree(up.server, '/data')).toEqual({ 'a.txt': 'a' })
  })
})
