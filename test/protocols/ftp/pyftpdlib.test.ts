import { randomBytes } from 'node:crypto'
import { mkdir, readFile, stat, truncate, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { Host, Session } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { hasPython, startServer } from './pyftpd.ts'
import type { ServerOptions, TestServer } from './pyftpd.ts'
import { connect, createSession, duck, requests } from './support.ts'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

async function serve(options: ServerOptions = {}): Promise<TestServer> {
  const server = await startServer(options)
  cleanups.push(() => server.stop())
  return server
}
async function open(id: 'ftp' | 'ftps', host: Partial<Host>, context?: TestContextOptions): Promise<{ session: Session; context: TestContext }> {
  const created = await connect(id, host, context)
  cleanups.push(() => created.session.close())
  return created
}
const names = async (session: Session, path = '/') => (await listAll(session, folder(path))).map(i => i.name).sort()

describe.skipIf(!hasPython)('pyftpdlib', () => {
  describe('login', () => {
    it('warns before a password is sent in plain text', async () => {
      const { port } = await serve()
      const declined = createSession('ftp', { port }, { confirm: false })
      await expect(declined.session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(declined.session.connected).toBe(false)
      expect(requests(declined.context)).not.toContainEqual(expect.stringMatching(/^(USER|PASS)/))
      const accepted = await open('ftp', { port })
      expect(accepted.context.confirms).toEqual([expect.stringContaining('plaintext')])
      const silent = await open('ftp', { port }, { options: { 'connection.unsecure.warning': 'false' } })
      expect(silent.context.confirms).toEqual([])
    })
    it('asks once for all connections of a bookmark', async () => {
      const { port } = await serve()
      const a = await open('ftp', { port, uuid: 'shared' })
      const b = await open('ftp', { port, uuid: 'shared' })
      expect([...a.context.confirms, ...b.context.confirms]).toHaveLength(1)
    })
    it('never logs the password', async () => {
      const { port } = await serve()
      const { context } = await open('ftp', { port })
      expect(requests(context)).toContain('PASS ********')
      expect(JSON.stringify(context.lines)).not.toContain('quack')
    })
    it('prompts again after a wrong password, even when the server hangs up', async () => {
      for (const maxLoginAttempts of [3, 1]) {
        const { port } = await serve({ maxLoginAttempts })
        const { context, session } = await open('ftp', { port }, { credentials: { username: 'duck', password: 'wrong' }, answers: [{ username: 'duck', password: 'bad' }, duck] })
        expect(context.prompts).toHaveLength(2)
        expect(context.saved).toEqual([duck])
        expect(await names(session)).toEqual([])
      }
    })
    it('logs in anonymously without a warning', async () => {
      const { port } = await serve()
      const { context } = await open('ftp', { port, anonymous: true }, { credentials: {} })
      expect(context.confirms).toEqual([])
      expect(context.prompts).toEqual([])
      expect(requests(context)).toContain('USER anonymous')
    })
    it('sends the configured commands', async () => {
      const { port } = await serve()
      const { context } = await open('ftp', { port }, { options: { 'ftp.command.send': 'NOOP; SITE UMASK 022' } })
      expect(requests(context)).toEqual(expect.arrayContaining(['NOOP', 'SITE UMASK 022']))
    })
    it('reports unreachable servers and other protocols', async () => {
      await expect(createSession('ftp', { port: 1 }).session.connect()).rejects.toMatchObject({ code: 'connection-refused' })
      const ssh = net.createServer(s => { s.on('error', () => undefined); s.write('SSH-2.0-OpenSSH_9.6\r\n') }).listen(0, '127.0.0.1')
      await new Promise(done => ssh.once('listening', done))
      await expect(createSession('ftp', { port: (ssh.address() as net.AddressInfo).port }).session.connect()).rejects.toMatchObject({ code: 'interoperability' })
      await new Promise(done => ssh.close(done))
    })
    it('cancels a pending connection', async () => {
      const silent = net.createServer(() => undefined).listen(0, '127.0.0.1')
      await new Promise(done => silent.once('listening', done))
      const { session } = createSession('ftp', { port: (silent.address() as net.AddressInfo).port })
      const started = Date.now()
      await expect(session.connect(AbortSignal.timeout(100))).rejects.toMatchObject({ code: 'canceled' })
      expect(Date.now() - started).toBeLessThan(1500)
      await new Promise(done => silent.close(done))
    })
  })

  describe('TLS', () => {
    it('offers to secure plain connections', async () => {
      const { port } = await serve({ tls: 'explicit' })
      const yes = await open('ftp', { port })
      expect(yes.context.confirms).toEqual([expect.stringContaining('supports encrypted connections')])
      expect(requests(yes.context)).toEqual(expect.arrayContaining(['AUTH TLS', 'PROT P']))
      expect(requests(yes.context).indexOf('AUTH TLS')).toBeLessThan(requests(yes.context).indexOf('USER duck'))
      expect(await names(yes.session)).toEqual([])
      // Declining the offer is not enough to send the password.
      const no = await open('ftp', { port }, { confirm: message => !message.includes('switch to FTP-SSL') })
      expect(no.context.confirms).toEqual([expect.stringContaining('switch to FTP-SSL'), expect.stringContaining('sent in plaintext')])
      expect(requests(no.context)).not.toContain('AUTH TLS')
      expect(await names(no.session)).toEqual([])
      const closed = createSession('ftp', { port }, { confirm: false })
      await expect(closed.session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(requests(closed.context)).not.toContainEqual(expect.stringMatching(/^(USER|PASS)/))
    })
    it('refuses untrusted certificates before the login', async () => {
      const { port } = await serve({ tls: 'explicit' })
      const { session, context } = createSession('ftps', { port }, { trust: false })
      await expect(session.connect()).rejects.toMatchObject({ code: 'certificate-rejected' })
      expect(requests(context)).not.toContain('USER duck')
    })
    it('does not fall back to plain text', async () => {
      const { port } = await serve()
      const { session, context } = createSession('ftps', { port })
      await expect(session.connect()).rejects.toMatchObject({ code: 'ssl-failure' })
      expect(requests(context)).not.toContain('USER duck')
    })
    it.each(['1.2', undefined] as const)('resumes the TLS session on data connections (%s)', async tlsMax => {
      const { port, root } = await serve({ tls: 'explicit', requireReuse: true, ...(tlsMax && { tlsMax }) })
      const data = randomBytes(2_000_000)
      await writeFile(join(root, 'a.bin'), data)
      const { session } = await open('ftps', { port })
      for (let i = 0; i < 5; i++) expect((await readAll(await session.features.read(file('/a.bin')))).equals(data)).toBe(true)
      const without = await open('ftps', { port }, { options: { 'ftp.tls.session.reuse': 'false' } })
      const refused = async () => readAll(await without.session.features.read(file('/a.bin')))
      await expect(refused()).rejects.toMatchObject({ code: 'ssl-failure', status: 522 })
      expect((await without.session.features.stat(file('/a.bin'))).attributes.size).toBe(data.length)
    })
    it('resumes the TLS session after the user took time to accept the certificate', async () => {
      const { port } = await serve({ tls: 'explicit', requireReuse: true })
      const trust = { verify: async () => { await new Promise(done => setTimeout(done, 300)); return true } }
      const { session } = await open('ftps', { port }, { connector: createConnector({ trust }) })
      expect(await names(session)).toEqual([])
    })
    it('keeps resuming the TLS session after an unrelated failure', async () => {
      const { port, root } = await serve({ tls: 'explicit', requireReuse: true })
      await writeFile(join(root, 'a.txt'), 'a')
      const real = createConnector({ trust: { verify: async () => true }, timeout: 10_000 })
      let failures = 0
      const { session } = await open('ftps', { port }, { connector: { ...real, upgrade: async (socket, host, options) => {
        const secured = await real.upgrade(socket, host, options)
        if (!options.session || failures++) return secured
        // pyftpdlib never replies when the TLS stream breaks, so it may finish first.
        await new Promise(done => setTimeout(done, 300))
        throw new BackendError('connection-lost')
      } } })
      const read = async () => (await readAll(await session.features.read(file('/a.txt')))).toString()
      await read().catch(() => undefined)
      expect(await read()).toBe('a')
    })
    it('tells whether the connection is encrypted', async () => {
      const { port } = await serve({ tls: 'explicit' })
      expect((await open('ftp', { port })).session.encrypted).toBe(true)
      expect((await open('ftp', { port }, { confirm: message => !message.includes('switch to FTP-SSL') })).session.encrypted).toBe(false)
      expect((await open('ftps', { port })).session.encrypted).toBe(true)
      expect((await open('ftps', { port }, { options: { 'ftp.tls.datachannel': 'C' } })).session.encrypted).toBe(false)
    })
    it('requests unprotected data connections explicitly', async () => {
      const { port, root } = await serve({ tls: 'implicit' })
      await writeFile(join(root, 'a.txt'), 'a')
      const { session, context } = await open('ftps', { port }, { options: { 'ftp.tls.implicit': 'true', 'ftp.tls.datachannel': 'C' } })
      expect(requests(context)).toContain('PROT C')
      expect((await readAll(await session.features.read(file('/a.txt')))).toString()).toBe('a')
    })
    it.each([undefined, '1.2'] as const)('asks for a client certificate when the server wants one (%s)', async tlsMax => {
      await mkdir('.tmp/ftp', { recursive: true })
      const clientCertificate = resolve(`.tmp/ftp/wanted-${tlsMax ?? '1.3'}.p12`)
      const { port } = await serve({ tls: 'explicit', clientCertificate, ...(tlsMax && { tlsMax }) })
      const { session, context } = await open('ftps', { port }, { answers: [{ clientCertificate, clientCertificatePassphrase: 'quack' }] })
      expect(context.prompts.map(p => p.fields)).toEqual([{ certificate: true, save: true }])
      expect(context.saved).toEqual([{ ...duck, clientCertificate, clientCertificatePassphrase: 'quack' }])
      expect(await names(session)).toEqual([])
      const refused = createSession('ftps', { port })
      await expect(refused.session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    })
    it('authenticates with a client certificate', async () => {
      await mkdir('.tmp/ftp', { recursive: true })
      const clientCertificate = resolve('.tmp/ftp/client.p12')
      const { port } = await serve({ tls: 'explicit', clientCertificate })
      const { session, context } = await open('ftps', { port, clientCertificate }, { answers: [{ password: 'wrong' }, { password: 'quack' }] })
      expect(context.prompts.map(p => p.fields.password?.label)).toEqual(['Passphrase', 'Passphrase'])
      expect(await names(session)).toEqual([])
    })
  })

  describe('data connections', () => {
    it('ignores private addresses that differ from the server', async () => {
      const { port } = await serve({ masquerade: '10.99.99.99', disable: ['EPSV'] })
      const { session } = await open('ftp', { port, ftpConnectMode: 'passive' })
      expect(await names(session)).toEqual([])
    }, 5000)
    it('falls back to active mode', async () => {
      const { port } = await serve({ disable: ['PASV', 'EPSV'] })
      const { session, context } = await open('ftp', { port })
      expect(await names(session)).toEqual([])
      expect(requests(context)).toContainEqual(expect.stringMatching(/^PORT 127,0,0,1,/))
      const passive = await open('ftp', { port, ftpConnectMode: 'passive' }, { options: { 'ftp.command.stat': 'false' } })
      await expect(listAll(passive.session, folder('/'))).rejects.toMatchObject({ title: 'Data connection failed' })
    })
    it('uses EPRT when PORT is refused', async () => {
      const { port } = await serve({ disable: ['PORT'] })
      const { session, context } = await open('ftp', { port, ftpConnectMode: 'active' })
      expect(await names(session)).toEqual([])
      expect(requests(context)).toContainEqual(expect.stringMatching(/^EPRT \|1\|127\.0\.0\.1\|/))
    })
    it('works through a proxy', async () => {
      const { port, root } = await serve({ masquerade: '10.99.99.99' })
      await writeFile(join(root, 'p.txt'), 'proxied')
      const targets: string[] = []
      const proxy = http.createServer().on('connect', (request, client) => {
        targets.push(request.url!)
        const [host, target] = request.url!.split(':')
        const upstream = net.connect(Number(target), host, () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); upstream.pipe(client).pipe(upstream) })
        upstream.on('error', () => client.destroy())
        client.on('error', () => upstream.destroy())
      }).listen(0, '127.0.0.1')
      await new Promise(done => proxy.once('listening', done))
      cleanups.push(() => new Promise(done => proxy.close(done)))
      const connector = createConnector({ trust: { verify: async () => true }, proxy: async () => ({ kind: 'http', host: '127.0.0.1', port: (proxy.address() as net.AddressInfo).port }) })
      const { session } = await open('ftp', { port }, { connector })
      expect((await readAll(await session.features.read(file('/p.txt')))).toString()).toBe('proxied')
      expect(targets).toHaveLength(2)
    })
    it.each(['passive', 'active'] as const)('works over IPv6 in %s mode', async ftpConnectMode => {
      const { port, root } = await serve({ address: '::1' })
      await writeFile(join(root, 'six.txt'), '6')
      const { session } = await open('ftp', { hostname: '::1', port, ftpConnectMode })
      expect(await names(session)).toEqual(['six.txt'])
    })
  })

  describe('transfers', () => {
    it('resumes uploads', async () => {
      const { port, root } = await serve()
      const { session, context } = await open('ftp', { port })
      await writeFile(join(root, 'r.txt'), '01234')
      await session.features.write!(file('/r.txt'), bufferStream('56789'), { append: true, offset: 5, size: 5 })
      expect(await readFile(join(root, 'r.txt'), 'utf8')).toBe('0123456789')
      expect(requests(context)).toContain('APPE /r.txt')
      // The partial file is longer than what was confirmed before.
      await session.features.write!(file('/r.txt'), bufferStream('abcdefgh'), { append: true, offset: 4, size: 8 })
      expect(await readFile(join(root, 'r.txt'), 'utf8')).toBe('0123abcdefgh')
      expect(requests(context)).toContain('REST 4')
    })
    it('stays usable after an aborted download', async () => {
      const { port, root } = await serve({ throttle: 200_000 })
      await writeFile(join(root, 'big.bin'), randomBytes(5_000_000))
      const { session } = await open('ftp', { port })
      const abort = new AbortController()
      const stream = await session.features.read(file('/big.bin'), { signal: abort.signal })
      setTimeout(() => abort.abort(), 100)
      await expect(readAll(stream)).rejects.toMatchObject({ code: 'canceled' })
      expect(await names(session)).toEqual(['big.bin'])
      const partial = await session.features.read(file('/big.bin'))
      partial.destroy()
      expect((await session.features.stat(file('/big.bin'))).attributes.size).toBe(5_000_000)
      expect(session.connected).toBe(true)
    })
    it('stays usable after an aborted upload', async () => {
      const { port } = await serve()
      const { session } = await open('ftp', { port })
      const abort = new AbortController()
      const endless = Readable.from((async function* () { for (;;) { yield Buffer.alloc(1000); await new Promise(done => setTimeout(done, 5)) } })(), { objectMode: false })
      setTimeout(() => abort.abort(), 100)
      await expect(session.features.write!(file('/x.bin'), endless, { signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(endless.destroyed).toBe(true)
      expect(await names(session)).toEqual(['x.bin'])
      expect(session.connected).toBe(true)
    })
    it('resets the data connection of a broken upload over TLS', async () => {
      // vsftpd and others accept a TLS stream without its end as complete.
      const { port } = await serve({ tls: 'explicit' })
      const real = createConnector({ trust: { verify: async () => true }, timeout: 10_000 })
      let resets = 0
      const { session } = await open('ftps', { port }, { connector: { ...real, connect: async o => {
        const socket = await real.connect(o) as net.Socket
        const reset = socket.resetAndDestroy.bind(socket)
        return Object.assign(socket, { resetAndDestroy() { resets++; return reset() } })
      } } })
      const broken = Readable.from((async function* () { yield Buffer.alloc(100_000); await new Promise(done => setTimeout(done, 50)); throw new Error('unreadable') })(), { objectMode: false })
      await expect(session.features.write!(file('/x'), broken, {})).rejects.toMatchObject({ code: 'local-io' })
      expect(resets).toBe(1)
    }, 10_000)
    it('reports a failing source and a wrong size', async () => {
      const { port } = await serve()
      const { session } = await open('ftp', { port })
      const broken = Readable.from((async function* () { yield Buffer.alloc(10); throw Object.assign(new Error('read failed'), { code: 'EIO' }) })(), { objectMode: false })
      await expect(session.features.write!(file('/x'), broken, {})).rejects.toMatchObject({ code: 'local-io' })
      await expect(session.features.write!(file('/x'), bufferStream('abc'), { size: 4 })).rejects.toMatchObject({ code: 'interoperability' })
      await session.features.write!(file('/x'), bufferStream('abc'), { size: 3 })
      expect((await readAll(await session.features.read(file('/x')))).toString()).toBe('abc')
    })
    it('transfers large files with constant memory', async () => {
      const { port, root } = await serve()
      await writeFile(join(root, 'huge.bin'), '')
      await truncate(join(root, 'huge.bin'), 300 * 1024 * 1024)
      const { session } = await open('ftp', { port })
      const source = await session.features.read(file('/huge.bin'))
      let size = 0
      let peak = 0
      const before = process.memoryUsage().arrayBuffers
      for await (const chunk of source) {
        size += (chunk as Buffer).length
        peak = Math.max(peak, process.memoryUsage().arrayBuffers - before)
      }
      expect(size).toBe(300 * 1024 * 1024)
      expect(peak).toBeLessThan(100 * 1024 * 1024)
    }, 60_000)
    it('sets attributes along with an upload', async () => {
      const { port, root } = await serve()
      const { session } = await open('ftp', { port })
      const modified = Date.UTC(2021, 4, 6, 7, 8, 9)
      await session.features.write!(file('/a.txt'), bufferStream('a'), { modified, mode: 0o640 })
      expect((await stat(join(root, 'a.txt'))).mtimeMs).toBe(modified)
      expect((await session.features.stat(file('/a.txt'))).attributes).toMatchObject({ modified, mode: 0o640 })
    })
  })

  describe('sessions', () => {
    it('serialises parallel operations', async () => {
      const { port, root } = await serve()
      for (let i = 0; i < 10; i++) await writeFile(join(root, `${i}.txt`), String(i))
      const { session } = await open('ftp', { port })
      const all = await Promise.all(Array.from({ length: 10 }, async (_, i) => (await readAll(await session.features.read(file(`/${i}.txt`)))).toString()))
      expect(all).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'])
    })
    it('can be used while a listing is consumed', async () => {
      const { port, root } = await serve()
      await mkdir(join(root, 'a'))
      await writeFile(join(root, 'a', 'b.txt'), 'b')
      const { session } = await open('ftp', { port })
      const found: string[] = []
      for await (const items of session.features.list(folder('/'))) {
        for (const item of items) for await (const inner of session.features.list(item)) found.push(...inner.map(i => i.path))
      }
      expect(found).toEqual(['/a/b.txt'])
    })
    it('answers pings and notices a dead connection', async () => {
      const { port } = await serve({ timeout: 1 })
      const { session } = await open('ftp', { port })
      await session.ping!()
      await expect.poll(() => session.connected, { timeout: 5000 }).toBe(false)
      await expect(session.ping!()).rejects.toMatchObject({ code: 'connection-lost' })
      await expect(listAll(session, folder('/'))).rejects.toMatchObject({ code: 'connection-lost' })
    })
    it('classifies failures regardless of the language of the server', async () => {
      const { port, root } = await serve()
      await mkdir(join(root, 'full'))
      await writeFile(join(root, 'full', 'a.txt'), 'a')
      await writeFile(join(root, 'b.txt'), 'b')
      const { session } = await open('ftp', { port })
      const { mkdir: create, move, delete: remove, read } = session.features
      await expect(create!(folder('/full'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(create!(folder('/missing/x'))).rejects.toMatchObject({ name: 'BackendError', status: 550 })
      await expect(move!.run(file('/b.txt'), file('/full/a.txt'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(move!.run(file('/missing'), file('/x'))).rejects.toMatchObject({ code: 'not-found', path: '/missing' })
      await expect(remove!.run([folder('/full')])).rejects.toMatchObject({ name: 'BackendError', path: '/full' })
      await expect(remove!.run([file('/missing')])).rejects.toMatchObject({ code: 'not-found' })
      await expect(read(file('/missing'))).rejects.toMatchObject({ code: 'not-found' })
      await move!.run(file('/b.txt'), file('/full/a.txt'), { overwrite: true })
      expect(await names(session, '/full')).toEqual(['a.txt'])
      expect(await readFile(join(root, 'full', 'a.txt'), 'utf8')).toBe('b')
      expect(await names(session)).toEqual(['full'])
    })
    it('leaves out modifications on read-only bookmarks', async () => {
      const { port } = await serve()
      const { session } = await open('ftp', { port, readOnly: true })
      expect(session.features.write).toBeUndefined()
      expect(session.features.command).toBeUndefined()
    })
    it('runs raw commands', async () => {
      const { port, root } = await serve()
      await writeFile(join(root, 'a.txt'), '')
      const { session } = await open('ftp', { port })
      const run = async (command: string) => { const lines: string[] = []; await session.features.command!(command, l => { lines.push(l) }); return lines }
      expect(await run('SITE HELP')).toEqual(expect.arrayContaining([expect.stringContaining('CHMOD')]))
      expect(await run('NLST')).toEqual(['a.txt'])
      expect(await run('NONSENSE')).toEqual([expect.stringMatching(/^500 /)])
      await expect(run('NOOP\r\nDELE a.txt')).rejects.toMatchObject({ code: 'invalid-argument' })
      await expect(run('USER x')).rejects.toMatchObject({ code: 'unsupported' })
    })
  })

  describe('character sets', () => {
    it('uses the character set of the bookmark', async () => {
      const { port, root } = await serve({ encoding: 'latin1' })
      await writeFile(join(root, 'ümlaut.txt'), 'x')
      const { session } = await open('ftp', { port, encoding: 'ISO-8859-1' })
      expect(await names(session)).toEqual(['ümlaut.txt'])
      expect((await readAll(await session.features.read(file('/ümlaut.txt')))).toString()).toBe('x')
      await expect(session.features.write!(file('/中.txt'), bufferStream(''), {})).rejects.toMatchObject({ code: 'invalid-filename' })
    })
    it('addresses files with names that are not UTF-8', async () => {
      const { port, root } = await serve({ encoding: 'latin1' })
      await mkdir(join(root, 'grün'))
      await writeFile(join(root, 'grün', 'café.txt'), 'x')
      const { session } = await open('ftp', { port })
      expect(await names(session)).toEqual(['grün'])
      expect(await names(session, '/grün')).toEqual(['café.txt'])
      expect((await readAll(await session.features.read(file('/grün/café.txt')))).toString()).toBe('x')
    })
    it('rejects an unknown character set', async () => {
      const { port } = await serve()
      await expect(createSession('ftp', { port, encoding: 'nonsense' }).session.connect()).rejects.toMatchObject({ code: 'invalid-argument' })
    })
  })
})
