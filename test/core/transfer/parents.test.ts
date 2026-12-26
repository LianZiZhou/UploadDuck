import { afterEach, describe, expect, it } from 'vitest'
import type { PathRef, SessionFeatures } from '../../../src/core/contracts/index.ts'
import { MemoryServer } from '../../support/memory.ts'
import type { Harness } from './support.ts'
import { harness, put } from './support.ts'

const open: Harness[] = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

describe('folders with identifiers', () => {
  /** Gives every folder and file an identifier made from its path and records in which folder things are created. */
  const identified = (created: Record<string, string | undefined>) => (f: SessionFeatures): SessionFeatures => {
    const id = (path: string) => 'id:' + path, note = (p: PathRef) => { created[p.path] = p.parentId }
    return {
      ...f,
      list: async function* (p, o) { for await (const c of f.list(p, o)) yield c.map(i => ({ ...i, fileId: id(i.path) })) },
      stat: async (p, o) => { const i = await f.stat(p, o); return { ...i, fileId: id(i.path) } },
      mkdir: async (p, o) => { note(p); const i = await f.mkdir!(p, o); return { ...i, fileId: id(i.path) } },
      write: async (p, s, o) => { note(p); const r = await f.write!(p, s, o); return { ...r, ref: { ...r.ref, fileId: id(p.path) } } },
    }
  }
  const expected = (root: string) => ({ [root + '/new']: 'id:' + root, [root + '/new/deep']: `id:${root}/new`, [root + '/new/deep/b.txt']: `id:${root}/new/deep`, [root + '/a.txt']: 'id:' + root })
  const local = (h: Harness) => { put(h.local('data', 'a.txt'), 'a'); put(h.local('data', 'new', 'deep', 'b.txt'), 'b') }
  const directory = (path: string): PathRef => ({ path, type: 'directory' })

  it('names the parent of everything that is created', async () => {
    for (const kind of ['upload', 'sync'] as const) {
      // Servers with identifiers store files in one step.
      const created: Record<string, string | undefined> = {}, h = harness({ features: identified(created), resume: false })
      open.push(h)
      local(h); h.server.dir('/data')
      expect((await h.run({ kind, sync: 'upload', exists: 'overwrite', roots: [{ remote: directory('/data'), local: h.local('data') }] })).state).toBe('complete')
      expect([kind, created]).toEqual([kind, expected('/data')])
    }
  })

  it('keeps the region, which tells containers with the same name apart', async () => {
    for (const kind of ['upload', 'sync'] as const) {
      const regions: Record<string, string | undefined> = {}, note = (p: PathRef) => { regions[p.path] = p.region }
      const h = harness({ preferences: { 'queue.upload.file.temporary': 'true' }, features: f => ({ ...f, stat: async (p, o) => ({ ...await f.stat(p, o), ...(p.region && { region: p.region }) }), mkdir: async (p, o) => { note(p); return { ...await f.mkdir!(p, o), ...(p.region && { region: p.region }) } }, write: (p, s, o) => { note(p); return f.write!(p, s, o) } }) })
      open.push(h)
      local(h); h.server.dir('/both')
      expect((await h.run({ kind, sync: 'upload', exists: 'overwrite', roots: [{ remote: { path: '/both', type: 'volume', region: 'RegionTwo' }, local: h.local('data') }] })).state).toBe('complete')
      expect(Object.values(regions)).toEqual(['RegionTwo', 'RegionTwo', 'RegionTwo', 'RegionTwo'])
    }
  })

  it('does so for copies, new parents and a folder chosen by the browser', async () => {
    const created: Record<string, string | undefined> = {}, servers = { a: new MemoryServer(), b: new MemoryServer() }
    const h = harness({ servers, features: (f, s) => s.host.hostname === 'b' ? identified(created)(f) : f })
    open.push(h)
    servers.a.put('/src/a.txt', 'a'); servers.a.put('/src/new/deep/b.txt', 'b')
    expect((await h.run({ kind: 'copy', targetHost: h.host('b'), roots: [{ remote: directory('/src'), target: directory('/x/y/dst') }] })).state).toBe('complete')
    expect(created).toEqual({ '/x': undefined, '/x/y': 'id:/x', '/x/y/dst': 'id:/x/y', ...expected('/x/y/dst') })
    local(h)
    await h.run({ kind: 'upload', host: h.host('b'), roots: [{ remote: { path: '/twin.txt', type: 'file', parentId: 'second' }, local: h.local('data', 'a.txt') }] })
    expect(created['/twin.txt']).toBe('second')
  })
})
