/** What the permissions page says about uploads on Windows, checked against the transfer queue. */
import { afterEach, describe, expect, test } from 'vitest'
import type { SessionFeatures } from '../../../src/core/contracts/index.ts'
import { harness, put } from '../../core/transfer/support.ts'
import type { Harness } from '../../core/transfer/support.ts'
import { MemoryServer } from '../../support/memory.ts'

const open: Harness[] = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

/** Mode that the server is asked to set for each written file. */
async function modes(change: boolean): Promise<Record<string, number | undefined>> {
  const seen: Record<string, number | undefined> = {}
  const h = harness({
    servers: { a: new MemoryServer(), b: new MemoryServer() }, preferences: { 'queue.upload.permissions.change': String(change) },
    features: (f): SessionFeatures => ({ ...f, write: (p, s, o) => { seen[p.path] = o.mode; return f.write!(p, s, o) } }),
  })
  open.push(h)
  put(h.local('new.txt'), 'x'); put(h.local('replaced.txt'), 'x')
  h.servers.a!.put('/replaced.txt', 'old', { mode: 0o600 })
  h.servers.a!.put('/copied.txt', 'y', { mode: 0o640 })
  for (const name of ['new.txt', 'replaced.txt']) await h.run({ kind: 'upload', exists: 'overwrite', roots: [{ remote: { path: '/' + name, type: 'file' }, local: h.local(name) }] })
  await h.run({ kind: 'copy', targetHost: h.host('b'), roots: [{ remote: { path: '/copied.txt', type: 'file' }, target: { path: '/copied.txt', type: 'file' } }] })
  return seen
}

describe.runIf(process.platform === 'win32')('uploads without default permissions on Windows', () => {
  test('never take the permissions of the local file, but keep those on the server', async () => {
    const kept = await modes(true)
    expect(kept['/new.txt']).toBeUndefined()
    expect([kept['/replaced.txt'], kept['/copied.txt']]).toEqual([0o600, 0o640])
  })
  test('the option makes a difference', async () => {
    const off = await modes(false)
    expect([off['/new.txt'], off['/replaced.txt'], off['/copied.txt']]).toEqual([undefined, undefined, undefined])
  })
})
