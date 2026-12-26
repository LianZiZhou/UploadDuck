/** Uploads a file until it is killed, like the program when the computer fails. Arguments: port, path, size, options. */
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { protocol } from '../../../src/protocols/irods/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'

/** The same bytes in every process. */
export function contents(size: number): Buffer {
  const blocks: Buffer[] = []
  for (let i = 0; blocks.length * 32 < size; i++) blocks.push(createHash('sha256').update(String(i)).digest())
  return Buffer.concat(blocks).subarray(0, size)
}

if (process.argv[1]?.endsWith('crash.ts')) {
  const [port, path, size, options] = process.argv.slice(2) as [string, string, string, string]
  const descriptor = protocol.descriptors[0]!
  const context = createTestContext({ credentials: { username: 'alice', password: 'secret' }, options: JSON.parse(options) as Record<string, string> })
  const session = protocol.createSession(testHost(descriptor, { port: Number(port), region: 'tempZone' }), descriptor, context)
  await session.connect()
  await session.features.write!({ path, type: 'file' }, Readable.from([contents(Number(size))], { objectMode: false }), { size: Number(size) })
  process.send!('finished')
}
