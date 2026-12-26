import { rmSync, writeFileSync } from 'node:fs'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProtocolModule, RemoteItem, SessionContext, SessionFeatures } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { BaseSession } from '../../../src/core/session/base.ts'
import { makeItem, normalizePath } from '../../../src/core/util/paths.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { memoryDescriptor } from '../../support/memory.ts'
import type { Harness } from './support.ts'
import { harness } from './support.ts'

/** `UPLOADDUCK_LARGE=100000 npx vitest run test/core/transfer/large.test.ts` measures a really large tree. */
const FILES = Number(process.env['UPLOADDUCK_LARGE'] ?? 4000)
const PER_FOLDER = 500, SIZE = 200
const content = Buffer.alloc(SIZE, 'x')

/** Generates `/tree/<n>/<m>.dat` on the fly, so that the server itself needs no memory. Stores nothing. */
class GeneratedSession extends BaseSession {
  protected async open(): Promise<void> {}
  protected async shutdown(): Promise<void> {}
  override get concurrent(): boolean { return true }
  readonly features: SessionFeatures = {
    home: async () => ({ path: '/', type: 'directory' }),
    list: async function* (directory) {
      const folders = Math.ceil(FILES / PER_FOLDER), [, root, folder] = directory.path.split('/')
      if (root !== 'tree') throw new BackendError('not-found')
      const count = folder === undefined ? folders : Math.min(PER_FOLDER, FILES - Number(folder) * PER_FOLDER)
      for (let from = 0; from < count; from += 100) {
        const chunk: RemoteItem[] = []
        for (let i = from; i < Math.min(count, from + 100); i++) chunk.push(folder === undefined ? makeItem(`/tree/${i}`, 'directory') : makeItem(`${directory.path}/${i}.dat`, 'file', { size: SIZE, modified: Date.UTC(2024, 1, 1) }))
        await new Promise(r => setImmediate(r))
        yield chunk
      }
    },
    stat: async p => { const path = normalizePath(p.path); if (path !== '/tree') throw new BackendError('not-found'); return makeItem(path, 'directory') },
    read: async () => bufferStream(content),
    write: async (p, source, o) => { let size = 0; for await (const c of source as AsyncIterable<Buffer>) size += c.length; if (size !== o.size) throw new BackendError('interoperability'); return { ref: p, attributes: { size, ...(o.modified !== undefined && { modified: o.modified }) } } },
    mkdir: async p => makeItem(p.path, 'directory'),
  }
}
const generated: ProtocolModule = { descriptors: [memoryDescriptor], resumeUpload: false, createSession: (h, d, c: SessionContext) => new GeneratedSession(h, d, c) }

setFlagsFromString('--expose_gc')
const collect = runInNewContext('gc') as () => void
const heap = () => { collect(); const m = process.memoryUsage(); return (m.heapUsed + m.external) / 1048576 }

let h: Harness | undefined
afterEach(async () => { await h?.close(); if (h) rmSync(h.root, { recursive: true, force: true }); h = undefined })

async function measure(name: string, start: (h: Harness) => Promise<{ id: string }>): Promise<number> {
  const samples: number[] = []
  let peak = 0
  const quarter = FILES / 4
  const before = heap()
  h!.queue.onChange(t => {
    h!.events.length = 0
    peak = Math.max(peak, process.memoryUsage().rss / 1048576)
    if (t && t.files.done >= quarter * (samples.length + 1) && samples.length < 3) samples.push(heap() - before)
  })
  const from = Date.now(), { id } = await start(h!), t = await h!.queue.wait(id), seconds = (Date.now() - from) / 1000
  expect(t).toMatchObject({ state: 'complete', files: { done: FILES, failed: 0 }, transferred: FILES * SIZE, size: FILES * SIZE })
  const after = heap() - before
  if (FILES > 10_000) writeFileSync(`.tmp/transfer/large-${name}.txt`, `${name}: ${FILES} files, ${seconds.toFixed(1)} s, ${Math.round(FILES / seconds)} files/s, heap growth at 25/50/75 % ${samples.map(s => s.toFixed(1)).join(' / ')} MB, afterwards ${after.toFixed(1)} MB, peak RSS ${Math.round(peak)} MB\n`)
  return Math.max(after, ...samples)
}

describe('large trees', () => {
  it(`transfers ${FILES} files with flat memory`, async () => {
    h = harness({ modules: { gen: generated }, exclusive: false })
    const host = { ...h.host('a'), hostname: 'gen' }
    const down = await measure('download', x => x.queue.add({ kind: 'download', host, roots: [{ remote: { path: '/tree', type: 'directory' }, local: x.local('tree') }] }))
    const up = await measure('upload', x => x.queue.add({ kind: 'upload', host, roots: [{ remote: { path: '/new', type: 'directory' }, local: x.local('tree') }] }))
    expect(down).toBeLessThan(40)
    expect(up).toBeLessThan(40)
  }, 1_800_000)
})
