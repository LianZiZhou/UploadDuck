import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../../../src/core/contracts/index.ts'
import { file } from '../../support/conformance.ts'
import { MockAzure } from './mock.ts'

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

let mock: MockAzure, session: Session
beforeAll(async () => { mock = await new MockAzure().start(); mock.containers.set('fs', new Map()); mock.put('fs', 'f', 'x'.repeat(MIB)) })
afterAll(() => mock.stop())
beforeEach(async () => { ({ session } = await mock.connect()); return async () => { await session.close(); mock.stallAfter = undefined } })
const released = () => vi.waitFor(async () => expect(await mock.connections).toBeLessThanOrEqual(1), 1000)

describe('a source that stalls', () => {
  it.each([['a small file', 1000, 2000], ['a file with announced size', MIB, 8 * MIB], ['a file of unknown size', MIB, undefined], ['staged blocks', 9 * MIB, undefined]])('can be canceled for %s', async (_name, sent, size) => {
    expect(await cancel(signal => session.features.write!(file('/fs/w'), stalling(randomBytes(sent)), { signal, ...(size && { size }) }))).toBeLessThan(1000)
    await released()
    expect(mock.node('fs', 'w')).toBeUndefined()
  })
  it('can be canceled in the middle of a part', async () => {
    const mp = session.features.multipart!, upload = await mp.create(file('/fs/p'), {})
    expect(await cancel(signal => mp.uploadPart(upload, 1, stalling(randomBytes(MIB)), { offset: 0, size: 6 * MIB, signal }))).toBeLessThan(1000)
    await released()
  })
})
describe('a server that stalls', () => {
  it('can be canceled', async () => {
    mock.stallAfter = 1000
    expect(await cancel(async signal => { for await (const _ of await session.features.read(file('/fs/f'), { signal })) { /* wait for more */ } })).toBeLessThan(1000)
    await released()
  })
  it('does not keep the connection when the reader stops', async () => {
    mock.stallAfter = 1000
    const stream = await session.features.read(file('/fs/f'))
    await new Promise(r => stream.once('data', r))
    await new Promise(r => setTimeout(r, 100))
    stream.destroy()
    await released()
  })
})
