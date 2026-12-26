import { describe } from 'vitest'
import type { Host } from '../../../src/core/contracts/index.ts'
import { conformance } from '../../support/conformance.ts'
import type { ConformanceTarget } from '../../support/conformance.ts'
import { hasPython, startServer } from './pyftpd.ts'
import type { ServerOptions, TestServer } from './pyftpd.ts'
import { connect } from './support.ts'

function target(id: 'ftp' | 'ftps', server: ServerOptions = {}, host: Partial<Host> = {}, options: Record<string, string> = {}, more: Partial<ConformanceTarget> = {}): ConformanceTarget {
  let running: TestServer | undefined
  return {
    async connect() {
      running = await startServer(server)
      return (await connect(id, { port: running.port, ...host }, { options })).session
    },
    async teardown() { await running?.stop() },
    ...more,
  }
}

const DAY = 86_400_000

describe.skipIf(!hasPython)('pyftpdlib', () => {
  conformance('FTP', target('ftp'))
  conformance('FTP in active mode', target('ftp', {}, { ftpConnectMode: 'active' }))
  // Listings show the day only for files of previous years.
  conformance('FTP with STAT listings', target('ftp', { disable: ['MLSD', 'MLST'] }, { timezone: 'UTC' }, {}, { timePrecision: DAY }))
  conformance('FTP with LIST', target('ftp', { disable: ['MLSD', 'MLST', 'EPSV'] }, { timezone: 'UTC' }, { 'ftp.command.stat': 'false' }, { timePrecision: DAY }))
  conformance('FTPS with TLS 1.3', target('ftps', { tls: 'explicit', tlsRequired: true, requireReuse: true }))
  conformance('FTPS with TLS 1.2', target('ftps', { tls: 'explicit', tlsMax: '1.2', tlsRequired: true, requireReuse: true }))
  conformance('FTPS in active mode', target('ftps', { tls: 'explicit', tlsRequired: true, requireReuse: true }, { ftpConnectMode: 'active' }))
  conformance('implicit FTPS', target('ftps', { tls: 'implicit', tlsRequired: true }, {}, { 'ftp.tls.implicit': 'true' }))
})
