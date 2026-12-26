import { Readable } from 'node:stream'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { file } from '../../support/conformance.ts'
import { client, DEFAULTS, MiB, pattern } from './servers/harness.ts'
import { Smb3Server } from './servers/smb3.ts'
let server: Smb3Server
beforeAll(async () => { server = await Smb3Server.start() })
afterAll(() => server.stop())
const { open } = client(() => server)
const data = pattern(96 * MiB)
const source = () => Readable.from((function* () { for (let i = 0; i < data.length; i += 256 * 1024) yield data.subarray(i, i + 256 * 1024) })(), { objectMode: false })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
it('measures', async () => {
  const out: string[] = []
  const show = async (name: string) => { await sleep(300); const { size, gap } = await server.compare('data', 'g'); out.push(name + ': size ' + (size / MiB).toFixed(2) + ' MiB, ' + (gap === null ? 'intact' : 'GAP ' + ((size - gap) / MiB).toFixed(2) + ' MiB before the end')) }
  for (let i = 0; i < 12; i++) {
    for (const how of ['cancel', 'cancel+close', 'lost'] as const) {
      await server.set({ ...DEFAULTS, shuffle: 0.03 })
      const { session } = await open()
      const c = new AbortController()
      const w = session.features.write!(file('/data/g'), source(), { size: data.length, signal: c.signal }).catch(() => undefined)
      await sleep(60 + i * 25)
      if (how === 'lost') await server.interrupt('disconnect'); else c.abort()
      await w
      if (how === 'cancel') await sleep(500)
      await session.close()
      await show(how)
    }
  }
  await server.set({ ...DEFAULTS, slow_write: 3 * MiB, slow_seconds: 1.5 })
  const { session } = await open()
  const w = session.features.write!(file('/data/g'), source(), { size: data.length }).catch(() => undefined)
  await sleep(1000); await server.interrupt('disconnect'); await w; await session.close()
  await show('one stuck write, lost')
  console.log(out.sort().join('\n'))
}, 120000)
