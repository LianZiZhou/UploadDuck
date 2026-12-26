import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/smb/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { startPython, unavailable } from './servers/python.ts'
import type { PythonProcess } from './servers/python.ts'

/** Independent peer for SMB 2.0.2: NTLMv2, HMAC-SHA256 signatures, compounding and DCE/RPC. */
if (unavailable) describe.skip(`smb with impacket (${unavailable})`, () => { it('is skipped', () => {}) })
else {
  const [descriptor] = protocol.descriptors
  const start = async (user: string, password: string) => {
    const server = startPython('impacket_server.py', folder => [join(folder, 'share'), user, password])
    return { root: join(server.folder, 'share'), server, port: Number(await server.line()) }
  }
  const connect = async (port: number, options: TestContextOptions = {}, defaultPath = '/DATA') => {
    const context = createTestContext({ credentials: { username: 'WORKGROUP\\tester', password: 'Pässwörd!' }, ...options })
    const session = protocol.createSession(testHost(descriptor!, { port, defaultPath }), descriptor!, context)
    await session.connect()
    return { session, context }
  }

  let shared: Awaited<ReturnType<typeof start>>
  beforeAll(async () => { shared = await start('tester', 'Pässwörd!') })
  afterAll(() => shared?.server.stop())

  conformance('smb 2.0.2 (impacket)', { root: '/DATA', connect: async () => (await connect(shared.port)).session })

  describe('smb with impacket', () => {
    it('lists the shares through srvsvc', async () => {
      const { session, context } = await connect(shared.port, {}, '')
      const shares = await listAll(session, folder('/'))
      expect(shares.map(s => [s.name, s.type])).toEqual(expect.arrayContaining([['DATA', 'volume'], ['READONLY', 'volume']]))
      expect(shares.find(s => s.name === 'DATA')?.attributes.custom).toEqual({ 'smb.comment': 'files for tests' })
      expect(shares.some(s => s.name === 'IPC$')).toBe(false)
      expect(context.lines.some(l => l.line.includes('SMB 2.0.2'))).toBe(true)
      expect(JSON.stringify(context.lines)).not.toContain('sswörd')
      await session.close()
      expect(session.connected).toBe(false)
    })
    it('transfers large files with the contents intact', async () => {
      const { session } = await connect(shared.port)
      const data = randomBytes(5_000_001)
      const result = await session.features.write!(file('/DATA/large.bin'), bufferStream(data), { size: data.length, modified: Date.UTC(2021, 5, 6, 7, 8, 9) })
      expect(result.attributes.size).toBe(data.length)
      expect(readFileSync(join(shared.root, 'large.bin')).equals(data)).toBe(true)
      expect(statSync(join(shared.root, 'large.bin')).mtime.toISOString()).toBe('2021-06-06T07:08:09.000Z')
      expect((await readAll(await session.features.read(file('/DATA/large.bin')))).equals(data)).toBe(true)
      await session.close()
    })
    it('pages through large folders', async () => {
      const { session } = await connect(shared.port)
      await session.features.mkdir!(folder('/DATA/many'))
      const names = Array.from({ length: 1500 }, (_, i) => `file with a rather long name ${String(i).padStart(4, '0')}.txt`)
      for (const n of names) writeFileSync(join(shared.root, 'many', n), '')
      expect((await listAll(session, folder('/DATA/many'))).map(i => i.name).sort()).toEqual(names)
      await session.close()
    })
    it('asks again after a wrong password', async () => {
      const { session, context } = await connect(shared.port, { credentials: { username: 'tester', password: 'wrong' }, answers: [{ username: 'tester', password: 'Pässwörd!' }] })
      expect(context.prompts.map(p => p.reason)).toEqual(['The user name or password is wrong'])
      expect(context.saved).toHaveLength(1)
      expect((await session.features.stat(folder('/DATA'))).type).toBe('volume')
      await session.close()
    })
    it('reports missing shares and refused changes', async () => {
      const { session } = await connect(shared.port)
      await expect(listAll(session, folder('/nothing'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(session.features.mkdir!(folder('/ReadOnly/new'))).rejects.toMatchObject({ code: 'access-denied' })
      await expect(session.features.mkdir!(folder('/newshare'))).rejects.toMatchObject({ code: 'unsupported' })
      await session.close()
    })
    it('connects as guest', async () => {
      const guest = await start('', '')
      const { session } = await connect(guest.port, { credentials: { anonymous: true } })
      await session.features.write!(file('/DATA/a.txt'), bufferStream('guest'), { size: 5 })
      expect(readFileSync(join(guest.root, 'a.txt'), 'utf8')).toBe('guest')
      await session.close()
      // A login that silently becomes a guest is not what the user asked for.
      await expect(connect(guest.port)).rejects.toMatchObject({ code: 'login-canceled' })
      await guest.server.stop()
    })
    it('reports a lost connection', async () => {
      const other = await start('tester', 'Pässwörd!')
      const { session } = await connect(other.port)
      await other.server.stop()
      await expect(session.features.stat(file('/DATA/x'))).rejects.toMatchObject({ code: 'connection-lost' })
      expect(session.connected).toBe(false)
      await session.close()
    })
  })
}
