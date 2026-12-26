import { readFileSync } from 'node:fs'
import { afterEach, expect, vi } from 'vitest'
import type { Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/irods/index.ts'
import { file } from '../../support/conformance.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { MockOptions } from './mock/server.ts'
import { MockIrods } from './mock/server.ts'

export const tls = { cert: readFileSync('test/protocols/irods/fixtures/cert.pem', 'utf8'), key: readFileSync('test/protocols/irods/fixtures/key.pem', 'utf8') }
export const PAM_PASSWORD = 'p;a=s\\s word'
export const HOME = '/tempZone/home/alice'
export const descriptor = protocol.descriptors[0]!
export const ALICE = { username: 'alice', password: 'secret' }

export interface Setup { server?: MockOptions; host?: Parameters<typeof testHost>[1]; context?: TestContextOptions }
/** Undone in reverse order after each test. */
export const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const step of cleanup.splice(0).reverse()) await step()
})

export async function start(options: MockOptions = {}): Promise<MockIrods> {
  const server = await new MockIrods(options).start()
  cleanup.push(async () => {
    // Closing the connection may trail the end of a test by a moment.
    await vi.waitFor(() => expect(server.descriptors).toEqual([]))
    expect(server.statements).toBe(0)
    expect(server.violations).toEqual([])
    await server.stop()
  })
  return server
}

export function sessionFor(server: { port: number }, setup: Setup = {}): { session: Session; context: TestContext } {
  const context = createTestContext({ credentials: ALICE, ...setup.context })
  const session = protocol.createSession(testHost(descriptor, { port: server.port, region: 'tempZone', ...setup.host }), descriptor, context)
  cleanup.push(() => session.close())
  return { session, context }
}

export async function connect(setup: Setup = {}): Promise<{ server: MockIrods; session: Session; context: TestContext }> {
  const server = await start(setup.server)
  const { session, context } = sessionFor(server, setup)
  await session.connect()
  return { server, session, context }
}

/** Another connection of the same user. */
export async function reconnect(server: MockIrods, options: Record<string, string> = {}): Promise<Session> {
  const { session } = sessionFor(server, { context: { options } })
  await session.connect()
  return session
}

export const put = (s: Session, path: string, data: string | Buffer, options = {}) => s.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data), ...options })
export const text = async (s: Session, path: string, options = {}) => (await readAll(await s.features.read(file(path), options))).toString()
/** Settings that make even small files travel in parallel. */
export const PARALLEL = { 'Parallel Transfer Threshold': '1000', 'Parallel Transfer Buffer Size': '1000' }
