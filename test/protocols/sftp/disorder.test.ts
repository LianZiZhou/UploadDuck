import type { AddressInfo } from 'node:net'
import ssh2 from 'ssh2'
import type { Connection, SFTPWrapper } from 'ssh2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import type { Session } from '../../../src/core/contracts/index.ts'
import { readAll } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { connect } from './server.ts'

const OK = 0, END_OF_FILE = 1, NO_FILE = 2, FAILURE = 4
const BLOCK = 32_768

/** Repeatable, so that a failure can be looked into. */
function randomNumbers(seed: number): () => number {
  let state = seed
  return () => { state = (state * 1_664_525 + 1_013_904_223) >>> 0; return state / 2 ** 32 }
}

/** Carries out the requests for a file in any order, like servers that work in parallel. */
describe('SFTP servers that work in parallel', () => {
  const random = randomNumbers(4711)
  const files = new Map<string, Buffer>()
  /** Highest distance between the first missing block and the end of the file that was ever seen. */
  let widest = 0
  let stuck: ((offset: number) => boolean) | undefined
  let stuckFor = 300
  let stuckFails = false
  let cutDelay = 0
  let onCut: (() => 'refused' | void) | undefined
  let onWrite: ((client: Connection, written: number) => void) | undefined
  let server: InstanceType<typeof ssh2.Server>

  function store(path: string, offset: number, data: Buffer): void {
    const old = files.get(path)!
    const size = Math.max(old.length, offset + data.length)
    const next = size === old.length ? old : Buffer.concat([old, Buffer.alloc(size - old.length)])
    data.copy(next, offset)
    files.set(path, next)
  }
  function serve(client: Connection, sftp: SFTPWrapper): void {
    const handles = new Map<string, string>()
    const waiting: (() => void)[] = []
    let next = 0, written = 0, scheduled = false, ended = false
    /** Runs a few of the waiting requests, chosen by chance. */
    const work = () => {
      scheduled = false
      for (let n = 1 + Math.floor(random() * 12); n > 0 && waiting.length; n--) waiting.splice(Math.floor(random() * waiting.length), 1)[0]!()
      if (waiting.length) schedule()
    }
    const schedule = () => { if (!scheduled) { scheduled = true; setImmediate(work) } }
    const later = (run: () => void) => { waiting.push(run); schedule() }
    /** The channel ends before the connection does; ssh2 rejects answers from then on. */
    const answer = (run: () => void) => { if (!ended) try { run() } catch (e) { if ((e as Error).message !== 'Not connected') throw e } }
    client.on('close', () => {
      ended = true
      // What has arrived is carried out in part.
      for (const run of waiting.splice(0)) if (random() < 0.5) run()
    })
    const path = (handle: Buffer) => handles.get(handle.toString())
    const attributes = (name: string) => ({ mode: 0o100644, uid: 0, gid: 0, size: files.get(name)!.length, atime: 0, mtime: 0 })
    sftp.on('REALPATH', id => sftp.name(id, [{ filename: '/', longname: '/', attrs: {} as never }]))
    sftp.on('OPEN', (id, name, flags) => {
      if (!files.has(name) || flags & 0x10) files.set(name, Buffer.alloc(0))
      const handle = String(next++)
      handles.set(handle, name)
      sftp.handle(id, Buffer.from(handle))
    })
    for (const event of ['STAT', 'LSTAT'] as const) sftp.on(event, (id: number, name: string) => files.has(name) ? sftp.attrs(id, attributes(name)) : sftp.status(id, NO_FILE))
    sftp.on('WRITE', (id, handle, offset, data) => {
      const copy = Buffer.from(data)
      const run = () => {
        const name = path(handle)
        if (name === undefined) return answer(() => sftp.status(id, FAILURE))
        store(name, offset, copy)
        answer(() => sftp.status(id, OK))
      }
      if (stuck?.(offset)) {
        const late = stuckFails ? () => answer(() => sftp.status(id, FAILURE)) : run
        return void setTimeout(() => later(late), stuckFor)
      }
      later(run)
      onWrite?.(client, written += data.length)
    })
    sftp.on('READ', (id, handle, offset, length) => later(() => answer(() => {
      const name = path(handle), data = name === undefined ? undefined : files.get(name)!.subarray(offset, offset + length)
      if (data?.length) sftp.data(id, data)
      else sftp.status(id, data ? END_OF_FILE : FAILURE)
    })))
    sftp.on('FSTAT', (id, handle) => later(() => answer(() => { const name = path(handle); if (name === undefined) sftp.status(id, FAILURE); else sftp.attrs(id, attributes(name)) })))
    sftp.on('FSETSTAT', (id, handle, { size }) => {
      // The file is open already when the work begins, so that closing the handle does not stop it.
      const name = path(handle)
      setTimeout(later, size === undefined ? 0 : cutDelay, () => {
        if (size !== undefined && onCut?.() === 'refused') return answer(() => sftp.status(id, FAILURE))
        if (name !== undefined && size !== undefined) { const old = files.get(name)!; files.set(name, size <= old.length ? Buffer.from(old.subarray(0, size)) : Buffer.concat([old, Buffer.alloc(size - old.length)])) }
        answer(() => sftp.status(id, name === undefined ? FAILURE : OK))
      })
    })
    sftp.on('CLOSE', (id, handle) => later(() => { handles.delete(handle.toString()); answer(() => sftp.status(id, OK)) }))
  }
  beforeAll(async () => {
    server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, client => {
      client.on('error', () => {}).on('authentication', c => c.accept())
      client.on('session', accept => { accept().on('sftp', open => serve(client, open())) })
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  })
  afterAll(() => new Promise<void>(r => server.close(() => r())))
  const open = async (): Promise<Session> => (await connect((server.address() as AddressInfo).port, undefined, { options: { 'ssh.shell.enable': 'false' } })).session

  /** No block looks like another one, nor like a gap. */
  const sample = (size: number, seed: number) => { const data = Buffer.alloc(size, 0xaa); for (let i = 0; i + 8 <= size; i += 512) { data.writeUInt32BE(seed + 1, i); data.writeUInt32BE(i + 1, i + 4) } return data }
  const source = (data: Buffer, start = 0) => Readable.from((function* () { for (let i = start; i < data.length; i += 50_000) yield data.subarray(i, i + 50_000) })(), { objectMode: false })
  const firstDifference = (a: Buffer, b: Buffer) => { const n = Math.min(a.length, b.length); if (a.subarray(0, n).equals(b.subarray(0, n))) return -1; let i = 0; while (a[i] === b[i]) i++; return i }
  /** Continues like a transfer does. */
  async function resume(path: string, data: Buffer): Promise<void> {
    const session = await open()
    const stored = (await session.features.stat(file(path))).attributes.size!
    const offset = Math.max(0, stored - (session.features.writeWindow ?? 0))
    const result = await session.features.write!(file(path), source(data, offset), { append: true, offset, size: data.length - offset, exists: true })
    expect(result.attributes.size).toBe(data.length)
    await session.close()
  }

  it('keeps a true beginning when an upload is cancelled', async () => {
    for (let round = 0; round < 40; round++) {
      const data = sample(3_000_000 + Math.floor(random() * 3_000_000), round), path = `/cancelled-${round}`
      const controller = new AbortController(), end = Math.floor(random() * data.length)
      onWrite = (_, written) => { if (written >= end) controller.abort() }
      const session = await open()
      const failure = await session.features.write!(file(path), source(data), { size: data.length, signal: controller.signal }).then(() => undefined, (e: unknown) => e)
      onWrite = undefined
      if (failure) expect(failure).toMatchObject({ code: 'canceled' })
      const stored = files.get(path)!
      expect([round, firstDifference(stored, data)]).toEqual([round, -1])
      await session.close()
      await new Promise(r => setTimeout(r, 5))
      // Nothing is changed any more after `write` has ended.
      expect(files.get(path)!.equals(stored)).toBe(true)
      await resume(path, data)
      expect([round, files.get(path)!.length, firstDifference(files.get(path)!, data)]).toEqual([round, data.length, -1])
    }
  }, 60_000)

  it('completes files after the connection broke anywhere', async () => {
    let gaps = 0
    for (let round = 0; round < 60; round++) {
      const data = sample(3_000_000 + Math.floor(random() * 6_000_000), round), path = `/broken-${round}`
      // Breaks off several times.
      for (let attempt = 0; attempt < 3; attempt++) {
        const end = Math.floor(random() * data.length)
        onWrite = (client, written) => { if (written >= end) { onWrite = undefined; (client as unknown as { _sock: { destroy(): void } })._sock.destroy() } }
        const t0 = Date.now(), step = (s: string) => { if (Date.now() - t0 > 400) process.stdout.write(`@@ round ${round} attempt ${attempt} ${s} after ${Date.now() - t0} ms\n`) }
        const slow = setTimeout(() => { process.stdout.write(`@@ round ${round} attempt ${attempt} still waiting: stored ${files.get(path)?.length} of ${data.length}, end ${end}, onWrite ${!!onWrite}\n`) }, 1000)
        const session = await open(); step('open')
        const stored = files.get(path)?.length ?? 0, offset = Math.max(0, stored - (session.features.writeWindow ?? 0))
        await session.features.write!(file(path), source(data, offset), { size: data.length - offset, ...(stored && { append: true, offset }) }).then(() => step('complete'), e => step('failed ' + String(e)))
        onWrite = undefined
        await session.close(); step('closed'); clearTimeout(slow)
        const left = files.get(path)!, difference = firstDifference(left, data)
        if (difference >= 0) { gaps++; widest = Math.max(widest, left.length - difference) }
      }
      const t1 = Date.now(); await resume(path, data); if (Date.now() - t1 > 400) process.stdout.write(`@@ round ${round} resume ${Date.now() - t1} ms\n`)
      expect([round, files.get(path)!.length, firstDifference(files.get(path)!, data)]).toEqual([round, data.length, -1])
    }
    // Otherwise the server was too well-behaved to prove anything.
    expect(gaps).toBeGreaterThan(20)
  }, 90_000)

  it('never gets far ahead of a block that is stuck', async () => {
    const data = sample(24_000_000, 1)
    stuck = offset => offset === 10 * BLOCK
    const session = await open()
    const overlap = session.features.writeWindow ?? 0
    let furthest = 0
    const watch = setInterval(() => { const stored = files.get('/stuck'); if (stored && stored.length > 11 * BLOCK && stored.readUInt32BE(10 * BLOCK) === 0) furthest = Math.max(furthest, stored.length - 10 * BLOCK) }, 1)
    await session.features.write!(file('/stuck'), source(data), { size: data.length })
    clearInterval(watch)
    stuck = undefined
    await session.close()
    expect(furthest).toBeGreaterThan(0)
    expect(furthest).toBeLessThanOrEqual(overlap)
    expect(files.get('/stuck')!.equals(data)).toBe(true)
  }, 30_000)

  it('overwrites in place and ends with the right size', async () => {
    const data = sample(500_000, 2)
    const session = await open()
    for (const [present, offset] of [[400_000, 300_000], [500_000, 100_000], [900_000, 250_000]] as const) {
      files.set('/present', Buffer.concat([data.subarray(0, Math.min(offset, present)), Buffer.alloc(present - offset, 'old')]))
      const { attributes } = await session.features.write!(file('/present'), source(data, offset), { append: true, offset, size: data.length - offset })
      expect([attributes.size, files.get('/present')!.equals(data)]).toEqual([data.length, true])
    }
    await session.close()
  })
  it('leaves nothing of an older file behind when the connection breaks', async () => {
    for (let round = 0; round < 25; round++) {
      const data = sample(12_000_000, 100 + round), path = `/older-${round}`, offset = 1_000_000 + Math.floor(random() * 1_000_000)
      // Its end has nothing to do with the new file, but the transfer would take it for stored data.
      files.set(path, Buffer.concat([data.subarray(0, offset), Buffer.alloc(11_000_000 - offset, 'old')]))
      const end = Math.floor(random() * 4_000_000)
      onWrite = (client, written) => { if (written >= end) { onWrite = undefined; (client as unknown as { _sock: { destroy(): void } })._sock.destroy() } }
      const session = await open()
      await expect(session.features.write!(file(path), source(data, offset), { append: true, offset, size: data.length - offset })).rejects.toMatchObject({ code: 'connection-lost' })
      const difference = firstDifference(files.get(path)!, data)
      if (difference >= 0) expect(files.get(path)!.length - difference).toBeLessThanOrEqual(session.features.writeWindow!)
      await session.close()
    }
  }, 60_000)
  // The late block is stored, or it fails, so that there would be something to cut.
  it.each([false, true])('leaves the next upload alone when an answer comes late (failing: %s)', async fails => {
    const data = sample(3_000_000, 3), other = sample(400_000, 4), path = `/late-${fails}`
    let cuts = 0
    onCut = () => { cuts++ }
    stuck = offset => offset === 5 * BLOCK
    stuckFor = 6000
    stuckFails = fails
    const controller = new AbortController()
    onWrite = (_, written) => { if (written > 1_000_000) controller.abort() }
    const session = await open(), started = Date.now()
    await expect(session.features.write!(file(path), source(data), { size: data.length, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    expect(Date.now() - started).toBeLessThan(5800)
    onWrite = undefined; stuck = undefined
    await session.features.write!(file(path), source(other), { size: other.length })
    // By then the late block has been answered.
    await new Promise(r => setTimeout(r, Math.max(0, started + 6800 - Date.now())))
    expect([firstDifference(files.get(path)!, other), files.get(path)!.length, cuts]).toEqual([-1, other.length, 0])
    onCut = undefined; stuckFor = 300; stuckFails = false
    await session.close()
  }, 20_000)
  it('waits for a cut that was sent before the upload was cancelled', async () => {
    files.set('/slow-cut', Buffer.alloc(900_000, 'old'))
    cutDelay = 600
    const session = await open(), other = sample(800_000, 7)
    await expect(session.features.write!(file('/slow-cut'), source(sample(900_000, 8), 300_000), { append: true, offset: 300_000, size: 600_000, signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ code: 'canceled' })
    await session.features.write!(file('/slow-cut'), source(other), { size: other.length })
    await new Promise(r => setTimeout(r, 900))
    expect([files.get('/slow-cut')!.length, files.get('/slow-cut')!.equals(other)]).toEqual([other.length, true])
    cutDelay = 0
    await session.close()
  })
  it('starts again where files cannot be cut', async () => {
    onCut = () => 'refused'
    files.set('/fixed', Buffer.alloc(1000, 'old'))
    const session = await open()
    await expect(session.features.write!(file('/fixed'), source(sample(2000, 5), 500), { append: true, offset: 500, size: 1500 })).rejects.toMatchObject({ code: 'conflict', status: 'resume:0' })
    onCut = undefined
    await session.close()
  })
  it('reads in the right order', async () => {
    const data = sample(9_000_001, 6)
    files.set('/read', data)
    const session = await open()
    for (const [offset, length] of [[0, undefined], [1_234_567, 5_000_000], [8_999_990, 100]] as const) {
      const read = await readAll(await session.features.read(file('/read'), { offset, ...(length && { length }) }))
      expect(read.equals(data.subarray(offset, length && offset + length))).toBe(true)
    }
    await session.close()
  })
  it('does not promise less than what was seen', async () => {
    const session = await open()
    expect(widest).toBeLessThanOrEqual(session.features.writeWindow ?? 0)
    await session.close()
  })
})
