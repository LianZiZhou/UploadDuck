import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { digestOf } from './sample.ts'
import { java, startFtpServer } from './ftpserver.ts'
import { installed } from './install.ts'
import { startRclone } from './rclone.ts'
import { interop } from './scenarios.ts'
import { startSftpgo } from './sftpgo.ts'
import type { Sftpgo } from './sftpgo.ts'
import { open, using } from './target.ts'
import { file } from '../support/conformance.ts'
import { bufferStream } from '../../src/core/util/streams.ts'

/** Windows keeps no UNIX permissions. */
const WINDOWS = { without: ['permissions' as const] }
const duck = { username: 'duck', password: 'invented quack' }

describe.skipIf(!installed('sftpgo'))('SFTPGo', () => {
  for (const protocol of ['ftp', 'ftps'] as const) {
    interop(`SFTPGo ${protocol.toUpperCase()}`, async () => {
      const server = await startSftpgo()
      return server.target(protocol, duck, await server.addUser(duck))
    }, WINDOWS)
  }

  describe('specifics', () => {
    let server: Sftpgo
    beforeAll(async () => { server = await startSftpgo() })
    afterAll(async () => { await server?.close() })

    it('reports checksums of the server', async () => {
      const user = { username: 'hash', password: 'invented quack' }
      const target = server.target('ftps', user, await server.addUser(user))
      await using(target, async session => {
        const data = randomBytes(100_000)
        await session.features.write!(file('/a b.bin'), bufferStream(data), { size: data.length })
        const { hash } = await digestOf(bufferStream(data))
        expect(await session.features.checksum!(file('/a b.bin'), 'sha256')).toEqual({ algorithm: 'sha256', hash })
      })
    })
    it('never asks for a passive port in active mode', async () => {
      const user = { username: 'active', password: 'invented quack' }
      const target = server.target('ftps', user, await server.addUser(user))
      await using(target, async (session, { context }) => {
        await session.features.write!(file('/active.txt'), bufferStream('active'), { size: 6 })
        expect((await digestOf(await session.features.read(file('/active.txt')))).size).toBe(6)
        expect(context.lines.some(l => /^(EPRT|PORT) /.test(l.line))).toBe(true)
        expect(context.lines.some(l => /^(EPSV|PASV)/.test(l.line))).toBe(false)
      })
    })
    it('warns before a password is sent in the clear', async () => {
      const user = { username: 'plain', password: 'invented quack' }
      const target = server.target('ftp', user, await server.addUser(user))
      const { session, context } = await open(target)
      expect(context.confirms).toHaveLength(1)
      await session.close()
    })
  })
})

describe.skipIf(!installed('rclone'))('rclone', () => {
  interop('rclone FTP', () => startRclone('ftp'), WINDOWS)
  it('refuses rclone FTPS, which does not encrypt data connections', async () => {
    const target = await startRclone('ftps')
    try { await expect(open(target)).rejects.toMatchObject({ code: 'ssl-failure' }) } finally { await target.close() }
  }, 60_000)
})

describe.skipIf(!installed('ftpserver') || !java)('Apache FtpServer', () => {
  interop('Apache FtpServer FTP', () => startFtpServer('ftp'), WINDOWS)
  interop('Apache FtpServer FTPS', () => startFtpServer('ftps'), WINDOWS)
  interop('Apache FtpServer FTPS implicit', () => startFtpServer('ftps', true), WINDOWS)
})
