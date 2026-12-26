import { describe, expect, it } from 'vitest'
import { conformance } from '../../support/conformance.ts'
import { SwiftMock } from './server.ts'
import { open } from './support.ts'

// These suites use real TCP connections, the other tests pipes.
const modern = await SwiftMock.start(undefined, true)
modern.addContainer('conformance')
conformance('swift', { root: '/conformance', connect: async () => (await open(modern)).session, teardown: () => modern.stop() })

// An old cluster that announces nothing: short pages, no bulk delete, segments of at least 1 MiB, legacy login.
const legacy = await SwiftMock.start(undefined, true)
legacy.addContainer('conformance')
Object.assign(legacy.region(), { hidden: true, info: {
  swift: { version: '2.10.0', max_file_size: 5368709122, container_listing_limit: 3, account_listing_limit: 3, policies: [{ name: 'gold', default: true }] },
  slo: { max_manifest_segments: 1000, min_segment_size: 1048576 },
} })
conformance('swift without /info', {
  root: '/conformance', teardown: () => legacy.stop(),
  connect: async () => (await open(legacy, { context: '/auth/v1.0', credentials: { username: 'test:tester', password: 'testing' } })).session,
})

describe('requests of the conformance suites', () => {
  it('stay within the documented API', () => {
    expect(modern.violations).toEqual([])
    expect(legacy.violations).toEqual([])
    expect(modern.log.length).toBeGreaterThan(50)
    expect(legacy.log.length).toBeGreaterThan(50)
  })
})
