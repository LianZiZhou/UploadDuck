import { conformance } from '../../support/conformance.ts'
import { BlackPearl } from './blackpearl.ts'
import type { Policy } from './blackpearl.ts'
import { connect, TLS } from './setup.ts'

/** Small blobs, chunks and pages, so that every path through jobs and listings is taken. */
function target(name: string, policy: Partial<Policy>, tls: boolean) {
  const server = new BlackPearl()
  Object.assign(server.policies[0]!, policy)
  Object.assign(server, { blobSize: 70_000, blobsPerChunk: 2, pageSize: 3 })
  server.bucket('conformance')
  conformance(name, {
    root: '/conformance',
    connect: async () => { await server.start(tls ? TLS : undefined); return (await connect(server, { tls })).session },
    teardown: () => server.stop(),
  })
}

target('spectra, single version, HTTPS', {}, true)
target('spectra, latest version, CRC-32C', { versioning: 'KEEP_LATEST', checksum: 'CRC_32C' }, false)
target('spectra, all versions, required checksums', { versioning: 'KEEP_MULTIPLE_VERSIONS', required: true }, false)
