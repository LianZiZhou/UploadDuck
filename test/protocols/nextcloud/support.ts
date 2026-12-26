import { resolve } from 'node:path'
import type { Host, Session } from '../../../src/core/contracts/index.ts'
import { descriptors } from '../../../src/protocols/nextcloud/descriptor.ts'
import { protocol } from '../../../src/protocols/nextcloud/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { LOGIN, PASSWORD } from './server.ts'
import type { Cloud } from './server.ts'

// The login must not use the ticket of whoever runs the tests.
process.env.KRB5CCNAME = resolve('.tmp/nextcloud/no-ticket')

export const MIB = 1024 * 1024
export const SMALL_PARTS = { 'nextcloud.upload.multipart.threshold': String(6 * MIB), 'nextcloud.upload.multipart.size': String(5 * MIB) }

export function open(cloud: Cloud, o: { id?: string; vendor?: string; secure?: boolean; host?: Partial<Host>; context?: TestContextOptions } = {}): { session: Session; context: TestContext } {
  const found = descriptors.find(d => d.id === (o.id ?? 'nextcloud') && d.vendor === o.vendor)!
  const descriptor = { ...found, secure: o.secure ?? false }
  const context = createTestContext({ credentials: { username: LOGIN, password: PASSWORD }, ...o.context, options: { ...SMALL_PARTS, ...o.context?.options } })
  return { session: protocol.createSession(testHost(descriptor, { port: cloud.port, ...o.host }), descriptor, context), context }
}
export async function connected(cloud: Cloud, o: Parameters<typeof open>[1] = {}): Promise<Session> {
  const { session } = open(cloud, o)
  await session.connect()
  return session
}
export const put = (s: Session, path: string, data: string | Buffer, options = {}) => s.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data), ...options })
export const get = async (s: Session, ref: Parameters<Session['features']['read']>[0]) => (await readAll(await s.features.read(ref))).toString()
