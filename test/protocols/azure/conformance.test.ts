import { describe } from 'vitest'
import { conformance, folder } from '../../support/conformance.ts'
import { azuriteInstalled, connect, startAzurite } from './azurite.ts'
import type { Azurite } from './azurite.ts'

describe.skipIf(!azuriteInstalled)('Azurite', () => {
  let server: Azurite
  conformance('azure', {
    root: '/conformance',
    async connect() {
      server = await startAzurite()
      const { session } = await connect(server)
      await session.features.mkdir!(folder('/conformance'))
      return session
    },
    teardown: async () => { await server?.stop() },
  })
})
