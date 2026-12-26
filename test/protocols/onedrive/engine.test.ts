import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProtocolModule } from '../../../src/core/contracts/index.ts'
import { protocol } from '../../../src/protocols/onedrive/index.ts'
import { harness, put } from '../../core/transfer/support.ts'
import type { Harness } from '../../core/transfer/support.ts'
import { createTestContext } from '../../support/context.ts'
import { GraphMock } from './mock.ts'

/** The transfer engine on top of the real session. */
let mock: GraphMock
let h: Harness
afterEach(async () => { await h.close(); await mock.stop() })

async function setup(id: 'onedrive' | 'sharepoint'): Promise<void> {
  mock = await new GraphMock().start()
  const descriptor = { ...protocol.descriptors.find(d => d.id === id)!, secure: false }
  const drive: ProtocolModule = {
    ...protocol, descriptors: [descriptor],
    createSession: host => protocol.createSession({ ...host, hostname: '127.0.0.1', port: mock.port }, descriptor, createTestContext({ tokens: { accessToken: mock.token } })),
  }
  h = harness({ modules: { drive }, servers: {}, exclusive: false, resume: false, preferences: { 'queue.upload.checksum.calculate': 'true' } })
}
const upload = (name: string, path: string) => h.run({ kind: 'upload', host: h.host('drive'), roots: [{ remote: { path, type: 'file' }, local: h.local(name) }] })

describe('transfers', () => {
  it('stores Office documents in SharePoint, which changes them', async () => {
    await setup('sharepoint')
    mock.rootSite = mock.site('', 'https://contoso.sharepoint.com')
    const { root } = mock.addDrive('Documents')
    mock.rootSite.drives.push(root.drive)
    mock.tamper = data => Buffer.concat([data, Buffer.from('properties')])
    put(h.local('small.docx'), 'small', 1_600_000_000_000)
    put(h.local('large.docx'), randomBytes(11 * 1024 * 1024), 1_600_000_000_000)
    for (const name of ['small.docx', 'large.docx']) {
      expect(await upload(name, `/Default/Drives/Documents/${name}`)).toMatchObject({ state: 'complete' })
      expect(mock.find(root.drive, name)).toBeDefined()
    }
    expect(h.failures).toEqual([])
  })
  it('uploads in parts despite lost replies, replaces and downloads', async () => {
    await setup('onedrive')
    const { root } = mock.me
    let puts = 0
    mock.after = r => r.method === 'PUT' && /^\/up/.test(r.path) && ++puts === 2 ? 'drop' : undefined
    for (const size of [25 * 1024 * 1024 + 7, 3]) {
      const data = randomBytes(size)
      put(h.local('a.bin'), data, 1_600_000_000_000)
      expect(await upload('a.bin', '/My Files/a.bin')).toMatchObject({ state: 'complete' })
      expect(mock.find(root.drive, 'a.bin')!.data.equals(data)).toBe(true)
      expect(Date.parse(mock.find(root.drive, 'a.bin')!.fileModified!)).toBe(1_600_000_000_000)
      const result = await h.run({ kind: 'download', host: h.host('drive'), roots: [{ remote: { path: '/My Files/a.bin', type: 'file' }, local: h.local('copy.bin') }] })
      expect(result).toMatchObject({ state: 'complete' })
      expect(readFileSync(h.local('copy.bin')).equals(data)).toBe(true)
    }
    expect(h.failures).toEqual([])
  })
})
