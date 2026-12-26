import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bufferStream, readAll } from '../../src/core/util/streams.ts'
import { file, folder, listAll } from '../support/conformance.ts'
import { startApache, startNginxDav, startProxy } from './apache.ts'
import type { HttpTarget } from './apache.ts'
import { java } from './ftpserver.ts'
import { installed } from './install.ts'
import { startJackrabbit, startTomcat } from './java.ts'
import { startRclone } from './rclone.ts'
import { interop } from './scenarios.ts'
import { startSftpgo } from './sftpgo.ts'
import { create, open, using } from './target.ts'

const duck = { username: 'duck', password: 'invented quack' }
const put = (path: string, text: string) => [file(path), bufferStream(text), { size: Buffer.byteLength(text) }] as const

describe.skipIf(!installed('apache'))('Apache httpd', () => {
  interop('Apache httpd WebDAV Basic', () => startApache())
  interop('Apache httpd WebDAV Digest', () => startApache({ auth: 'digest' }))
  interop('Apache httpd WebDAV TLS', () => startApache({ tls: true }))

  describe('specifics', () => {
    let target: HttpTarget
    beforeAll(async () => { target = await startApache({ tls: true }) }, 60_000)
    afterAll(async () => { await target?.close() })

    it('locks files against other sessions', async () => {
      await using(target, async session => {
        const { features } = session
        await features.write!(...put('/locked.txt', 'one'))
        const token = await features.lock!.lock(file('/locked.txt'))
        await using(target, async other => {
          await expect(other.features.write!(...put('/locked.txt', 'two'))).rejects.toMatchObject({ code: 'locked' })
          await expect(other.features.delete!.run([file('/locked.txt')])).rejects.toMatchObject({ code: 'locked' })
          await expect(other.features.lock!.lock(file('/locked.txt'))).rejects.toMatchObject({ code: 'locked' })
        })
        await features.write!(...put('/locked.txt', 'three'))
        await features.lock!.unlock(file('/locked.txt'), token)
        await using(target, other => other.features.write!(...put('/locked.txt', 'four')))
        expect((await readAll(await features.read(file('/locked.txt')))).toString()).toBe('four')
      })
    })
    it('keeps custom properties and dates', async () => {
      await using(target, async ({ features }) => {
        const modified = Date.UTC(2019, 4, 6, 7, 8, 9)
        await features.write!(file('/dated.txt'), bufferStream('x'), { size: 1, modified, metadata: { author: 'A & B <\u00fc>' } })
        const [item] = (await listAll({ features } as never, folder('/'))).filter(i => i.name === 'dated.txt')
        expect(item!.attributes.modified).toBe(modified)
        expect(await features.metadata!.get(item!)).toEqual({ author: 'A & B <\u00fc>' })
      })
    })
  })

  it('presents a client certificate', async () => {
    const target = await startApache({ tls: true, clientCertificate: true })
    try {
      const { file: clientCertificate, passphrase: clientCertificatePassphrase } = target.client!
      await using(target, async session => { expect(await listAll(session, folder('/'))).toEqual([]) }, { credentials: { ...duck, clientCertificate, clientCertificatePassphrase } })
      await using(target, async (session, { context }) => {
        expect(await listAll(session, folder('/'))).toEqual([])
        expect(context.prompts).toHaveLength(1)
        expect(context.prompts[0]!.fields.certificate).toBe(true)
      }, { answers: [{ clientCertificate, clientCertificatePassphrase }] })
    } finally { await target.close() }
  }, 60_000)
})

describe.skipIf(!installed('apache') || !installed('nginx'))('nginx', () => {
  interop('nginx TLS proxy before Apache httpd', async () => startProxy(await startApache()))

  it('presents a client certificate', async () => {
    const target = await startProxy(await startApache(), { clientCertificate: true })
    try {
      const { file: clientCertificate, passphrase: clientCertificatePassphrase } = target.client!
      await using(target, async (session, { context }) => {
        expect(await listAll(session, folder('/'))).toEqual([])
        expect(context.prompts[0]!.fields.certificate).toBe(true)
      }, { answers: [{ clientCertificate, clientCertificatePassphrase }] })
    } finally { await target.close() }
  }, 60_000)
  it('renames files behind a proxy that does not translate the target address', async () => {
    const target = await startProxy(await startApache(), { rewriteDestination: false })
    try {
      await using(target, async ({ features }) => {
        await features.write!(...put('/from.txt', 'move me'))
        await features.move!.run(file('/from.txt'), file('/to.txt'))
        expect((await readAll(await features.read(file('/to.txt')))).toString()).toBe('move me')
      })
    } finally { await target.close() }
  }, 60_000)
  it('says that the DAV module of nginx cannot list folders', async () => {
    const target = await startNginxDav()
    try {
      const { session } = await create(target)
      await expect(session.connect()).rejects.toMatchObject({ code: 'unsupported' })
    } finally { await target.close() }
  }, 60_000)
})

describe.skipIf(!installed('tomcat') || !java)('Tomcat', () => { interop('Apache Tomcat WebDAV', () => startTomcat()) })
describe.skipIf(!installed('jackrabbit') || !java)('Jackrabbit', () => {
  // Content repositories (JSR 283) do not allow square brackets or a space at the beginning of a name.
  interop('Apache Jackrabbit WebDAV', () => startJackrabbit(), { many: 1100, names: ['#hash[1].txt', '[1](2){3}.txt', ' leading space.txt'] })
})

describe.skipIf(!installed('sftpgo'))('SFTPGo', () => {
  for (const protocol of ['dav', 'davs'] as const) {
    interop(`SFTPGo ${protocol === 'dav' ? 'WebDAV' : 'WebDAV TLS'}`, async () => {
      const server = await startSftpgo()
      return server.target(protocol, duck, await server.addUser(duck))
    })
  }
})
describe.skipIf(!installed('rclone'))('rclone', () => {
  // Its listings take a minute for thousands of files.
  interop('rclone WebDAV', () => startRclone('dav'), { many: 500 })
  interop('rclone WebDAV TLS', () => startRclone('davs'), { many: 500 })
})
