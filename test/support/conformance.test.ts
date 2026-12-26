import { expect, it } from 'vitest'
import type { MultipartFeature } from '../../src/core/contracts/index.ts'
import { conformance } from './conformance.ts'
import { createTestContext, testHost } from './context.ts'
import { memoryDescriptor, memoryProtocol, MemoryServer } from './memory.ts'

const run = (name: string, partMultiple?: MultipartFeature['partMultiple']) => conformance(name, { async connect() {
  const server = new MemoryServer()
  server.multipart = { minPartSize: 65536, threshold: 200_000, ...(partMultiple !== undefined && { partMultiple }) }
  const s = memoryProtocol(server).createSession(testHost(memoryDescriptor), memoryDescriptor, createTestContext())
  await s.connect()
  return s
} })
run('memory')

it('counts open sessions', async () => {
  const server = new MemoryServer()
  const s = memoryProtocol(server).createSession(testHost(memoryDescriptor), memoryDescriptor, createTestContext())
  await s.connect()
  expect(server.sessions).toBe(1)
  await s.close()
  await s.close()
  expect(server.sessions).toBe(0)
})

run('memory, parts in multiples', 65536)
run('memory, equal parts', 'equal')
