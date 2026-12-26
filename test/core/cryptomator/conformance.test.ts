import type { Session } from '../../../src/core/contracts/index.ts'
import { conformance } from '../../support/conformance.ts'
import { MemoryServer } from '../../support/memory.ts'
import { altered, exclusive, newVault, objectStore, openFixture } from './support.ts'

const inVault = (name: string, connect: () => Promise<{ session: Session }>) => conformance(`vault: ${name}`, { root: '/vault', connect: async () => (await connect()).session })

inVault('format 8', () => newVault())
inVault('format 8, upload in parts', () => {
  const server = new MemoryServer()
  server.multipart = { minPartSize: 100_000, threshold: 100_000 }
  return newVault({ server })
})
inVault('format 8 on an object store', () => newVault({ raw: (s, server) => altered(s, objectStore(server)) }))
inVault('format 7, one operation at a time', () => newVault({ format: 7, raw: exclusive }))
inVault('format 8 with SIV_CTRMAC by Cryptomator', () => openFixture('v8-ctrmac'))
inVault('format 6 by Cryptomator', () => openFixture('v6'))
inVault('Unified Vault Format', async () => {
  const opened = await openFixture('uvf')
  opened.server.multipart = { minPartSize: 100_000, threshold: 100_000 }
  return opened
})
inVault('Unified Vault Format with shortened names by Cryptomator', () => openFixture('uvf-cryptolib'))
