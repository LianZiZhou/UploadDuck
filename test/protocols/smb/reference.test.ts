import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPython, unavailable } from './servers/python.ts'
import { Smb3Server } from './servers/smb3.ts'
import type { Smb3Config } from './servers/smb3.ts'

/** The test server for SMB 3 is our own work, so independent clients verify it first. */
describe.skipIf(unavailable)(`smb test server with reference clients${unavailable ? ` (${unavailable})` : ''}`, () => {
  const defaults: Smb3Config = { ciphers: [2, 1, 4, 3], signing: [2, 1, 0], require_signing: false }
  let server: Smb3Server
  beforeAll(async () => { server = await Smb3Server.start({ strict: false }) })
  afterAll(() => server?.stop())
  const run = async (config: Smb3Config, client: 'smbprotocol' | 'impacket', dialect: number, encrypt: boolean) => {
    await server.set({ ...defaults, ...config })
    const process = startPython('reference_clients.py', () => [String(server.port), client, dialect.toString(16), encrypt ? '1' : '0'])
    const result = await process.line()
    await process.stop()
    const { violations, stats } = await server.report()
    expect(violations).toEqual([])
    expect(encrypt ? stats.encrypted : stats.signed).toBeGreaterThan(5)
    return result
  }

  for (const dialect of [0x202, 0x210, 0x300, 0x302]) {
    it(`smbprotocol, dialect ${dialect.toString(16)}, signed`, async () => { expect(await run({}, 'smbprotocol', dialect, false)).toBe(`0x${dialect.toString(16)} None None`) })
  }
  it('smbprotocol, dialect 302, encrypted', async () => { expect(await run({}, 'smbprotocol', 0x302, true)).toContain('0x302') })
  for (const cipher of [1, 2, 3, 4]) {
    it(`smbprotocol, dialect 311, cipher ${cipher}`, async () => { expect(await run({ ciphers: [cipher] }, 'smbprotocol', 0x311, true)).toBe(`0x311 ${cipher} 2`) })
  }
  for (const signing of [0, 1, 2]) {
    it(`smbprotocol, dialect 311, signing ${signing}`, async () => { expect(await run({ signing: [signing] }, 'smbprotocol', 0x311, false)).toBe(`0x311 2 ${signing}`) })
  }
  for (const dialect of [0x202, 0x210]) {
    it(`impacket, dialect ${dialect.toString(16)}, signed`, async () => { expect(await run({ require_signing: true }, 'impacket', dialect, false)).toContain(`0x${dialect.toString(16)}`) })
  }
  for (const dialect of [0x300, 0x311]) {
    it(`impacket, dialect ${dialect.toString(16)}, encrypted with AES-128-CCM`, async () => { expect(await run({}, 'impacket', dialect, true)).toContain('True') })
  }
})
