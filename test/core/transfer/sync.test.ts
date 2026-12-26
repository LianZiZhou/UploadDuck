import { afterEach, describe, expect, it } from 'vitest'
import type { SyncAction, TransferPromptItem } from '../../../src/core/contracts/index.ts'
import { directionOf } from '../../../src/core/transfer/sync.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, modifiedOf, put, remoteTree, tree } from './support.ts'

const open: Harness[] = []
const start = (o?: HarnessOptions) => { const h = harness(o); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const old = Date.UTC(2023, 0, 1, 1, 1, 1), recent = Date.UTC(2024, 6, 1, 1, 1, 1)
const request = (h: Harness, extra: object = {}) => ({ kind: 'sync' as const, roots: [{ remote: { path: '/data', type: 'directory' as const }, local: h.local('data') }], ...extra })

function both(o?: HarnessOptions): Harness {
  const h = start(o)
  h.server.put('/data/same.txt', 'same', { modified: old }); put(h.local('data', 'same.txt'), 'same', old)
  h.server.put('/data/newer-remote.txt', 'REMOTE', { modified: recent }); put(h.local('data', 'newer-remote.txt'), 'local', old)
  h.server.put('/data/newer-local.txt', 'remote', { modified: old }); put(h.local('data', 'newer-local.txt'), 'LOCAL', recent)
  h.server.put('/data/r/only-remote.txt', 'r', { modified: old }); put(h.local('data', 'l', 'only-local.txt'), 'l', old)
  h.server.put('/data/common/x.txt', 'x', { modified: old }); put(h.local('data', 'common', 'x.txt'), 'x', old)
  return h
}

describe('synchronisation', () => {
  const local = (h: Harness) => tree(h.local('data')), remote = (h: Harness) => remoteTree(h.server, '/data')

  it('mirrors in both directions', async () => {
    const h = both()
    expect(await h.run(request(h, { sync: 'mirror' }))).toMatchObject({ state: 'complete', files: { done: 4, total: 4 } })
    expect(h.prompts).toHaveLength(0)
    const expected = { 'common/': '', 'common/x.txt': 'x', 'l/': '', 'l/only-local.txt': 'l', 'newer-local.txt': 'LOCAL', 'newer-remote.txt': 'REMOTE', 'r/': '', 'r/only-remote.txt': 'r', 'same.txt': 'same' }
    expect(local(h)).toEqual(expected)
    expect(remote(h)).toEqual(expected)
    expect(modifiedOf(h.local('data', 'newer-remote.txt'))).toBe(recent)
    // Nothing is left to do.
    expect(await h.run(request(h))).toMatchObject({ state: 'complete', files: { total: 0 } })
    expect(h.prompts).toHaveLength(0)
  })

  it('only downloads or only uploads', async () => {
    const down = both(), up = both()
    await down.run(request(down, { sync: 'download' })); await up.run(request(up, { sync: 'upload' }))
    expect(local(down)).toMatchObject({ 'newer-remote.txt': 'REMOTE', 'newer-local.txt': 'LOCAL', 'r/only-remote.txt': 'r' })
    expect(remote(down)).toMatchObject({ 'newer-local.txt': 'remote' })
    expect(remote(down)).not.toHaveProperty('l/')
    expect(remote(up)).toMatchObject({ 'newer-local.txt': 'LOCAL', 'newer-remote.txt': 'REMOTE', 'l/only-local.txt': 'l' })
    expect(local(up)).not.toHaveProperty('r/')
  })

  it('asks with the differences only and respects exclusions', async () => {
    const shown: Record<string, TransferPromptItem[]> = {}
    const h = both({ prompter: { sync: async (_t, describe) => { for (const a of ['download', 'upload', 'mirror'] as const) shown[a] = describe(a); return { action: 'mirror', excluded: ['0/newer-local.txt', '0/r'] } } } })
    expect((await h.run(request(h))).files).toMatchObject({ done: 2, total: 2 })
    const directions = (a: SyncAction) => Object.fromEntries(shown[a]!.filter(i => !i.folder).map(i => [i.id.slice(2), i.direction]))
    expect(directions('mirror')).toEqual({ 'newer-remote.txt': 'down', 'newer-local.txt': 'up', 'r/only-remote.txt': 'down', 'l/only-local.txt': 'up' })
    expect(directions('download')).toEqual({ 'newer-remote.txt': 'down', 'newer-local.txt': 'none', 'r/only-remote.txt': 'down', 'l/only-local.txt': 'none' })
    const ids = new Set(shown.mirror!.map(i => i.id))
    expect(shown.mirror!.every(i => i.parentId === undefined || ids.has(i.parentId))).toBe(true)
    expect(ids.has('0/common')).toBe(false)
    expect(shown.mirror!.find(i => i.id === '0/l')).toMatchObject({ folder: true, create: true, direction: 'up' })
    expect(remote(h)).toMatchObject({ 'newer-local.txt': 'remote' })
    expect(local(h)).not.toHaveProperty('r/')
  })

  it('creates a side that does not exist', async () => {
    const h = start()
    put(h.local('data', 'a', 'b.txt'), 'b')
    expect((await h.run(request(h, { sync: 'mirror' }))).state).toBe('complete')
    expect(remote(h)).toEqual({ 'a/': '', 'a/b.txt': 'b' })
    const other = start()
    other.server.put('/data/a/b.txt', 'b')
    expect((await other.run(request(other, { sync: 'mirror' }))).state).toBe('complete')
    expect(local(other)).toEqual({ 'a/': '', 'a/b.txt': 'b' })
  })

  it('trusts checksums more than dates, and warns about conflicts it cannot decide', async () => {
    const md5 = (hash: string) => ({ checksum: { algorithm: 'md5' as const, hash } })
    const h = start({ prompter: { sync: async (_t, describe) => { items = describe('mirror'); return { action: 'mirror', excluded: [] } } } })
    let items: TransferPromptItem[] = []
    h.server.put('/data/equal', 'data', { modified: recent, ...md5('8d777f385d3dfec8815d20f7496026dc') }); put(h.local('data', 'equal'), 'data', old)
    h.server.put('/data/differs', 'DATA', { modified: old, ...md5('00000000000000000000000000000000') }); put(h.local('data', 'differs'), 'data', old)
    h.server.put('/data/new', 'n'); h.server.put('/data/mixed', 'file'); put(h.local('data', 'mixed', 'x'), '')
    expect((await h.run(request(h))).files.done).toBe(1)
    expect(items.filter(i => i.warning).map(i => [i.name, i.direction])).toEqual([['differs', 'none'], ['mixed', 'none']])
    expect(items.some(i => i.name === 'equal')).toBe(false)
  })

  it('decides directions like documented', () => {
    const facts = { folder: false, size: 1 }
    const d = (newer: number | undefined, changed: boolean) => (['download', 'upload', 'mirror'] as const).map(a => directionOf({ folder: false, remoteFacts: facts, localFacts: facts, comparison: { same: false, newer, changed } }, a))
    expect(d(1, false)).toEqual(['down', 'none', 'down'])
    expect(d(-1, false)).toEqual(['none', 'up', 'up'])
    expect(d(-1, true)).toEqual(['down', 'up', 'up'])
    expect(d(0, false)).toEqual(['down', 'up', 'none'])
    expect(d(undefined, true)).toEqual(['down', 'up', 'none'])
  })
})
