import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../../../src/core/contracts/index.ts'
import { file } from '../../support/conformance.ts'
import { GoogleStorage } from './mock.ts'
import { open } from './support.ts'

const MIB = 1024 * 1024
/** Yields `before` and then waits forever, like a file on a network drive that is gone. */
const stalling = (before: Buffer) => Readable.from((async function* () { yield before; await new Promise(() => undefined) })(), { objectMode: false })
/** Aborts `run` after it had time to get stuck and returns how long it took to end. */
async function cancel(run: (signal: AbortSignal) => Promise<unknown>): Promise<number> {
  const controller = new AbortController()
  let aborted = 0
  setTimeout(() => { aborted = Date.now(); controller.abort() }, 300)
  await expect(run(controller.signal)).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
  return Date.now() - aborted
}

let server: GoogleStorage, session: Session
beforeAll(async () => { server = new GoogleStorage(); await server.start(); server.addBucket('b'); server.put('b', 'f', randomBytes(MIB)) })
afterAll(() => server.stop())
beforeEach(async () => { ({ session } = await open(server)); return async () => { await session.close(); server.stallAfter = undefined } })
/** One idle connection may be kept for later requests. */
const released = () => vi.waitFor(async () => expect(await server.connections).toBeLessThanOrEqual(1), 1000)

describe('a source that stalls', () => {
  it.each([['before the first request', MIB], ['between two chunks', 17 * MIB]])('can be canceled %s', async (_name, size) => {
    expect(await cancel(signal => session.features.write!(file('/b/w'), stalling(randomBytes(size)), { signal }))).toBeLessThan(1000)
    await released()
    expect(server.live('b', 'w')).toBeUndefined()
  })
  it('can be canceled in the middle of a part', async () => {
    const mp = session.features.multipart!, upload = await mp.create(file('/b/p'), {})
    expect(await cancel(signal => mp.uploadPart(upload, 1, stalling(randomBytes(MIB)), { offset: 0, size: 6 * MIB, signal }))).toBeLessThan(1000)
    await released()
  })
})
describe('a server that stalls', () => {
  it('can be canceled', async () => {
    server.stallAfter = 1000
    expect(await cancel(async signal => { for await (const _ of await session.features.read(file('/b/f'), { signal })) { /* wait for more */ } })).toBeLessThan(1000)
    await released()
  })
  it('does not keep the connection when the reader stops', async () => {
    server.stallAfter = 1000
    const stream = await session.features.read(file('/b/f'))
    await new Promise(r => stream.once('data', r))
    // The reader waits for more data while it is closed.
    await new Promise(r => setTimeout(r, 100))
    stream.destroy()
    await vi.waitFor(async () => expect(await server.connections).toBeLessThanOrEqual(1), 1000)
    expect(await server.connections).toBeLessThanOrEqual(1)
  })
})
