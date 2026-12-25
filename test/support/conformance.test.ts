import { conformance } from './conformance.ts'
import { createTestContext, testHost } from './context.ts'
import { memoryDescriptor, memoryProtocol, MemoryServer } from './memory.ts'

conformance('memory', { async connect() {
  const s = memoryProtocol(new MemoryServer()).createSession(testHost(memoryDescriptor), memoryDescriptor, createTestContext())
  await s.connect()
  return s
} })
