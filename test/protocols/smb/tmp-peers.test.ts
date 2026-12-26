import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { Readable } from 'node:stream'
import { afterAll, expect, it } from 'vitest'
import type { Connector } from '../../../src/core/contracts/index.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { protocol } from '../../../src/protocols/smb/index.ts'
import { startSmb } from '../../interop/smb.ts'
import { file } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { MiB, pattern } from './servers/harness.ts'
import { startPython } from './servers/python.ts'
const data = pattern(96 * MiB)
const source = (from = 0) => Readable.from((function* () { for (let i = from; i < data.length; i += 256 * 1024) yield data.subarray(i, i + 256 * 1024) })(), { objectMode: false })
const slowly = () => Readable.from((async function* () { for (let i = 0; i < data.length; i += 256 * 1024) { if (i % (2 * MiB) === 0) await sleep(1); yield data.subarray(i, i + 256 * 1024) } })(), { objectMode: false })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const out: string[] = []
afterAll(() => console.log(out.join('\n')))
interface Peer { name: string; port: number; credentials: { username: string; password: string }; root: string; disk: string; kill?: () => Promise<void>; start?: () => Promise<void> }
async function rounds(p: Peer, hows: string[], count: number) {
  const sockets = new Set<Duplex>()
  const direct = createConnector({ trust: { verify: async () => true }, timeout: 5000 })
  const connector: Connector = { ...direct, connect: async o => { const s = await direct.connect(o); sockets.add(s); return s } }
  const open = async () => { const s = protocol.createSession(testHost(protocol.descriptors[0]!, { port: p.port, defaultPath: p.root }), protocol.descriptors[0]!, createTestContext({ credentials: p.credentials, connector })); await s.connect(); return s }
  for (const how of hows) {
    let gaps = 0, farthest = 0, partial = 0, wrong = 0
    for (let i = 0; i < count; i++) {
      const f = file(p.root + '/gap'), disk = join(p.disk, 'gap')
      const s = await open()
      await s.features.delete!.run([f]).catch(() => undefined)
      const c = new AbortController()
      const w = s.features.write!(f, how === 'kill' ? slowly() : source(), { size: data.length, signal: c.signal }).then(() => 'complete', () => undefined)
      await sleep(5 + Math.random() * 250)
      if (how === 'cancel+close') c.abort(); else if (how === 'socket') { for (const x of sockets) x.destroy() } else await p.kill!()
      const done = await w
      await s.close(); sockets.clear()
      if (how === 'kill') await p.start!()
      if (done) continue
      partial++
      const next = await open()
      const size = await next.features.stat(f).then(x => x.attributes.size!, () => 0)
      const stored = size ? readFileSync(disk) : Buffer.alloc(0)
      let gap = -1
      for (let at = 0; at < stored.length && gap < 0; at += MiB) if (!stored.subarray(at, at + MiB).equals(data.subarray(at, Math.min(at + MiB, stored.length)))) for (gap = at; stored[gap] === data[gap];) gap++
      if (gap >= 0) { gaps++; farthest = Math.max(farthest, size - gap) }
      const start = Math.max(0, size - next.features.writeWindow!)
      await next.features.write!(f, source(start), { size: data.length - start, ...(start && { append: true, offset: start }) })
      await next.close()
      if (!readFileSync(disk).equals(data)) wrong++
    }
    out.push(p.name + ', ' + how + ': ' + partial + ' interrupted, ' + gaps + ' with a gap, farthest ' + (farthest / MiB).toFixed(2) + ' MiB, wrong after resuming ' + wrong)
    expect(wrong).toBe(0)
  }
}
it('SMBLibrary 3.0', async () => { const t = await startSmb(3); await rounds({ name: 'SMBLibrary 3.0', port: t.host.port, credentials: t.credentials as never, root: t.root, disk: t.disk!, kill: t.kill!, start: t.start! }, ['cancel+close', 'socket', 'kill'], 25); await t.close() }, 400000)
it('SMBLibrary 2.1', async () => { const t = await startSmb(2); await rounds({ name: 'SMBLibrary 2.1', port: t.host.port, credentials: t.credentials as never, root: t.root, disk: t.disk!, kill: t.kill!, start: t.start! }, ['cancel+close', 'socket'], 25); await t.close() }, 400000)
it('impacket', async () => {
  const s = startPython('impacket_server.py', folder => [join(folder, 'share'), 'tester', 'secret'])
  await rounds({ name: 'impacket 2.0.2', port: Number(await s.line()), credentials: { username: 'WORKGROUP\\tester', password: 'secret' }, root: '/DATA', disk: join(s.folder, 'share') }, ['cancel+close', 'socket'], 12)
  await s.stop()
}, 400000)
