import { createHmac } from 'node:crypto'
import { createReadStream, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import ssh2 from 'ssh2'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { file, listAll } from '../support/conformance.ts'
import { opensshSftpServer, available as python, startServer } from '../protocols/sftp/server.ts'
import { installed } from './install.ts'
import { dataFolder } from './process.ts'
import { startRclone } from './rclone.ts'
import { digestOf, mib, Sample } from './sample.ts'
import { interop } from './scenarios.ts'
import { startSftpgo } from './sftpgo.ts'
import type { Sftpgo } from './sftpgo.ts'
import { create, open, using } from './target.ts'
import type { Target } from './target.ts'

/** Windows keeps no UNIX permissions. */
const WINDOWS = { without: ['permissions' as const] }
const duck = { username: 'duck', password: 'invented quack' }
const root = { path: '/', type: 'directory' as const }

/** Time-based one-time password, RFC 6238. */
function oneTimeCode(secret: string, now: number): string {
  let bits = ''
  for (const c of secret.replace(/=+$/, '')) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')
  const key = Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)))
  const hash = createHmac('sha1', key).update(counter).digest()
  const offset = hash[19]! & 15
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** Forwards connections until `cut`, which resets them like a broken network. */
async function brittle(port: number): Promise<{ port: number; cut(): void; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer(near => {
    const far = net.connect(port, '127.0.0.1')
    for (const [a, b] of [[near, far], [far, near]] as const) { sockets.add(a); a.pipe(b); a.on('error', () => b.destroy()); a.on('close', () => { sockets.delete(a); b.destroy() }) }
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const cut = () => { for (const s of sockets) s.resetAndDestroy() }
  return { port: (server.address() as net.AddressInfo).port, cut, close: () => { cut(); return new Promise(done => server.close(() => done())) } }
}
/** What is left of an upload that ends in the middle has to be a true beginning of the file, or resuming would hide the damage. */
function interruptions(name: string, start: () => Promise<Target>): void {
  describe(`${name} interruptions`, () => {
    let target: Target
    const data = new Sample(mib(64), 'interrupted')
    beforeAll(async () => { target = await start() }, 60_000)
    afterAll(async () => { await target?.close() })
    /** Checks the stored beginning, appends the rest and compares everything. */
    async function finish(path: string): Promise<void> {
      const stored = () => statSync(join(target.disk!, path), { throwIfNoEntry: false })?.size
      // rclone copies from its cache shortly after the file was closed.
      await vi.waitFor(() => { if (stored() === undefined) throw new Error(`${path} is not stored`) }, { timeout: 10_000, interval: 200 })
      const size = stored()!
      expect(size).toBeGreaterThan(0)
      expect(size).toBeLessThan(data.size)
      expect(await digestOf(createReadStream(join(target.disk!, path)))).toEqual({ hash: data.digest(0, size), size })
      await using(target, async session => {
        await expect(session.features.write!(file(path), data.open(size + 1000, 1000), { size: 1000, append: true, offset: size + 1000, exists: true })).rejects.toMatchObject({ code: 'conflict', status: `resume:${size}` })
        await session.features.write!(file(path), data.open(size), { size: data.size - size, append: true, offset: size, exists: true })
      })
      expect(await digestOf(createReadStream(join(target.disk!, path)))).toEqual({ hash: data.digest(), size: data.size })
    }
    it('keeps a true beginning when the connection breaks', async () => {
      const proxy = await brittle(target.host.port)
      try {
        const { session } = await open(target, { host: { port: proxy.port } })
        await expect(session.features.write!(file('/broken.bin'), data.open(0, data.size, { position: mib(30), run: proxy.cut }), { size: data.size })).rejects.toMatchObject({ code: 'connection-lost' })
        await session.close()
      } finally { await proxy.close() }
      await new Promise(done => setTimeout(done, 1000))
      await finish('/broken.bin')
    }, 60_000)
    it('keeps a true beginning when the upload is cancelled', async () => {
      // Servers may work on several requests at once, so that one round proves nothing. Only new connections have shown the difference.
      for (let round = 0; round < 12; round++) {
        const path = `/canceled-${round}.bin`, controller = new AbortController()
        await using(target, async session => {
          await expect(session.features.write!(file(path), data.open(0, data.size, { position: mib(12), run: () => controller.abort() }), { size: data.size, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
        })
        await finish(path)
      }
    }, 120_000)
  })
}

describe.skipIf(!installed('sftpgo'))('SFTPGo', () => {
  interruptions('SFTPGo SFTP', async () => { const server = await startSftpgo(); return server.target('sftp', duck, await server.addUser(duck)) })
  interop('SFTPGo SFTP', async () => {
    const server = await startSftpgo()
    return server.target('sftp', duck, await server.addUser(duck))
  }, WINDOWS)

  describe('logins', () => {
    let server: Sftpgo, keys: string
    beforeAll(async () => { keys = dataFolder('keys'); server = await startSftpgo() })
    afterAll(async () => { await server?.close(); rmSync(keys, { recursive: true, force: true }) })
    const keyFile = (name: string, content: string) => { const path = join(keys, name); writeFileSync(path, content); return path }

    for (const type of ['ed25519', 'ecdsa', 'rsa'] as const) {
      it(`accepts an encrypted ${type} key`, async () => {
        const options = { cipher: 'aes256-ctr', rounds: 16, passphrase: 'invented phrase' }
        const pair = type === 'ed25519' ? ssh2.utils.generateKeyPairSync('ed25519', options) : ssh2.utils.generateKeyPairSync(type, { ...options, bits: type === 'rsa' ? 2048 : 256 } as never)
        const username = `key-${type}`
        const disk = await server.addUser({ username, public_keys: [pair.public] })
        writeFileSync(join(disk, 'hello.txt'), 'hello')
        const target = server.target('sftp', { username, identityFile: keyFile(type, pair.private) }, disk)
        await using(target, async (session, { context }) => {
          expect((await listAll(session, root)).map(i => i.name)).toEqual(['hello.txt'])
          expect(context.prompts).toHaveLength(1)
        }, { answers: [{ username, identityPassphrase: 'invented phrase' }] })
      })
    }
    it('needs key and password when the server demands both', async () => {
      const pair = ssh2.utils.generateKeyPairSync('ed25519')
      const username = 'both', password = 'invented quack'
      const disk = await server.addUser({ username, password, public_keys: [pair.public], more: { filters: { denied_login_methods: ['publickey', 'password', 'password-over-SSH', 'keyboard-interactive', 'publickey+keyboard-interactive'] } } })
      const target = server.target('sftp', { username, password, identityFile: keyFile('both', pair.private) }, disk)
      await using(target, async session => { expect(await listAll(session, root)).toEqual([]) })
      const { session } = await create(target, { credentials: { username, password } })
      await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    })
    describe('second factor', () => {
      const user = { username: 'totp', password: 'invented quack' }
      let server: Sftpgo, target: Target, secret: string
      beforeAll(async () => {
        // The client remembers per server which login method works, so other tests must not use this one.
        server = await startSftpgo()
        // SFTPGo asks for the code only in keyboard-interactive logins, so the plain password login is forbidden.
        target = server.target('sftp', user, await server.addUser({ ...user, more: { filters: { denied_login_methods: ['password-over-SSH', 'publickey'] } } }))
        ;({ secret } = await server.asUser(user, 'POST', 'user/totp/generate', { config_name: 'Default' }))
        await server.asUser(user, 'POST', 'user/totp/save', { enabled: true, config_name: 'Default', secret: { status: 'Plain', payload: secret }, protocols: ['SSH'] })
      })
      afterAll(async () => { await server?.close() })
      // SFTPGo accepts every code once, and besides the present period also the one before and after it.
      const login = (period: number) => using(target, async (session, { context }) => {
        expect(await listAll(session, root)).toEqual([])
        expect(context.prompts).toHaveLength(1)
        expect(context.prompts[0]!.fields.password!.label).toMatch(/code/i)
        // The code must not replace the stored password.
        expect(context.saved[0]!.password).toBe(user.password)
      }, { answers: [{ username: user.username, password: oneTimeCode(secret, Date.now() + period * 30_000) }] })

      it('asks for the code', () => login(0))
      it('asks for the code after the server has refused another user', async () => {
        const { session } = await create(target, { credentials: { username: 'somebody', password: 'wrong' } })
        await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
        await login(1)
      })
    })
    it('refuses a changed host key', async () => {
      const user = { username: 'hostkey', password: 'invented quack' }
      const target = server.target('sftp', user, await server.addUser(user))
      const { session } = await create(target, { hostKeys: async () => false })
      await expect(session.connect()).rejects.toMatchObject({ code: 'host-key-rejected' })
    })
  })
})

describe.skipIf(!installed('rclone'))('rclone', () => {
  interruptions('rclone SFTP', () => startRclone('sftp'))
  interop('rclone SFTP', () => startRclone('sftp'), WINDOWS)
})

/** Transport and login are those of asyncssh here; only the SFTP server is the one of OpenSSH. */
describe.skipIf(!python || !opensshSftpServer)('sftp-server of OpenSSH', () => {
  const start = async (): Promise<Target> => {
    const folder = dataFolder('openssh')
    const disk = join(folder, 'files')
    mkdirSync(disk)
    const server = await startServer({ root: disk, password: duck.password, sftpServer: opensshSftpServer })
    const base = '/' + disk.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, d: string) => d.toLowerCase())
    return {
      protocol: 'sftp', credentials: duck, disk, root: process.platform === 'win32' ? base : disk, host: { port: server.port },
      async close() { await server.stop(); rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) },
    }
  }
  interop('OpenSSH sftp-server', start, WINDOWS)
})
