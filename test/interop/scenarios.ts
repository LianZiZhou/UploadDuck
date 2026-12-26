import { appendFileSync, createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, Session, SessionFeatures } from '../../src/core/contracts/index.ts'
import { joinPath } from '../../src/core/util/paths.ts'
import { bufferStream, readAll } from '../../src/core/util/streams.ts'
import { conformance, file, folder, listAll } from '../support/conformance.ts'
import { DATA } from './process.ts'
import { transfers } from './queue.ts'
import { digestOf, mib, Sample } from './sample.ts'
import { create, descriptorOf, open, prepare, using } from './target.ts'
import type { Target } from './target.ts'

/** What a server cannot do. Every entry needs a reason next to it in the test. */
export interface Limits {
  /** Titles of tests that are skipped. */
  skip?: string[]
  /** Features the protocol offers, but the server refuses. */
  without?: (keyof SessionFeatures)[]
  /** Names the server cannot store, from `NAMES` or the conformance suite. */
  names?: string[]
  /** Folders are only prefixes of names. */
  virtualFolders?: boolean
  timePrecision?: number
  /** Files in the large folder. */
  many?: number
  /** Bytes of the large file. */
  large?: number
  /** Hidden options for the tests with the transfer queue. */
  preferences?: Record<string, string>
}

export const NAMES = [
  'two  spaces.txt', ' leading space.txt', 'plus+and&semi;colon.txt', '100%.txt', '%41%2F.txt', 'hash#tag.txt', 'comma,equals=at@.txt', "it's.txt",
  '[1](2){3}.txt', 'dollar$!~`^.txt', 'Zo\u00eb nfc.txt', 'Zoe\u0308 nfd.txt', 'e\u0301.txt', '\u00e9.txt', '\u65e5\u672c\u8a9e \u30d5\u30a1\u30a4\u30eb.txt', '\u{1f986}.txt', '-dash.txt', 'no-extension',
]

function limited(session: Session, without: (keyof SessionFeatures)[] = []): Session {
  if (!without.length) return session
  return new Proxy(session, {
    get(real, key) {
      if (key === 'features') return Object.fromEntries(Object.entries(real.features).filter(([name]) => !without.includes(name as keyof SessionFeatures)))
      const value: unknown = Reflect.get(real, key, real)
      return typeof value === 'function' ? value.bind(real) : value
    },
  })
}
const text = async (session: Session, ref: PathRef) => (await readAll(await session.features.read(ref))).toString()
const put = (session: Session, path: string, data: string | Buffer) => session.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data) })
/** Runs `fn` for all values with a few of them at a time. */
async function each<T>(values: T[], parallel: number, fn: (value: T, index: number) => Promise<unknown>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: parallel }, async () => { while (next < values.length) { const i = next++; await fn(values[i]!, i) } }))
}

/** The conformance suite and situations that need a real server, for one server. */
export function interop(name: string, start: () => Promise<Target>, limits: Limits = {}): void {
  describe(name, () => {
    let target: Target
    const at = (...names: string[]) => names.reduce(joinPath, target.root)
    const mkdir = async (session: Session, path: string) => { await session.features.mkdir!(folder(path)); return path }
    beforeAll(async () => { target = await start(); await using(target, s => prepare(target, s)) }, 300_000)
    afterAll(async () => { await target?.close() }, 60_000)
    beforeEach(context => { if (limits.skip?.includes(context.task.name)) context.skip() })
    if (process.env.INTEROP_REPORT) report(name)

    conformance(name, {
      connect: async () => limited((await open(target)).session, limits.without), root: () => target.root,
      ...(limits.names && { skipNames: limits.names }), ...(limits.virtualFolders && { virtualFolders: true }), ...(limits.timePrecision && { timePrecision: limits.timePrecision }),
    })

    it('asks again after a wrong password', async t => {
      const { credentials } = target
      if (credentials.password === undefined) return t.skip()
      const wrong = { ...credentials, password: 'wrong-' + credentials.password.slice(6) }
      await using(target, async (session, { context }) => {
        expect(session.connected).toBe(true)
        expect(context.prompts).toHaveLength(1)
        expect(context.prompts[0]!.reason).not.toBe('')
        expect(context.saved).toEqual([expect.objectContaining({ password: credentials.password })])
        expect(JSON.stringify(context.lines)).not.toContain(wrong.password)
      }, { credentials: wrong, answers: [credentials] })
      const { session } = await create(target, { credentials: wrong })
      await expect(session.connect()).rejects.toMatchObject({ name: 'BackendError', code: 'login-canceled' })
      expect(session.connected).toBe(false)
    }, 60_000)

    it('asks about an unknown certificate', async t => {
      if (!descriptorOf(target).secure || ['sftp', 'file'].includes(target.protocol)) return t.skip()
      await using(target, async (_session, { certificates }) => {
        expect(certificates.length).toBeGreaterThan(0)
        expect(certificates[0]!.chain[0]!.length).toBeGreaterThan(100)
      })
      const { session } = await create(target, { trust: false })
      await expect(session.connect()).rejects.toMatchObject({ code: 'certificate-rejected' })
    }, 60_000)

    it('keeps unusual names of files and folders', async () => {
      await using(target, async session => {
        const names = NAMES.filter(n => !limits.names?.includes(n))
        const dir = await mkdir(session, at('i names #1 +%25 \u00e9'))
        const problems: Record<string, string> = {}
        await each(names, session.concurrent ? 4 : 1, async n => {
          try {
            await put(session, joinPath(dir, n), n)
            const inner = await mkdir(session, joinPath(dir, 'folder ' + n))
            await put(session, joinPath(inner, n), 'inner ' + n)
          } catch (e) { problems[n] = `write: ${String(e)}` }
        })
        const listed = await listAll(session, folder(dir))
        for (const n of names) {
          if (problems[n]) continue
          try {
            const found = listed.find(i => i.name === n)
            if (!found) { problems[n] = 'not listed'; continue }
            if (await text(session, found) !== n) problems[n] = 'other contents'
            const inner = await listAll(session, listed.find(i => i.name === 'folder ' + n)!)
            if (inner.length !== 1 || await text(session, inner[0]!) !== 'inner ' + n) problems[n] = `wrong contents of the folder: ${inner.map(i => i.name).join()}`
          } catch (e) { problems[n] = `read: ${String(e)}` }
        }
        expect(problems).toEqual({})
        expect(listed.map(i => i.name).sort()).toEqual([...names, ...names.map(n => 'folder ' + n)].sort())
      })
    }, 120_000)

    it('lists a folder with many files', async () => {
      await using(target, async session => {
        const count = limits.many ?? 2500
        const dir = await mkdir(session, at('i-many'))
        const names = Array.from({ length: count }, (_, i) => `file ${String(i).padStart(5, '0')}.txt`)
        if (target.disk) {
          const local = join(target.disk, 'i-many')
          mkdirSync(local, { recursive: true })
          for (const n of names) writeFileSync(join(local, n), 'x')
        } else await each(names, session.concurrent ? 16 : 1, n => put(session, joinPath(dir, n), 'x'))
        let chunks = 0
        const listed: string[] = []
        for await (const chunk of session.features.list(folder(dir))) { chunks++; for (const item of chunk) { expect(item.attributes.size).toBe(1); listed.push(item.name) } }
        expect(chunks).toBeGreaterThan(0)
        expect(listed.sort()).toEqual(names)
      })
    }, 300_000)

    it('works with parallel sessions', async () => {
      const sample = (i: number) => new Sample(mib(3) + i, `parallel ${i}`)
      const dir = at('i-parallel')
      await using(target, session => mkdir(session, dir))
      await Promise.all(Array.from({ length: 4 }, (_, i) => using(target, async session => {
        const path = joinPath(dir, `${i}.bin`), data = sample(i)
        await session.features.write!(file(path), data.open(), { size: data.size })
        const stored = await session.features.stat(file(path))
        expect(stored.attributes.size).toBe(data.size)
        expect((await digestOf(await session.features.read(stored))).hash).toBe(data.digest())
      })))
      await using(target, async session => { expect((await listAll(session, folder(dir))).map(i => i.name).sort()).toEqual(['0.bin', '1.bin', '2.bin', '3.bin']) })
    }, 120_000)

    it('uploads uneven parts in any order and resumes the upload', async t => {
      const probe = await using(target, async session => session.features.multipart && !session.features.multipart.checksum && session.features.multipart.minPartSize)
      if (!probe) return t.skip()
      const path = at('i-parts #1.bin')
      const { upload, data, ranges, uneven } = await using(target, async session => {
        const mp = session.features.multipart!
        const uneven = mp.partMultiple === undefined
        const min = Math.max(mp.minPartSize, 1024)
        const sizes = uneven ? [min + 1, min + 70_001, min, min + 12_345, 777] : [min, min, min, min, 777]
        const data = new Sample(sizes.reduce((a, b) => a + b), 'parts')
        const ranges = sizes.map((size, i) => ({ number: i + 1, size, offset: sizes.slice(0, i).reduce((a, b) => a + b, 0) }))
        const upload = await mp.create(file(path), { size: data.size })
        const first = mp.parallel && upload.parallel !== false ? [ranges[3]!, ranges[0]!] : ranges.slice(0, 2)
        const sent = first.map(r => () => mp.uploadPart(upload, r.number, data.open(r.offset, r.size), r))
        const parts = mp.parallel && upload.parallel !== false ? await Promise.all(sent.map(s => s())) : [await sent[0]!(), await sent[1]!()]
        return { upload: structuredClone({ ...upload, parts }), data, ranges, uneven }
      })
      await using(target, async session => {
        const mp = session.features.multipart!
        const { parts, ...rest } = upload
        if (mp.pending) expect((await mp.pending(file(path))).map(u => u.id)).toContain(rest.id)
        const known = mp.listParts ? await mp.listParts(rest) : parts
        expect(known.map(p => [p.number, p.size]).sort((a, b) => a[0]! - b[0]!)).toEqual(parts.map(p => [p.number, p.size]).sort((a, b) => a[0]! - b[0]!))
        const all = [...known]
        for (const r of ranges.filter(r => !known.some(k => k.number === r.number))) all.push(await mp.uploadPart(rest, r.number, data.open(r.offset, r.size), r))
        await mp.complete(rest, all)
        const stored = await digestOf(await session.features.read(await session.features.stat(file(path))))
        expect({ ...stored, uneven }).toEqual({ hash: data.digest(), size: data.size, uneven })
      })
    }, 180_000)

    it('continues interrupted transfers of a large file', async () => {
      const data = new Sample(limits.large ?? mib(96), 'large')
      const queue = await transfers(target, { 'queue.upload.bandwidth.bytes': String(mib(60)), 'queue.download.bandwidth.bytes': String(mib(60)), ...limits.preferences })
      try {
        const source = join(queue.folder, 'large.bin'), copy = join(queue.folder, 'copy.bin')
        const remote = file(at('i large.bin'))
        await pipeline(data.open(), createWriteStream(source))
        for (const [kind, local] of [['upload', source], ['download', copy]] as const) {
          const { id } = await queue.add({ kind, roots: [{ remote, local }] })
          await queue.reached(id, data.size / 3)
          await queue.queue.stop(id)
          const stopped = queue.queue.list().find(x => x.id === id)!
          expect(stopped.state).toBe('stopped')
          expect(stopped.transferred).toBeLessThan(data.size)
          await queue.queue.restart(id, 'resume')
          const done = await queue.queue.wait(id)
          expect({ state: done.state, error: done.error }, queue.log.slice(-20).join('\n')).toEqual({ state: 'complete', error: undefined })
        }
        expect(await digestOf(createReadStream(copy))).toEqual({ hash: data.digest(), size: data.size })
      } finally { await queue.close() }
    }, 300_000)

    for (const kind of ['upload', 'download'] as const) {
      it(`survives a server restart during ${kind === 'upload' ? 'an upload' : 'a download'}`, async t => {
        if (!target.kill || !target.start) return t.skip()
        const data = new Sample(limits.large ?? mib(96), kind)
        const queue = await transfers(target, { 'connection.retry': '8', [`queue.${kind}.bandwidth.bytes`]: String(mib(50)), ...limits.preferences })
        try {
          const local = join(queue.folder, `${kind}.bin`)
          const remote = file(at(`i-restart-${kind}.bin`))
          if (kind === 'upload') await pipeline(data.open(), createWriteStream(local))
          else await using(target, session => session.features.write!(remote, data.open(), { size: data.size }))
          const { id } = await queue.add({ kind, roots: [{ remote, local }] })
          await queue.reached(id, data.size / 3)
          await target.kill()
          await new Promise(done => setTimeout(done, 500))
          await target.start()
          const done = await queue.queue.wait(id)
          expect({ state: done.state, error: done.error }, queue.log.slice(-20).join('\n')).toEqual({ state: 'complete', error: undefined })
          const stored = kind === 'download' ? await digestOf(createReadStream(local)) : await using(target, async session => digestOf(await session.features.read(await session.features.stat(remote))))
          expect(stored).toEqual({ hash: data.digest(), size: data.size })
        } finally { await queue.close() }
      }, 300_000)
    }
  })
}

/** Collects results for the table in the report. */
function report(server: string): void {
  beforeEach(context => {
    context.onTestFinished(({ task }) => {
      mkdirSync(DATA, { recursive: true })
      appendFileSync(join(DATA, 'report.jsonl'), JSON.stringify({ server, test: task.name, state: task.result?.state ?? 'skip', error: task.result?.errors?.[0]?.message?.slice(0, 1500) }) + '\n')
    })
  })
}
export const readReport = (): string => readFileSync(join(DATA, 'report.jsonl'), 'utf8')
