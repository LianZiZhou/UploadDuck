import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProtocolModule, Session, WriteOptions } from '../../../src/core/contracts/index.ts'
import { createVaultService } from '../../../src/core/cryptomator/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { MemoryServer, memoryProtocol } from '../../support/memory.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { gradual, harness, put, remoteTree, until } from './support.ts'

const MiB = 1024 * 1024
const open: Harness[] = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const vault = { path: '/vault', type: 'directory' as const }

/** A server with an open vault that keeps what has arrived of an interrupted upload. `writes` are those of encrypted files. */
async function withVault(o: HarnessOptions = {}): Promise<{ h: Harness; writes: WriteOptions[] }> {
  const servers = { a: new MemoryServer(), b: new MemoryServer() }, service = createVaultService(), writes: WriteOptions[] = []
  const plain = (name: 'a' | 'b'): ProtocolModule => {
    const module = memoryProtocol(servers[name])
    return { ...module, createSession: (host, descriptor, context) => {
      const session = module.createSession(host, descriptor, context)
      return new Proxy(session, { get(target, key) {
        const value: unknown = Reflect.get(target, key, target)
        if (key !== 'features') return typeof value === 'function' ? value.bind(target) as unknown : value
        const features = gradual(() => ({ servers }))(target.features, target)
        return { ...features, write: (p, s, w) => { if (p.path.endsWith('.c9r') && !p.path.endsWith('dirid.c9r')) writes.push(w); return features.write!(p, s, w) } } satisfies Session['features']
      } })
    } }
  }
  const a = plain('a'), raw = a.createSession(testHost(a.descriptors[0]!, { hostname: 'a' }), a.descriptors[0]!, createTestContext())
  await raw.connect()
  servers.a.dir('/vault')
  await service.create(raw, vault, 'secret')
  await raw.close()
  writes.length = 0
  const h = harness({ ...o, exclusive: false, servers, modules: { a: { ...a, createSession: (...args) => service.wrap(a.createSession(...args)) }, b: plain('b') } })
  open.push(h)
  return { h, writes }
}

describe('transfers with an encrypted vault', () => {
  const data = randomBytes(5 * MiB + 1234)

  for (const kind of ['upload', 'sync'] as const) it(`continues an interrupted ${kind} at a chunk boundary`, async () => {
    const { h, writes } = await withVault()
    put(h.local('data', 'big.bin'), data, Date.UTC(2023, 1, 1))
    const request = { kind, sync: 'mirror' as const, roots: [{ remote: { path: '/vault/data', type: 'directory' as const }, local: h.local('data') }] }
    const { id } = await h.queue.add({ host: h.host('a'), ...request, bandwidth: 6 * MiB })
    await until(() => h.queue.list()[0]!.transferred > 3 * MiB)
    await h.queue.stop(id)
    h.queue.setBandwidth(id, undefined)
    await h.queue.restart(id, 'resume')
    const t = await h.queue.wait(id)
    expect([t.state, t.error, t.transferred]).toEqual(['complete', undefined, data.length])
    expect(writes.some(w => w.append && w.offset! > MiB)).toBe(true)
    expect((await h.run({ kind: 'sync', sync: 'mirror', roots: request.roots })).files.total).toBe(0)
    expect((await h.run({ kind: 'download', roots: [{ remote: { path: '/vault/data', type: 'directory' }, local: h.local('back') }] })).state).toBe('complete')
    expect(readdirSync(h.local('back'))).toEqual(['big.bin'])
    expect(readFileSync(h.local('back', 'big.bin')).equals(data)).toBe(true)
  })

  it('copies into the vault and out of it to another server', async () => {
    const { h } = await withVault()
    h.servers.b!.put('/src/big.bin', data); h.servers.b!.put('/src/small.txt', 'small')
    const folder = (path: string) => ({ path, type: 'directory' as const })
    expect((await h.run({ kind: 'copy', host: h.host('b'), targetHost: h.host('a'), roots: [{ remote: folder('/src'), target: folder('/vault/copy') }] })).state).toBe('complete')
    expect(Object.keys(remoteTree(h.servers.a!)).some(n => /big|small|copy/.test(n))).toBe(false)
    expect((await h.run({ kind: 'copy', host: h.host('a'), targetHost: h.host('b'), roots: [{ remote: folder('/vault/copy'), target: folder('/back') }] })).state).toBe('complete')
    expect(h.servers.b!.nodes.get('/back/big.bin')!.data.equals(data)).toBe(true)
    expect(h.servers.b!.text('/back/small.txt')).toBe('small')
    expect(readdirSync(h.paths.temp)).toEqual([])
  })
})
