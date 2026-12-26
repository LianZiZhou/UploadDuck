import type { Credentials, Host, Session } from '../../../src/core/contracts/index.ts'
import { descriptors } from '../../../src/protocols/ftp/descriptor.ts'
import { protocol } from '../../../src/protocols/ftp/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'

export const duck: Credentials = { username: 'duck', password: 'quack' }
let counter = 0

/** Every session gets its own bookmark, so that remembered answers of other tests do not matter. */
export function createSession(id: 'ftp' | 'ftps', host: Partial<Host>, context: TestContextOptions = {}): { session: Session; context: TestContext } {
  const descriptor = descriptors.find(d => d.id === id)!
  const testContext = createTestContext({ credentials: duck, ...context })
  return { session: protocol.createSession(testHost(descriptor, { uuid: `ftp-${counter++}`, ...host }), descriptor, testContext), context: testContext }
}

export async function connect(id: 'ftp' | 'ftps', host: Partial<Host>, context?: TestContextOptions): Promise<{ session: Session; context: TestContext }> {
  const created = createSession(id, host, context)
  await created.session.connect()
  return created
}

/** Commands sent so far. */
export function requests(context: TestContext): string[] {
  return context.lines.filter(l => l.kind === 'request').map(l => l.line)
}
