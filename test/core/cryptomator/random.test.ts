import { describe, expect, it } from 'vitest'
import type { PathRef, Session } from '../../../src/core/contracts/index.ts'
import { createVaultService } from '../../../src/core/cryptomator/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { basename, isDescendant, joinPath } from '../../../src/core/util/paths.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { folder } from '../../support/conformance.ts'
import { altered, newVault, objectStore, PASSPHRASE, sha256 } from './support.ts'
import type { Opened } from './support.ts'

// The same with cryptofs as the peer needs Java and is not part of the repository; see fixtures/README.md.

type Entry = { type: 'file'; data: Buffer } | { type: 'directory' } | { type: 'symlink'; target: string }
type Tree = Map<string, Entry>
interface Step { name: string; after: Tree; run(session: Session): Promise<unknown> }

/** mulberry32: every failure can be repeated with its seed. */
function generator(seed: number): (n: number) => number {
  let state = seed
  return n => { state = (state + 0x6d2b79f5) >>> 0; let t = Math.imul(state ^ (state >>> 15), state | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return Math.floor(((t ^ (t >>> 14)) >>> 0) / 2 ** 32 * n) }
}
const describeTree = (tree: Tree) => [...tree].map(([p, e]) => `${e.type} ${p} ${e.type === 'file' ? sha256(e.data) : e.type === 'symlink' ? e.target : ''}`).sort()

async function observe(session: Session, path = '/vault', tree: Tree = new Map()): Promise<Tree> {
  const items = []
  for await (const chunk of session.features.list(folder(path))) items.push(...chunk)
  for (const i of items) {
    if (i.type === 'symlink') tree.set(i.path, { type: 'symlink', target: i.linkTarget! })
    else if (i.type === 'directory') { tree.set(i.path, { type: 'directory' }); await observe(session, i.path, tree) }
    else tree.set(i.path, { type: 'file', data: await readAll(await session.features.read(i)) })
  }
  return tree
}

function step(tree: Tree, random: (n: number) => number, rename: boolean): Step {
  const pick = <T>(a: T[]): T => a[random(a.length)]!
  const after: Tree = new Map(tree)
  const free = (not?: string): string => {
    const parents = ['/vault', ...[...tree].filter(([p, e]) => e.type === 'directory' && p.split('/').length < 7 && (!not || (p !== not && !isDescendant(p, not)))).map(([p]) => p)]
    return joinPath(pick(parents), pick(['a', 'ü', '中文', '-', 'x y', 'dir.c9r']) + random(1e6) + (random(3) ? '' : ' long'.repeat(40)))
  }
  const ref = (path: string): PathRef => ({ path, type: tree.get(path)!.type })
  const below = (path: string) => [...tree].filter(([p]) => p === path || isDescendant(p, path))
  const kind = tree.size < 4 ? pick(['write', 'mkdir']) : tree.size > 30 ? 'delete' : pick(['write', 'write', 'overwrite', 'mkdir', 'link', 'move', 'move', 'copy', 'delete'])
  const files = [...tree].filter(([, e]) => e.type === 'file').map(([p]) => p)
  if (kind === 'write' || (kind === 'overwrite' && files.length)) {
    const path = kind === 'write' ? free() : pick(files), size = pick([0, 1, 32767, 32768, 32769, 65536, random(100_000)]), data = Buffer.alloc(size, random(251) + 1)
    after.set(path, { type: 'file', data })
    return { name: `write ${path} ${size}`, after, run: s => s.features.write!({ path, type: 'file' }, bufferStream(data), { size }) }
  }
  if (kind === 'mkdir' || kind === 'overwrite') { const path = free(); after.set(path, { type: 'directory' }); return { name: `mkdir ${path}`, after, run: s => s.features.mkdir!(folder(path)) } }
  if (kind === 'link') { const path = free(), target = basename(pick([...tree.keys()])); after.set(path, { type: 'symlink', target }); return { name: `link ${path}`, after, run: s => s.features.symlink!({ path, type: 'symlink' }, target) } }
  const from = pick([...tree.keys()])
  if (kind === 'delete') {
    for (const [p] of below(from)) after.delete(p)
    // Children first, where the server does not remove folders with their contents.
    return { name: `delete ${from}`, after, run: s => s.features.delete!.run(s.features.delete!.recursive ? [ref(from)] : below(from).map(([p]) => ref(p)).sort((a, b) => b.path.split('/').length - a.path.split('/').length)) }
  }
  if (kind === 'move' && !rename && tree.get(from)!.type === 'file') return step(tree, random, rename)
  const to = free(from)
  for (const [p, e] of below(from)) { if (kind === 'move') after.delete(p); after.set(to + p.slice(from.length), e) }
  return { name: `${kind} ${from} -> ${to}`, after, run: s => (kind === 'move' ? s.features.move! : s.features.copy!).run(ref(from), { path: to, type: tree.get(from)!.type }) }
}

describe.each([['with renames', true], ['on an object store', false]] as const)('random operations %s', (_, rename) => {
  const open = () => newVault({ ...(!rename && { raw: (s, server) => altered(s, objectStore(server)) }) })
  const fresh = async (o: Opened) => { const service = createVaultService(); await service.unlock(o.raw, folder('/vault'), PASSPHRASE); return service.wrap(o.raw) }
  it.each([1, 2, 3])('leave exactly what they should (seed %i)', async seed => {
    const o = await open(), random = generator(seed)
    let tree: Tree = new Map()
    for (let i = 0; i < 80; i++) { const next = step(tree, random, rename); await next.run(o.session); tree = next.after }
    expect(describeTree(await observe(await fresh(o)))).toEqual(describeTree(tree))
  })
  it.each([4, 5])('lose nothing when one request fails (seed %i)', async seed => {
    const o = await open(), random = generator(seed)
    let tree: Tree = new Map()
    for (let i = 0; i < 40; i++) {
      const next = step(tree, random, rename)
      if (i % 2) { await next.run(o.session); tree = next.after; continue }
      const before = new Map([...o.server.nodes].map(([p, n]) => [p, { ...n }]))
      let left = random(12)
      o.server.before = () => { if (left-- === 0) throw new BackendError('connection-lost') }
      const failed = await next.run(o.session).then(() => false, () => true)
      o.server.before = undefined
      if (failed && next.name.startsWith('delete')) { /* Any part may be gone. */ } else {
        // Rejects when the failure has left an entry that cannot be read.
        const found = await observe(await fresh(o))
        const lines = describeTree(found)
        if (!failed) expect(lines, next.name).toEqual(describeTree(next.after))
        for (const line of describeTree(tree)) if (describeTree(next.after).includes(line)) expect(lines, next.name).toContain(line)
        if (next.name.startsWith('move')) expect([describeTree(tree), describeTree(next.after)].some(t => t.join() === lines.join()), next.name).toBe(true)
      }
      o.server.nodes = before
      o.service.lockAll(); await o.service.unlock(o.raw, folder('/vault'), PASSPHRASE)
    }
  }, 60_000)
})
