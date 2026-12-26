import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { put as putLocal } from '../../core/transfer/support.ts'
import { file } from '../../support/conformance.ts'
import type { MockIrods } from './mock/server.ts'
import { queueFor } from './queue.ts'
import { HOME, put, reconnect, start } from './support.ts'

/** Breaks the connection that carries the seventh block once everything behind it has arrived. */
function breakBlock(server: MockIrods, size: number): () => number {
  let broken = 0, writes = 0
  server.before = async (api, input) => {
    if (api !== 'DATA_OBJ_WRITE' || ++writes !== 7) return
    const peer = [...server.peers].find(p => p.descriptors.get(input.l1descInx)?.position === 600_000)!
    const { replica } = peer.descriptors.get(input.l1descInx)!
    broken++
    await vi.waitFor(() => expect(replica.stored).toBe(size), { timeout: 5000 })
    peer.destroy()
    throw new Error('the connection is gone')
  }
  return () => broken
}

it.each(['new', 'existing'])('repeats what is missing when a parallel upload of a %s file breaks', async kind => {
  const server = await start(), data = randomBytes(4_000_321), path = `${HOME}/large`
  const h = queueFor(server, { 'connection.retry': '3' })
  putLocal(h.local('large'), data)
  if (kind === 'existing') await put(await reconnect(server), path, 'old')
  const broken = breakBlock(server, data.length)
  let received = 0
  const watch = server.before!
  server.before = async (api, input) => { if (api === 'DATA_OBJ_WRITE') received += input.len; await watch(api, input) }
  const done = await h.run({ kind: 'upload', exists: 'overwrite', roots: [{ remote: file(path), local: h.local('large') }] })
  server.violations.splice(0)
  expect([done.state, done.error, broken()]).toEqual(['complete', undefined, 1])
  expect(server.file(path)!.equals(data)).toBe(true)
  expect(server.store.objects.get(path)!.replicas.map(r => r.status)).toEqual([1])
  // The first six blocks were not sent again.
  expect(received).toBeLessThan(2 * data.length - 500_000)
}, 30_000)

it('does not take an incomplete file for the finished one in the next transfer', async () => {
  const server = await start(), data = randomBytes(4_000_321), path = `${HOME}/large`
  const h = queueFor(server, { 'connection.retry': '0' })
  putLocal(h.local('large'), data)
  const broken = breakBlock(server, data.length)
  const roots = [{ remote: file(path), local: h.local('large') }]
  const failed = await h.run({ kind: 'upload', exists: 'resume', roots })
  server.violations.splice(0)
  expect([failed.state, failed.error?.code, broken()]).toEqual(['failed', 'connection-lost', 1])
  await vi.waitFor(() => expect(server.descriptors).toEqual([]))
  expect(server.store.objects.get(path)!.replicas[0]).toMatchObject({ status: 0, size: data.length })
  const again = await h.run({ kind: 'upload', exists: 'resume', roots })
  expect([again.state, again.error, again.files.done]).toEqual(['complete', undefined, 1])
  expect(server.file(path)!.equals(data)).toBe(true)
  const down = await h.run({ kind: 'download', roots: [{ remote: file(path), local: h.local('copy') }] })
  expect(down.state).toBe('complete')
  expect(readFileSync(h.local('copy')).equals(data)).toBe(true)
}, 30_000)
