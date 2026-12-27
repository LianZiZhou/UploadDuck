import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sleep } from '../../../src/core/util/async.ts'
import { file } from '../../support/conformance.ts'
import { client, DEFAULTS, MiB, pattern } from './servers/harness.ts'
import { unavailable } from './servers/python.ts'
import { Smb3Server } from './servers/smb3.ts'

/** Servers carry out WRITE requests in any order, and drop those of a lost connection ([MS-SMB2] 3.3.7.1). */
if (unavailable) describe.skip(`smb interrupted uploads (${unavailable})`, () => { it('is skipped', () => {}) })
else describe('smb interrupted uploads', () => {
  let server: Smb3Server
  beforeAll(async () => { server = await Smb3Server.start() })
  afterAll(() => server?.stop())
  const { open } = client(() => server)
  const data = pattern(48 * MiB), f = file('/data/file')
  const shuffled = { ...DEFAULTS, shuffle: 0.03 }
  const source = (from = 0) => Readable.from((function* () { for (let i = from; i < data.length; i += 256 * 1024) yield data.subarray(i, i + 256 * 1024) })(), { objectMode: false })
  const stored = async () => server.compare('data', 'file')
  /** Waits until the server has carried out everything and the file is closed. */
  const settled = async () => { await expect.poll(async () => (await server.get('data', 'file'))?.opens ?? 0, { timeout: 5000 }).toBe(0); await sleep(100) }
  /** Continues like the transfer engine: as far before the end as gaps can be. */
  const resume = async () => {
    const { session } = await open()
    const { size } = await stored(), offset = Math.max(0, size - session.features.writeWindow!)
    await session.features.write!(f, source(offset), { size: data.length - offset, ...(offset && { append: true, offset }) })
    await session.close()
    expect(await stored()).toEqual({ size: data.length, gap: null })
  }

  it('leaves an intact beginning after an abort, also when the session is closed at once', async () => {
    for (let i = 0; i < 10; i++) {
      await server.set(shuffled)
      const { session } = await open()
      const controller = new AbortController()
      const writing = session.features.write!(f, source(), { size: data.length, signal: controller.signal })
      setTimeout(() => controller.abort(), 40 + i * 15)
      await expect(writing).rejects.toMatchObject({ code: 'canceled' })
      if (i % 2) await settled()
      await session.close()
      await settled()
      const { size, gap } = await stored()
      expect(size).toBeLessThan(data.length)
      expect(gap).toBeNull()
      expect((await server.report()).violations).toEqual([])
    }
    await resume()
  })
  it('has gaps only within the window after a lost connection', async () => {
    let gaps = 0
    // It depends on the speed of the computer how much has arrived by then.
    for (let i = 0; i < 12 || (!gaps && i < 60); i++) {
      await server.set(shuffled)
      const { session } = await open()
      const window = session.features.writeWindow!
      const writing = session.features.write!(f, source(), { size: data.length })
      setTimeout(() => void server.interrupt('disconnect'), 40 + (i % 12) * 12 * (1 + Math.floor(i / 12)))
      await expect(writing).rejects.toMatchObject({ code: 'connection-lost' })
      await session.close()
      await settled()
      const { size, gap } = await stored()
      if (gap !== null) { gaps++; expect(size - gap).toBeLessThanOrEqual(window) }
      if (i % 3 === 0) await resume()
    }
    // Otherwise this test would prove nothing.
    expect(gaps).toBeGreaterThan(0)
  })
  it('does not run ahead of a request that is stuck', async () => {
    await server.set({ ...DEFAULTS, slow_write: 3 * MiB, slow_seconds: 1 })
    const { session } = await open()
    const window = session.features.writeWindow!
    const writing = session.features.write!(f, source(), { size: data.length })
    const failed = expect(writing).rejects.toMatchObject({ code: 'connection-lost' })
    await sleep(600)
    expect(await stored()).toEqual({ size: 3 * MiB + window, gap: 3 * MiB })
    await server.interrupt('disconnect')
    await failed
    await session.close()
    await sleep(600)
    await server.set(DEFAULTS)
    await resume()
  })
  it('has gaps only within the window after the program was killed', async () => {
    await server.set({ ...DEFAULTS, shuffle: 0.1 })
    for (let i = 0; i < 3; i++) {
      const { session } = await open()
      const window = session.features.writeWindow!
      await session.features.delete!.run([f]).catch(() => undefined)
      await session.close()
      const child = spawn(process.execPath, [fileURLToPath(new URL('./servers/upload.ts', import.meta.url)), String(server.port), f.path, String(data.length)], { stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
      const exit = once(child, 'exit')
      await expect.poll(async () => (await stored()).size, { timeout: 15_000, interval: 20 }).toBeGreaterThan(4 * MiB)
      child.kill('SIGKILL')
      await exit
      await settled()
      const { size, gap } = await stored()
      expect(size).toBeLessThan(data.length)
      if (gap !== null) expect(size - gap).toBeLessThanOrEqual(window)
    }
    await server.set(DEFAULTS)
    await resume()
  })
  it('does not set the file back when the connection breaks again and again', async () => {
    await server.set(DEFAULTS)
    const { session } = await open()
    await session.features.write!(f, bufferOf(data.subarray(0, 30 * MiB)), { size: 30 * MiB })
    await session.close()
    for (let i = 0; i < 4; i++) {
      const next = (await open()).session
      const { size } = await stored(), offset = size - next.features.writeWindow!
      const slow = Readable.from((async function* () { yield data.subarray(offset, offset + MiB); await sleep(150); await server.interrupt('disconnect'); await new Promise(() => undefined) })(), { objectMode: false })
      await expect(next.features.write!(f, slow, { size: data.length - offset, append: true, offset })).rejects.toMatchObject({ code: 'connection-lost' })
      await next.close()
      expect(await stored()).toEqual({ size: 30 * MiB, gap: null })
    }
    await resume()
  })
  it('ends the lost session, so that its writes do not reach a newer upload', async () => {
    await server.set({ ...DEFAULTS, slow_write: 3 * MiB, slow_seconds: 1.5 })
    const { session } = await open()
    const old = session.features.write!(f, bufferOf(Buffer.alloc(48 * MiB, 'old')), { size: 48 * MiB })
    const failed = expect(old).rejects.toMatchObject({ code: 'connection-lost' })
    await sleep(500)
    await server.interrupt('disconnect')
    await failed
    await session.close()
    // The local file has changed meanwhile.
    await server.set(DEFAULTS)
    const next = await open()
    await next.session.features.write!(f, source(), { size: data.length })
    await sleep(1500)
    expect(await stored()).toEqual({ size: data.length, gap: null })
    expect((await server.report()).stats.replaced).toBe(1)
    await next.session.close()
    // An orderly end leaves nothing to replace.
    const last = await open()
    await last.session.close()
    expect((await server.report()).stats.replaced).toBe(1)
  })
  it('cuts what a shorter end does not overwrite', async () => {
    await server.set(DEFAULTS)
    const { session } = await open()
    await session.features.write!(f, bufferOf(data.subarray(0, 20 * MiB)), { size: 20 * MiB })
    // Shorter than before, and too far from the end to be the rest of an interrupted upload.
    await session.features.write!(f, bufferOf(data.subarray(15 * MiB, 16 * MiB)), { size: MiB, append: true, offset: 15 * MiB })
    expect(await stored()).toEqual({ size: 16 * MiB, gap: null })
    await session.features.write!(f, bufferOf(data.subarray(2 * MiB, 3 * MiB)), { append: true, offset: 2 * MiB })
    expect(await stored()).toEqual({ size: 3 * MiB, gap: null })
    await session.close()
  })
})
const bufferOf = (data: Buffer) => Readable.from([data], { objectMode: false })
