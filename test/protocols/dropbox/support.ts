import type { OAuthTokens } from '../../../src/core/contracts/index.ts'
import { protocol } from '../../../src/protocols/dropbox/index.ts'
import type { DropboxSession } from '../../../src/protocols/dropbox/session.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { DropboxMock } from './mock.ts'

export const descriptor = protocol.descriptors[0]!

/** Connects to `mock`. Refreshing yields `renewed`, which the mock accepts from then on. */
export async function connect(mock: DropboxMock, options: TestContextOptions = {}): Promise<{ session: DropboxSession; context: TestContext }> {
  const context = createTestContext({ connector: mock.connector(), ...options })
  const session = protocol.createSession(testHost(descriptor, { hostname: descriptor.defaultHostname! }), descriptor, context) as DropboxSession
  await session.connect()
  return { session, context }
}

export async function startMock(setup: Partial<DropboxMock> = {}): Promise<DropboxMock> {
  const mock = Object.assign(new DropboxMock(), setup)
  await mock.start()
  return mock
}

export const team: Partial<DropboxMock> = { accountType: 'business', rootNamespace: '1000', homeNamespace: '2000', homePath: '/Franz Ferdinand' }

/** OAuth service that counts refreshes and hands out a new token each time. */
export function renewal(mock: DropboxMock): { count: number; refresh(): Promise<OAuthTokens> } {
  const state = {
    count: 0,
    async refresh() {
      await new Promise(r => setTimeout(r, 20))
      mock.token = `renewed-${++state.count}`
      return { accessToken: mock.token, refreshToken: 'test-refresh' }
    },
  }
  return state
}
