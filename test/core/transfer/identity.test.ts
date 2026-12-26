import { linkSync, readFileSync, symlinkSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { TransferRequest } from '../../../src/core/contracts/index.ts'
import { protocol } from '../../../src/protocols/local/index.ts'
import { fromNativePath } from '../../../src/protocols/local/paths.ts'
import type { Harness } from './support.ts'
import { harness, put, tree } from './support.ts'

const open: Harness[] = []
const start = () => { const h = harness({ modules: { disk: protocol } }); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const disk = (h: Harness) => ({ ...h.host('a'), protocol: protocol.descriptors[0]!.id, hostname: 'disk' })
const windows = process.platform === 'win32'

describe('local disk on both sides', () => {
  /** Every way to write the same path that works on this system. */
  const spellings = (h: Harness): string[] => {
    const file = h.local('a.txt'), all = [file]
    linkSync(file, h.local('hard.txt')); all.push(h.local('hard.txt'))
    try { symlinkSync(h.local(), `${h.root}/link`, 'junction'); all.push(`${h.root}/link/a.txt`) } catch { /* not allowed here */ }
    if (windows) all.push(file.toUpperCase(), `\\\\localhost\\${file[0]}$${file.slice(2)}`)
    return all
  }

  it('never empties a file by transferring it onto itself', async () => {
    const h = start()
    put(h.local('a.txt'), 'precious')
    for (const other of spellings(h)) {
      const remote = { path: fromNativePath(other), type: 'file' as const }, local = h.local('a.txt')
      const requests: Pick<TransferRequest, 'kind' | 'roots' | 'sync'>[] = [
        { kind: 'upload', roots: [{ remote, local }] }, { kind: 'download', roots: [{ remote, local }] },
        { kind: 'copy', roots: [{ remote, target: { path: fromNativePath(local), type: 'file' } }] },
      ]
      for (const request of requests) for (const exists of ['overwrite', 'resume', 'rename-existing', 'compare'] as const) {
        const t = await h.run({ ...request, host: disk(h), exists })
        expect([other, request.kind, exists, t.state, t.files.done]).toEqual([other, request.kind, exists, 'complete', 0])
        expect(readFileSync(local, 'utf8')).toBe('precious')
      }
    }
  })

  it('refuses a folder inside itself', async () => {
    const h = start()
    put(h.local('dir', 'a.txt'), 'a')
    const remote = { path: fromNativePath(h.local('dir')), type: 'directory' as const }
    for (const request of [
      { kind: 'download' as const, roots: [{ remote, local: h.local('dir', 'inner', 'deep') }] }, { kind: 'download' as const, roots: [{ remote, local: h.local('dir') }] },
      { kind: 'upload' as const, roots: [{ remote: { ...remote, path: remote.path + '/inner' }, local: h.local('dir') }] },
      { kind: 'sync' as const, sync: 'mirror' as const, roots: [{ remote: { ...remote, path: remote.path + '/inner' }, local: h.local('dir') }] },
      { kind: 'sync' as const, sync: 'mirror' as const, roots: [{ remote, local: h.local('dir') }] },
    ]) expect(await h.run({ ...request, host: disk(h), exists: 'overwrite' })).toMatchObject({ state: 'failed', error: { code: 'conflict' } })
    expect(tree(h.local())).toEqual({ 'dir/': '', 'dir/a.txt': 'a' })
  })

  it('does not rename a folder that contains the source', async () => {
    const h = start()
    put(h.local('dir', 'sub', 'dir', 'a.txt'), 'a')
    const t = await h.run({ kind: 'download', host: disk(h), exists: 'rename-existing', roots: [{ remote: { path: fromNativePath(h.local('dir', 'sub', 'dir')), type: 'directory' }, local: h.local('dir') }] })
    expect(t).toMatchObject({ state: 'failed', error: { code: 'conflict' } })
    expect(tree(h.local())['dir/sub/dir/a.txt']).toBe('a')
  })

  it('still transfers between different places', async () => {
    const h = start()
    put(h.local('dir', 'a.txt'), 'a')
    const t = await h.run({ kind: 'upload', host: disk(h), roots: [{ remote: { path: fromNativePath(h.local('copy')), type: 'directory' }, local: h.local('dir') }] })
    expect(t.state).toBe('complete')
    expect(tree(h.local('copy'))).toEqual({ 'a.txt': 'a' })
  })
})

it('gives selected files with the same name different targets', async () => {
  const h = start()
  h.server.put('/x/A.txt', '1'); h.server.put('/y/a.txt', '2')
  await h.run({ kind: 'download', roots: [{ remote: { path: '/x/A.txt', type: 'file' }, local: h.local('A.txt') }, { remote: { path: '/y/a.txt', type: 'file' }, local: h.local(windows ? 'a.txt' : 'A.txt') }] })
  expect(Object.values(tree(h.local())).sort()).toEqual(['1', '2'])
})
