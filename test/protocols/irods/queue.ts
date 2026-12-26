import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { createSessionPool } from '../../../src/core/session/pool.ts'
import type { Harness } from '../../core/transfer/support.ts'
import { harness, memoryPreferences } from '../../core/transfer/support.ts'
import { testHost } from '../../support/context.ts'
import type { MockIrods } from './mock/server.ts'
import { cleanup, descriptor, sessionFor } from './support.ts'

const log = { debug() {}, info() {}, warn() {}, error() {} }
/** Files of a megabyte travel in parallel. */
export const LARGE = { 'Parallel Transfer Threshold': '1000000', 'Parallel Transfer Buffer Size': '100000' }
/** The transfer engine and the connection pool of the program. */
export function queueFor(server: MockIrods, preferences: Record<string, string>, root = `.tmp/review-irods/${randomUUID()}`): Harness {
  const host = testHost(descriptor, { port: server.port, region: 'tempZone' })
  const h = harness({ root, preferences, deps: {
    pool: async () => createSessionPool({ host, descriptor, size: 2, preferences: memoryPreferences(preferences), log, factory: async () => sessionFor(server, { context: { options: LARGE } }).session }),
  } })
  cleanup.push(async () => { await h.close(); rmSync(h.root, { recursive: true, force: true }) })
  return h
}
