import type { Host, ProtocolDescriptor, Session } from '../../../src/core/contracts/index.ts'
import { descriptors } from '../../../src/protocols/googlestorage/descriptor.ts'
import { protocol } from '../../../src/protocols/googlestorage/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import type { GoogleStorage } from './mock.ts'

/** The mock speaks plain HTTP. */
export const descriptor: ProtocolDescriptor = { ...descriptors[0]!, secure: false }

export interface Connected { session: Session; context: TestContext }
export async function open(server: GoogleStorage, options: TestContextOptions = {}, host: Partial<Host> = {}): Promise<Connected> {
  const context = createTestContext({ credentials: { username: 'test-project' }, ...options })
  const session = protocol.createSession(testHost(descriptor, { port: Number(new URL(server.origin).port), ...host }), descriptor, context)
  await session.connect()
  return { session, context }
}
