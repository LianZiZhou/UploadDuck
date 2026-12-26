import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Host, PathRef, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/spectra/descriptor.ts'
import { protocol } from '../../../src/protocols/spectra/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import type { BlackPearl } from './blackpearl.ts'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
export const TLS = { key: fixture('key.pem'), cert: fixture('cert.pem') }

export interface Connection { session: Session; context: TestContext }
export async function connect(server: BlackPearl, options: TestContextOptions & { tls?: boolean; host?: Partial<Host> } = {}): Promise<Connection> {
  const descriptor = descriptors.find(d => d.secure === (options.tls ?? false))!
  const context = createTestContext({ credentials: { username: server.user.accessKey, password: server.user.secretKey }, ...options })
  const session = protocol.createSession(testHost(descriptor, { port: server.port, ...options.host }), descriptor, context)
  await session.connect()
  return { session, context }
}

export const file = (path: string, versionId?: string): PathRef => ({ path, type: 'file', ...(versionId !== undefined && { versionId }) })
export const folder = (path: string): PathRef => ({ path, type: 'directory' })
export const volume = (path: string): PathRef => ({ path, type: 'volume' })
export const md5 = (data: Buffer | string) => createHash('md5').update(data).digest('hex')
export async function put(session: Session, path: string, data: string | Buffer, options: object = {}) {
  const bytes = Buffer.from(data as string)
  return session.features.write!(file(path), bufferStream(bytes), { size: bytes.length, ...options })
}
export async function get(session: Session, path: string, options: object = {}, versionId?: string): Promise<Buffer> {
  return readAll(await session.features.read(file(path, versionId), options))
}
/** Same content every time, different in every part. */
export function sample(size: number): Buffer {
  const data = Buffer.alloc(size)
  for (let i = 0, x = 1; i < size; i++) { x = Math.imul(x, 1103515245) + 12345 | 0; data[i] = x >>> 16 }
  return data
}
