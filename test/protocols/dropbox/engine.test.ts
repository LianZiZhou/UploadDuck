import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { protocol } from '../../../src/protocols/dropbox/index.ts'
import { harness, put } from '../../core/transfer/support.ts'
import type { Harness } from '../../core/transfer/support.ts'
import { createTestContext } from '../../support/context.ts'
import type { DropboxMock } from './mock.ts'
import { startMock } from './support.ts'

/** The transfer engine on top of the real session. */
let mock: DropboxMock
let h: Harness
afterEach(async () => { await h.close(); await mock.stop(); expect(mock.bugs).toEqual([]) })

it('uploads in parts despite a lost reply, replaces under a temporary name and downloads', async () => {
  mock = await startMock()
  const drive = { ...protocol, createSession: (...[host, descriptor]: Parameters<typeof protocol.createSession>) => protocol.createSession(host, descriptor, createTestContext({ connector: mock.connector() })) }
  h = harness({ modules: { drive }, servers: {}, exclusive: false, resume: false, preferences: { 'queue.upload.checksum.calculate': 'true', 'queue.upload.file.temporary': 'true' } })
  mock.loseResponse('files/upload_session/finish')
  for (const size of [50 * 1024 * 1024 + 7, 9 * 1024 * 1024, 3]) {
    const data = randomBytes(size)
    put(h.local('a.bin'), data, 1_600_000_000_000)
    const remote = { path: '/dir/a.bin', type: 'file' as const }
    expect(await h.run({ kind: 'upload', host: h.host('drive'), roots: [{ remote, local: h.local('a.bin') }] })).toMatchObject({ state: 'complete' })
    expect(mock.files().map(e => [e.path, e.client])).toEqual([['/dir/a.bin', '2020-09-13T12:26:40Z']])
    expect(mock.get('/dir/a.bin')!.data.equals(data)).toBe(true)
    expect(await h.run({ kind: 'download', host: h.host('drive'), roots: [{ remote, local: h.local('copy.bin') }] })).toMatchObject({ state: 'complete' })
    expect(readFileSync(h.local('copy.bin')).equals(data)).toBe(true)
  }
  expect(h.failures).toEqual([])
}, 30_000)
