import { once } from 'node:events'
import net from 'node:net'
import type { Connector, Host, PathRef, ProtocolDescriptor, Session } from '../../../src/core/contracts/index.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { protocol } from '../../../src/protocols/swift/index.ts'
import { descriptors } from '../../../src/protocols/swift/descriptor.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import type { SwiftMock } from './server.ts'

export const V3 = '/v3/auth/tokens'
export const DEMO = { username: 'demo:alice', password: 'secret' }

export interface OpenOptions extends TestContextOptions { context?: string | undefined; vendor?: string; host?: Partial<Host>; /** Pretends to use TLS. */ secure?: boolean }
/** Reaches the pipes of the mock. TLS is left out, so that sessions can pretend to be secure. */
function pipeConnector(mock: SwiftMock): Connector {
  const tcp = createConnector({ trust: { verify: async () => true } })
  return {
    ...tcp,
    async connect({ tls: _, ...options }) {
      const pipe = mock.pipes.get(options.port)
      if (!pipe) return tcp.connect(options)
      const socket = net.connect(pipe)
      await once(socket, 'connect')
      return socket
    },
  }
}

export function create(mock: SwiftMock, o: OpenOptions = {}): { session: Session; context: TestContext } {
  const url = new URL(mock.identityUrl)
  const base = descriptors.find(d => d.vendor === o.vendor)!
  const { context: _, ...plain } = base
  const path = 'context' in o ? o.context : base.context ?? V3
  const descriptor: ProtocolDescriptor = { ...plain, secure: o.secure === true, ...(path !== undefined && { context: path }) }
  const context = createTestContext({ credentials: DEMO, connector: pipeConnector(mock), ...o })
  const session = protocol.createSession(testHost(descriptor, { hostname: url.hostname, port: Number(url.port), ...o.host }), descriptor, context)
  return { session, context }
}
export async function open(mock: SwiftMock, o: OpenOptions = {}): Promise<{ session: Session; context: TestContext }> {
  const created = create(mock, o)
  await created.session.connect()
  return created
}
export const volume = (path: string, region?: string): PathRef => ({ path, type: 'volume', ...(region && { region }) })
export async function collect<T>(source: AsyncIterable<T[]>): Promise<T[]> { const out: T[] = []; for await (const chunk of source) out.push(...chunk); return out }
