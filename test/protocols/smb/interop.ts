import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PathRef, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'

/** What a server offers beyond ordinary shares. */
export interface Extras {
  /** Path of a DFS link that leads to the folder `root` on the same server. */
  dfsLink?: string
  /**
   * Folder with snapshots of 2024-01-01 00:00:00 and 2024-01-02 00:00:00 (UTC). `changed.txt` contains `one`, then `second`
   * and now `current`; `deleted.txt` exists in both snapshots only and contains `deleted`.
   */
  snapshots?: string
}

const MiB = 1024 * 1024
const text = async (session: Session, ref: PathRef) => (await readAll(await session.features.read(ref))).toString()
const put = (session: Session, path: string, data: string | Buffer) => session.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data) })

/** Cases that depend on how an SMB server behaves, for every server that is available. `root` is an existing folder. */
export function smbInterop(open: () => Promise<Session>, root: string, extras: Extras = {}): void {
  describe('smb server behaviour', () => {
    const base = `${root}/smb-${randomBytes(4).toString('hex')}`
    const at = (path: string) => `${base}/${path}`
    let session: Session, other: Session
    beforeAll(async () => {
      [session, other] = [await open(), await open()]
      await session.features.mkdir!(folder(base))
    }, 60_000)
    afterAll(async () => {
      await session?.features.delete!.run([folder(base)])
      await Promise.all([session?.close(), other?.close()])
    }, 60_000)
    const names = async (path: string) => (await listAll(session, folder(path))).map(i => i.name).sort()
    const overwrite = { overwrite: true }

    it('replaces files and folders and leaves nothing behind', async () => {
      await session.features.mkdir!(folder(at('replace')))
      await session.features.mkdir!(folder(at('replace/dir')))
      await session.features.mkdir!(folder(at('replace/dir/sub')))
      await put(session, at('replace/dir/sub/old'), 'old')
      await put(session, at('replace/file'), 'file')
      await put(session, at('replace/new'), 'new')
      await expect(session.features.move!.run(file(at('replace/new')), file(at('replace/file')))).rejects.toMatchObject({ code: 'conflict' })
      await session.features.move!.run(file(at('replace/new')), file(at('replace/file')), overwrite)
      expect(await text(session, file(at('replace/file')))).toBe('new')
      await session.features.move!.run(file(at('replace/file')), file(at('replace/dir')), overwrite)
      expect(await text(session, file(at('replace/dir')))).toBe('new')
      expect(await names(at('replace'))).toEqual(['dir'])
    })
    it('copies files over existing ones', async () => {
      const data = randomBytes(3 * MiB + 5)
      await session.features.mkdir!(folder(at('copy')))
      await put(session, at('copy/source'), data)
      await put(session, at('copy/target'), 'old')
      await expect(session.features.copy!.run(file(at('copy/source')), file(at('copy/target')))).rejects.toMatchObject({ code: 'conflict' })
      expect(await text(session, file(at('copy/target')))).toBe('old')
      await session.features.copy!.run(file(at('copy/source')), file(at('copy/target')), overwrite)
      expect((await readAll(await session.features.read(file(at('copy/target'))))).equals(data)).toBe(true)
      expect(await names(at('copy'))).toEqual(['source', 'target'])
    })
    it('deletes nested folders at once', async () => {
      await session.features.mkdir!(folder(at('tree')))
      for (const dir of ['a', 'a/b', 'a/b/c']) {
        await session.features.mkdir!(folder(at(`tree/${dir}`)))
        await Promise.all(Array.from({ length: 20 }, (_, i) => put(session, at(`tree/${dir}/${i}`), 'x')))
      }
      await session.features.delete!.run([folder(at('tree'))])
      expect(await names(base)).not.toContain('tree')
      await expect(session.features.stat(folder(at('tree')))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('stores names that Windows does not allow', async () => {
      const list = ['a:b', 'what?', '<x>|"y"*', 'back\\slash', 'dot.', 'space ', 'tab\there', '...'].sort()
      await session.features.mkdir!(folder(at('names')))
      for (const n of list) await put(session, at(`names/${n}`), n)
      expect(await names(at('names'))).toEqual(list)
      for (const n of list) expect(await text(session, file(at(`names/${n}`)))).toBe(n)
    })
    it('keeps old and precise dates', async () => {
      for (const modified of [Date.UTC(1975, 5, 6, 7, 8, 9), Date.UTC(2024, 1, 29, 23, 59, 59, 500)]) {
        await session.features.write!(file(at('date')), bufferStream('x'), { size: 1, modified })
        expect(Math.abs((await session.features.stat(file(at('date')))).attributes.modified! - modified)).toBeLessThan(1000)
      }
    })
    it('continues an upload and refuses to do so behind the end', async () => {
      await put(session, at('append'), '0123456789')
      const append = (path: string, offset: number) => session.features.write!(file(at(path)), bufferStream('abc'), { size: 3, append: true, offset })
      await append('append', 5)
      expect(await text(session, file(at('append')))).toBe('01234abc')
      await expect(append('append', 100)).rejects.toMatchObject({ code: 'conflict', status: 'resume:8' })
      await expect(append('missing', 5)).rejects.toMatchObject({ code: 'not-found' })
      expect(await names(base)).not.toContain('missing')
    })
    it('continues interrupted uploads without gaps', async () => {
      const data = randomBytes(40 * MiB), f = file(at('interrupted'))
      const pieces = (from: number) => Readable.from((function* () { for (let i = from; i < data.length; i += MiB / 4) yield data.subarray(i, i + MiB / 4) })(), { objectMode: false })
      for (let i = 0; i < 8; i++) {
        const first = await open(), window = first.features.writeWindow!
        await first.features.delete!.run([f]).catch(() => undefined)
        const writing = first.features.write!(f, pieces(0), { size: data.length, signal: AbortSignal.timeout(10 + i * 15) }).catch((e: { code: string }) => { expect(e.code).toBe('canceled') })
        await writing
        await first.close()
        const size = await session.features.stat(f).then(x => x.attributes.size!, () => 0)
        const offset = Math.max(0, size - window)
        // Whatever the server has carried out, gaps are only allowed within the window.
        if (offset) expect((await readAll(await session.features.read(f, { length: offset }))).equals(data.subarray(0, offset))).toBe(true)
        await session.features.write!(f, pieces(offset), { size: data.length - offset, ...(offset && { append: true, offset }) })
        expect((await readAll(await session.features.read(f))).equals(data)).toBe(true)
      }
    }, 120_000)
    it('protects a locked file from others', async () => {
      const f = file(at('locked'))
      await put(session, at('locked'), 'before')
      const token = await session.features.lock!.lock(f)
      try {
        await expect(put(other, at('locked'), 'x')).rejects.toMatchObject({ code: 'locked' })
        await expect(other.features.delete!.run([f])).rejects.toMatchObject({ code: 'locked' })
        expect(await text(other, f)).toBe('before')
        await session.features.write!(f, bufferStream('after'), { size: 5, lockToken: token })
      } finally { await session.features.lock!.unlock(f, token) }
      await put(other, at('locked'), 'free')
      expect(await text(session, f)).toBe('free')
    })
    it('loses nothing when a file that is replaced is open elsewhere', async () => {
      await put(session, at('open'), randomBytes(4 * MiB))
      await put(session, at('replacement'), 'new')
      const reading = await other.features.read(file(at('open')))
      const failure = await session.features.move!.run(file(at('replacement')), file(at('open')), overwrite).then(() => undefined, (e: { code: string }) => e)
      reading.destroy()
      if (failure) expect(['locked', 'access-denied']).toContain(failure.code)
      expect((await session.features.stat(file(at('open')))).attributes.size).toBe(failure ? 4 * MiB : 3)
      expect((await names(base)).includes('replacement')).toBe(!!failure)
    })
    it('answers questions about versions and free space', async () => {
      await session.features.mkdir!(folder(at('versions')))
      await put(session, at('versions/a'), 'a')
      expect(await session.features.versioning!.versions(file(at('versions/a')))).toBeInstanceOf(Array)
      const items = []
      for await (const chunk of session.features.list(folder(at('versions')), { versions: true })) items.push(...chunk)
      expect(items.filter(i => !i.attributes.previousVersion).map(i => i.name)).toEqual(['a'])
      expect((await session.features.quota!({ path: folder(base) })).available).toBeGreaterThan(0)
    })

    it.skipIf(!extras.dfsLink)('follows a DFS link, but never deletes what it leads to', async () => {
      const link = extras.dfsLink!, through = (path: string) => link + at(path).slice(root.length)
      await put(session, through('through-dfs'), 'dfs')
      expect(await text(session, file(at('through-dfs')))).toBe('dfs')
      expect((await listAll(session, folder(link.slice(0, link.lastIndexOf('/'))))).find(i => i.path === link)?.type).toBe('directory')
      await session.features.move!.run(file(through('through-dfs')), file(through('moved')))
      await expect(session.features.delete!.run([folder(link)])).rejects.toMatchObject({ name: 'BackendError' })
      expect(await text(session, file(at('moved')))).toBe('dfs')
    })
    it.skipIf(!extras.snapshots)('offers the snapshots of the server', async () => {
      const dir = extras.snapshots!, changed = file(`${dir}/changed.txt`)
      const versions = await session.features.versioning!.versions(changed)
      expect(versions.map(v => v.versionId)).toEqual(['@GMT-2024.01.02-00.00.00', '@GMT-2024.01.01-00.00.00'])
      expect(await Promise.all(versions.map(v => text(session, v)))).toEqual(['second', 'one'])
      const items = []
      for await (const chunk of session.features.list(folder(dir), { versions: true })) items.push(...chunk)
      expect(items.filter(i => i.name === 'changed.txt')).toHaveLength(3)
      const deleted = items.find(i => i.name === 'deleted.txt')
      expect(deleted).toMatchObject({ versionId: '@GMT-2024.01.02-00.00.00', attributes: { previousVersion: true } })
      expect(await text(session, deleted!)).toBe('deleted')
      await session.features.versioning!.revert!(versions[1]!)
      expect(await text(session, changed)).toBe('one')
      await put(session, changed.path, 'current')
    })
  })
}
