import { expect, it } from 'vitest'
import { descriptors } from '../../../src/protocols/filescom/descriptor.ts'
import { protocol } from '../../../src/protocols/filescom/index.ts'
import { folder } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { FilesMock, SITE } from './mock.ts'

it('copies folders with their contents', async () => {
  const mock = new FilesMock(), descriptor = descriptors[0]!
  await mock.internet.start()
  try {
    mock.add('dir/sub/x.txt', 'x')
    const session = protocol.createSession(testHost(descriptor, { hostname: SITE }), descriptor, createTestContext({ connector: mock.internet.connector, credentials: { username: 'motor', password: 'vroom' } }))
    await session.connect()
    expect(await session.features.copy!.run(folder('/dir'), folder('/copy'))).toMatchObject({ path: '/copy', type: 'directory' })
    expect([mock.text('copy/sub/x.txt'), mock.text('dir/sub/x.txt')]).toEqual(['x', 'x'])
    await session.close()
  } finally { await mock.internet.stop() }
  expect(mock.violations).toEqual([])
})
