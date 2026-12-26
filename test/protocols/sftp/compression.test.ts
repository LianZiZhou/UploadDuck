import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { available, connect, startServer, temporaryFolder } from './server.ts'
import type { TestServer } from './server.ts'

describe.skipIf(!available)('compression', () => {
  let server: TestServer, relay: net.Server, sent = 0
  const folder = temporaryFolder('compression')
  beforeAll(async () => {
    server = await startServer({ root: folder.path, options: { compression_algs: ['none', 'zlib@openssh.com'] } })
    relay = net.createServer(client => {
      const upstream = net.connect(server.port, '127.0.0.1')
      client.on('data', (chunk: Buffer) => { sent += chunk.length })
      client.pipe(upstream).pipe(client)
      for (const s of [client, upstream]) s.on('error', () => { client.destroy(); upstream.destroy() })
    })
    await new Promise<void>(r => relay.listen(0, '127.0.0.1', r))
  })
  afterAll(async () => { relay?.close(); await server?.stop(); await folder.remove() })

  it('is used on request only', async () => {
    const data = Buffer.alloc(1_000_000)
    const upload = async (value: string) => {
      const { session } = await connect((relay.address() as AddressInfo).port, undefined, { options: { 'ssh.compression.enable': value } })
      sent = 0
      const { path } = await session.features.home()
      await session.features.write!(file(`${path.replace(/\/$/, '')}/zeros-${value}.bin`), bufferStream(data), { size: data.length })
      const bytes = sent
      await session.close()
      return bytes
    }
    expect(await upload('false')).toBeGreaterThan(data.length)
    expect(await upload('true')).toBeLessThan(data.length / 10)
  })
})
