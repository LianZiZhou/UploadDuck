import { afterAll, beforeAll, describe, it } from 'vitest'
import { client } from './servers/harness.ts'
import { unavailable } from './servers/python.ts'
import { Smb3Server } from './servers/smb3.ts'
import { smbInterop } from './interop.ts'

/** The cases that real servers run in test/interop, so that differences to the server of these tests become visible. */
if (unavailable) describe.skip(`smb behaviour (${unavailable})`, () => { it('is skipped', () => {}) })
else {
  let server: Smb3Server
  const jan = (day: number) => Date.UTC(2024, 0, day)
  beforeAll(async () => {
    // In random order, as Windows and Samba carry out parallel writes.
    server = await Smb3Server.start({ shuffle: 0.03 })
    await server.put('dfs', 'link', { directory: true, referral: ['\\127.0.0.1\\data'] })
    for (const [i, contents] of ['one', 'second'].entries()) {
      await server.put('data', 'snapshots/changed.txt', { text: contents, written: jan(1 + i) - 5000 })
      await server.put('data', 'snapshots/deleted.txt', { text: 'deleted', written: jan(1) - 5000 })
      await server.snapshot('data', jan(1 + i))
    }
    const { session } = await client(() => server).open()
    await session.features.delete!.run([{ path: '/data/snapshots/deleted.txt', type: 'file' }])
    await session.close()
    await server.put('data', 'snapshots/changed.txt', { text: 'current' })
  })
  afterAll(() => server?.stop())
  smbInterop(async () => (await client(() => server).open()).session, '/data', { dfsLink: '/dfs/link', snapshots: '/data/snapshots' })
}
