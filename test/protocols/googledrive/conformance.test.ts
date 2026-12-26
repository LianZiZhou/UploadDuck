import { expect } from 'vitest'
import { conformance } from '../../support/conformance.ts'
import { DriveServer } from './server.ts'
import { connect } from './support.ts'

for (const [name, root] of [['My Drive', '/My Drive'], ['shared drive', '/Shared Drives/Team']] as const) {
  const server = new DriveServer()
  // Lists span several pages.
  server.maxPage = 3
  conformance(`googledrive (${name})`, {
    root,
    async connect() { await server.start(); server.drive('Other'); server.drive('Team'); return (await connect(server)).s },
    async teardown() { await server.stop(); expect(server.violations).toEqual([]) },
  })
}
