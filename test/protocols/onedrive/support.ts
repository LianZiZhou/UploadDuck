import { randomUUID } from 'node:crypto'
import type { Session } from '../../../src/core/contracts/index.ts'
import { protocol } from '../../../src/protocols/onedrive/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import type { GraphMock } from './mock.ts'

export interface Connected { session: Session; context: TestContext }

export async function connect(mock: GraphMock, id: 'onedrive' | 'sharepoint' | 'sharepoint-site' = 'onedrive', o: TestContextOptions = {}, uuid: string = randomUUID()): Promise<Connected> {
  // The mock speaks plain HTTP. Everything else is the real descriptor.
  const descriptor = { ...protocol.descriptors.find(d => d.id === id)!, secure: false }
  const context = createTestContext({
    tokens: { accessToken: mock.token, refreshToken: 'refresh' }, ...o,
    options: { 'sharepoint.graph.url': mock.graphOrigin, ...o.options },
  })
  const host = testHost(descriptor, id === 'sharepoint-site' ? { uuid, hostname: 'contoso.sharepoint.com', port: 443 } : { uuid, port: mock.port })
  const session = protocol.createSession(host, descriptor, context)
  await session.connect()
  return { session, context }
}
