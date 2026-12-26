import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import type { PathRef, RemoteItem, Session } from '../../src/core/contracts/index.ts'
import { joinPath } from '../../src/core/util/paths.ts'
import { bufferStream, readAll } from '../../src/core/util/streams.ts'

export interface ConformanceTarget {
  /** Returns a connected session. */
  connect(): Promise<Session>
  /** Existing, writable, empty folder (or bucket) for the tests. Default: `/`. */
  root?: string | (() => string)
  teardown?(): Promise<void>
  /** Milliseconds by which stored modification dates may differ. */
  timePrecision?: number
  /** Names that the server cannot store. */
  skipNames?: string[]
  /** Object stores: folders are placeholders, so listing a missing one may be empty instead of `not-found`. */
  virtualFolders?: boolean
}

export async function listAll(session: Session, directory: PathRef): Promise<RemoteItem[]> {
  const out: RemoteItem[] = []
  for await (const chunk of session.features.list(directory)) out.push(...chunk)
  return out
}
export const file = (path: string): PathRef => ({ path, type: 'file' })
export const folder = (path: string): PathRef => ({ path, type: 'directory' })

/** Behaviour every protocol has to provide. Optional features are tested when the session reports them. */
export function conformance(name: string, target: ConformanceTarget): void {
  describe(`${name} conformance`, () => {
    let s: Session
    let base: string
    const put = async (path: string, data: string | Buffer) => {
      const b = Buffer.from(data as string)
      return s.features.write!(file(path), bufferStream(b), { size: b.length })
    }
    const find = async (dir: string, n: string) => (await listAll(s, folder(dir))).find(i => i.name === n)
    const fresh = async (n: string) => { const p = joinPath(base, n); await s.features.mkdir!(folder(p)); return p }
    const refFor = async (path: string, type: 'file' | 'directory' = 'file'): Promise<PathRef> => s.features.stat({ path, type })
    const missing = async (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ name: 'BackendError', code: 'not-found' })

    beforeAll(async () => { s = await target.connect(); base = typeof target.root === 'function' ? target.root() : target.root ?? '/' })
    afterAll(async () => { await s?.close(); await target.teardown?.() })

    it('is connected and has an absolute home', async () => {
      expect(s.connected).toBe(true)
      expect((await s.features.home()).path).toMatch(/^\//)
    })
    it('writes, stats, lists and reads a file', async () => {
      const dir = await fresh('c-basic')
      const data = randomBytes(300_000)
      await put(joinPath(dir, 'data.bin'), data)
      const item = await s.features.stat(file(joinPath(dir, 'data.bin')))
      expect(item).toMatchObject({ path: joinPath(dir, 'data.bin'), name: 'data.bin', type: 'file' })
      expect(item.attributes.size).toBe(data.length)
      const listed = await find(dir, 'data.bin')
      expect(listed?.attributes.size).toBe(data.length)
      const read = await readAll(await s.features.read(item))
      expect(createHash('md5').update(read).digest('hex')).toBe(createHash('md5').update(data).digest('hex'))
    })
    it('reads ranges', async () => {
      const dir = await fresh('c-range')
      await put(joinPath(dir, 'r.txt'), '0123456789')
      const f = await refFor(joinPath(dir, 'r.txt'))
      const partial = await s.features.ranges?.(f) === false ? { unverified: true } : {}
      expect((await readAll(await s.features.read(f, { offset: 4, ...partial }))).toString()).toBe('456789')
      expect((await readAll(await s.features.read(f, { offset: 2, length: 3, ...partial }))).toString()).toBe('234')
    })
    it('stores empty files and overwrites', async () => {
      const dir = await fresh('c-empty')
      const p = joinPath(dir, 'e.txt')
      await put(p, '')
      expect((await s.features.stat(file(p))).attributes.size).toBe(0)
      expect((await readAll(await s.features.read(await refFor(p)))).length).toBe(0)
      await s.features.write!(await refFor(p), bufferStream('new content'), { size: 11, exists: true })
      expect((await readAll(await s.features.read(await refFor(p)))).toString()).toBe('new content')
      expect((await listAll(s, folder(dir))).length).toBe(1)
    })
    it('keeps special characters in names', async () => {
      const dir = await fresh('c names & more')
      const names = ['a b.txt', 'plus+sign.txt', 'percent%20.txt', 'ümläut é.txt', '中文文件.txt', "quote's.txt", 'semi;colon&amp=1.txt', '#hash[1].txt', '~tilde.txt', '.hidden'].filter(n => !target.skipNames?.includes(n))
      for (const n of names) await put(joinPath(dir, n), n)
      expect((await listAll(s, folder(dir))).map(i => i.name.normalize('NFC')).sort()).toEqual([...names].sort())
      for (const n of names) expect((await readAll(await s.features.read(await refFor(joinPath(dir, n))))).toString()).toBe(n)
    })
    it('reports missing files and folders', async () => {
      await missing(s.features.stat(file(joinPath(base, 'c-missing.txt'))))
      await missing(s.features.read(file(joinPath(base, 'c-missing.txt'))).then(readAll))
      if (!target.virtualFolders) await missing(listAll(s, folder(joinPath(base, 'c-missing-folder'))))
    })
    it('creates nested folders and lists an empty one', async () => {
      const dir = await fresh('c-nested')
      const inner = joinPath(dir, 'inner')
      await s.features.mkdir!(folder(inner))
      expect(await listAll(s, folder(inner))).toEqual([])
      expect(await find(dir, 'inner')).toMatchObject({ type: 'directory', path: inner })
      expect((await s.features.stat(folder(inner))).type).toBe('directory')
    })
    it('renames files', async t => {
      const { move } = s.features
      const dir = await fresh('c-move')
      const from = joinPath(dir, 'from.txt'), to = joinPath(dir, 'to.txt')
      await put(from, 'move me')
      if (!move?.supported(file(from), file(to))) return t.skip()
      const moved = await move.run(await refFor(from), file(to))
      expect(moved.path).toBe(to)
      await missing(s.features.stat(file(from)))
      expect((await readAll(await s.features.read(await refFor(to)))).toString()).toBe('move me')
      await put(from, 'second')
      await move.run(await refFor(from), await refFor(to), { overwrite: true })
      expect((await readAll(await s.features.read(await refFor(to)))).toString()).toBe('second')
    })
    it('moves folders with contents', async t => {
      const { move } = s.features
      const dir = await fresh('c-movedir')
      const from = joinPath(dir, 'a'), to = joinPath(dir, 'b')
      if (!move?.recursive || !move.supported(folder(from), folder(to))) return t.skip()
      await s.features.mkdir!(folder(from))
      await put(joinPath(from, 'x.txt'), 'x')
      await move.run(await refFor(from, 'directory'), folder(to))
      expect((await listAll(s, folder(to))).map(i => i.name)).toEqual(['x.txt'])
      expect(await find(dir, 'a')).toBeUndefined()
    })
    it('copies on the server', async t => {
      const { copy } = s.features
      const dir = await fresh('c-copy')
      const from = joinPath(dir, 'from.txt'), to = joinPath(dir, 'to.txt')
      if (!copy?.supported(file(from), file(to))) return t.skip()
      await put(from, 'copy me')
      await copy.run(await refFor(from), file(to))
      expect((await listAll(s, folder(dir))).map(i => i.name).sort()).toEqual(['from.txt', 'to.txt'])
      expect((await readAll(await s.features.read(await refFor(to)))).toString()).toBe('copy me')
    })
    it('deletes files and folders', async () => {
      const dir = await fresh('c-delete')
      const inner = joinPath(dir, 'inner')
      await s.features.mkdir!(folder(inner))
      await put(joinPath(inner, '1.txt'), '1'); await put(joinPath(inner, '2.txt'), '2')
      const deleted: string[] = []
      const del = s.features.delete!
      const targets = del.recursive ? [await refFor(inner, 'directory')] : [...await listAll(s, folder(inner)), await refFor(inner, 'directory')]
      await del.run(targets, { onDeleted: i => deleted.push(i.path) })
      expect(deleted).toContain(inner)
      expect(await listAll(s, folder(dir))).toEqual([])
    })
    it('sets permissions', async t => {
      if (!s.features.permissions) return t.skip()
      const dir = await fresh('c-chmod')
      await put(joinPath(dir, 'p.txt'), 'p')
      await s.features.permissions.set(await refFor(joinPath(dir, 'p.txt')), 0o600)
      expect((await s.features.stat(file(joinPath(dir, 'p.txt')))).attributes.mode).toBe(0o600)
    })
    it('sets modification dates', async t => {
      if (!s.features.timestamps) return t.skip()
      const dir = await fresh('c-mtime')
      await put(joinPath(dir, 't.txt'), 't')
      const modified = Date.UTC(2020, 1, 29, 12, 34, 56)
      await s.features.timestamps.set(await refFor(joinPath(dir, 't.txt')), { modified })
      expect(Math.abs((await s.features.stat(file(joinPath(dir, 't.txt')))).attributes.modified! - modified)).toBeLessThanOrEqual(target.timePrecision ?? 1000)
    })
    it('uploads in parts', async t => {
      const mp = s.features.multipart
      const dir = await fresh('c-multipart')
      const p = joinPath(dir, 'large.bin')
      if (!mp || mp.supported?.(file(p)) === false) return t.skip()
      // Without `partMultiple` a protocol promises to accept uneven parts, as encrypted vaults produce them.
      const sizes = mp.partMultiple === undefined ? [mp.minPartSize + 88, mp.minPartSize + 20, 1000] : [mp.minPartSize, mp.minPartSize, 1000]
      const data = randomBytes(sizes.reduce((a, b) => a + b))
      const upload = await mp.create(file(p), { size: data.length })
      const parts = []
      let offset = 0
      for (const [i, size] of sizes.entries()) {
        parts.push(await mp.uploadPart(upload, i + 1, bufferStream(data.subarray(offset, offset + size)), { offset, size }))
        offset += size
      }
      await mp.complete(upload, parts)
      expect(createHash('md5').update(await readAll(await s.features.read(await refFor(p)))).digest('hex')).toBe(createHash('md5').update(data).digest('hex'))
    })
    it('cancels', async () => {
      const signal = AbortSignal.abort()
      await expect(s.features.stat(file(joinPath(base, 'x')), { signal })).rejects.toMatchObject({ code: 'canceled' })
    })
  })
}
