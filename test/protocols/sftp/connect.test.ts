import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, connect as netConnect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { BackendError } from '../../../src/core/errors.ts'
import { parseJump } from '../../../src/protocols/sftp/connect.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, listAll } from '../../support/conformance.ts'
import { available, connect, sftpContext, sftpSession, startServer, temporaryFolder } from './server.ts'
import type { ServerConfig, TestServer } from './server.ts'

const electron = process.versions.electron !== undefined

it('reads jump hosts', () => {
  expect(parseJump('host')).toEqual({ hostname: 'host' })
  expect(parseJump('user@corp@host:2222')).toEqual({ hostname: 'host', port: 2222, username: 'user@corp' })
  expect(parseJump('ssh://user@[::1]:22')).toEqual({ hostname: '::1', port: 22, username: 'user' })
  expect(() => parseJump('a:b:c')).toThrow(expect.objectContaining({ code: 'invalid-argument' }))
})

describe.skipIf(!available)('SFTP connections', () => {
  const folder = temporaryFolder('connect')
  const root = folder.path
  const servers: TestServer[] = []
  const serve = async (config: Partial<ServerConfig> = {}) => { const s = await startServer({ root, ...config }); servers.push(s); return s }
  const configFile = (text: string) => { const path = join(root, `config-${randomUUID()}`); writeFileSync(path, text); return { 'ssh.config.file': path } }
  const user = { username: 'user', password: 'secret' }
  afterEach(async () => { await Promise.all(servers.splice(0).map(s => s.stop())) })
  afterAll(() => folder.remove())

  describe('~/.ssh/config', () => {
    it('resolves aliases and the user name', async () => {
      const server = await serve()
      const { session } = await connect(22, { password: 'secret' }, { options: configFile(`Host box\n HostName 127.0.0.1\n Port ${server.port}\n User configured\n Compression yes`) }, { hostname: 'box' })
      expect(server.events).toContainEqual({ event: 'user', user: 'configured' })
      await session.features.write!(file('/compressed.txt'), bufferStream('text '.repeat(50_000)), { size: 250_000 })
      expect((await readAll(await session.features.read(file('/compressed.txt')))).length).toBe(250_000)
      await session.close()
    })
    it('files the password under the user name of the configuration', async () => {
      const server = await serve()
      const context = sftpContext({ options: configFile('User configured'), answers: [{ username: 'configured', password: 'secret', save: true }] })
      const accounts: (string | undefined)[] = []
      const { prompt } = context.login
      context.login.stored = async host => { accounts.push(host.username); return {} }
      context.login.prompt = async (host, ...rest) => { accounts.push(host.username); return prompt(host, ...rest) }
      const session = sftpSession(server.port, context)
      await session.connect()
      expect(accounts).toEqual(['configured', 'configured'])
      expect(context.saved[0]).toMatchObject({ username: 'configured' })
      await session.close()
    })
    it('connects through jump hosts', async () => {
      const [outer, inner, target] = [await serve({ forward: true }), await serve({ forward: true, password: 'inner' }), await serve({ password: 'target' })]
      const options = configFile(['Host target', ' HostName 127.0.0.1', ` Port ${target!.port}`, ` ProxyJump 127.0.0.1:${outer!.port},jumper@inner`, 'Host inner', ' HostName localhost', ` Port ${inner!.port}`].join('\n'))
      const context = sftpContext({ options })
      const prompted: string[] = []
      context.login.stored = async host => host.hostname === 'target' ? { username: 'user', password: 'target' } : host.username === 'jumper' ? { username: 'jumper', password: 'inner' } : {}
      context.login.prompt = async host => { prompted.push(`${host.hostname}:${host.port}`); return { ...user } }
      const hosts: string[] = []
      context.hostKeys.verify = async host => { hosts.push(`${host.hostname}:${host.port}`); return true }
      const session = sftpSession(22, context, { hostname: 'target' })
      await session.connect()
      expect(prompted).toEqual([`127.0.0.1:${outer!.port}`])
      expect(hosts).toEqual([`127.0.0.1:${outer!.port}`, `localhost:${inner!.port}`, `127.0.0.1:${target!.port}`])
      expect(inner!.events).toContainEqual({ event: 'forward', host: '127.0.0.1', port: target!.port })
      expect((await session.features.home()).path).toBe('/')
      await session.close()
      await expect.poll(() => [outer, inner, target].map(s => s!.count('disconnect'))).toEqual([1, 1, 1])
    })
    it('reports jump hosts that refuse and endless chains', async () => {
      const jump = await serve()
      await expect(connect(22, user, { options: configFile(`Host target\n ProxyJump 127.0.0.1:${jump.port}`) }, { hostname: 'target' })).rejects.toMatchObject({ code: 'connection-refused' })
      await expect.poll(() => jump.count('disconnect')).toBe(1)
      await expect(connect(22, user, { options: configFile('Host a\n ProxyJump b\nHost b\n ProxyJump a') }, { hostname: 'a' })).rejects.toMatchObject({ code: 'invalid-argument' })
    })
    it('asks before it runs a command, once for each', async () => {
      const server = await serve()
      const marker = join(root, 'started')
      const script = join(root, 'marker.mjs')
      writeFileSync(script, "import { appendFileSync } from 'node:fs'; appendFileSync(process.argv[2], process.pid + '\\n'); setInterval(() => {}, 1000)")
      process.env.ELECTRON_RUN_AS_NODE = '1'
      const options = configFile(`ProxyCommand "${process.execPath}" "${script}" "${marker}"`)
      const declined = sftpContext({ credentials: user, options, confirm: false })
      await expect(sftpSession(server.port, declined).connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(declined.confirms).toEqual([expect.stringContaining('marker.mjs')])
      expect(existsSync(marker)).toBe(false)
      const questions: number[] = []
      for (let i = 0; i < 2; i++) {
        const context = sftpContext({ credentials: user, options })
        await expect(sftpSession(server.port, context).connect(AbortSignal.timeout(1500))).rejects.toMatchObject({ code: 'canceled' })
        questions.push(context.confirms.length)
      }
      expect(questions).toEqual([1, 0])
      // The program ignores that its input has ended, and must not stay behind.
      const running = () => readFileSync(marker, 'utf8').trim().split('\n').filter(pid => { try { return process.kill(Number(pid), 0) } catch { return false } })
      expect(readFileSync(marker, 'utf8').trim().split('\n')).toHaveLength(2)
      await expect.poll(running, { timeout: 5000 }).toEqual([])
    })
    it('connects through a command', async () => {
      const server = await serve()
      const relay = join(root, 'relay.mjs')
      writeFileSync(relay, "import net from 'node:net'; const s = net.connect(Number(process.argv[3]), process.argv[2]); process.stdin.pipe(s).pipe(process.stdout); s.on('close', () => process.exit()); console.error('relaying')")
      process.env.ELECTRON_RUN_AS_NODE = '1'
      const { session, context } = await connect(server.port, user, { options: configFile(`ProxyCommand "${process.execPath}" "${relay}" %h %p`) })
      expect((await session.features.home()).path).toBe('/')
      expect(context.lines).toContainEqual({ kind: 'response', line: 'relaying' })
      await session.close()
      await expect(connect(server.port, user, { options: configFile('ProxyCommand uploadduck-no-such-program') })).rejects.toMatchObject({ code: 'connection-lost' })
    })
  })

  describe('host keys', () => {
    it('passes on the key and stops when it is declined', async () => {
      const server = await serve()
      const keys: string[] = []
      const context = sftpContext({ credentials: user, hostKeys: async (host, key) => { keys.push(`${host.hostname}:${host.port} ${key.type} ${Buffer.from(key.blob).toString('base64')}`); return false } })
      await expect(sftpSession(server.port, context).connect()).rejects.toMatchObject({ code: 'host-key-rejected' })
      expect(keys).toHaveLength(1)
      expect(keys[0]).toContain(`127.0.0.1:${server.port} ${(server.events.find(e => e.event === 'hostkeys')!.keys as string[])[0]}`)
      expect(server.count('password')).toBe(0)
    })
    it('sends nothing about the user before the key is accepted', async () => {
      const server = await serve({ hasty: true })
      const question = Promise.withResolvers<boolean>()
      const context = sftpContext({ credentials: { username: 'plain-user', password: 'plain-secret' }, hostKeys: () => question.promise })
      const connecting = sftpSession(server.port, context).connect().catch((e: unknown) => e)
      await new Promise(r => setTimeout(r, 1000))
      expect(server.events.filter(e => e.event === 'raw' && (e.user || e.password))).toEqual([])
      question.resolve(false)
      expect(await connecting).toBeInstanceOf(BackendError)
      expect(server.events.filter(e => e.event === 'raw' && (e.user || e.password))).toEqual([])
    })
    it('reports revoked keys', async () => {
      const server = await serve()
      const context = sftpContext({ credentials: user, hostKeys: async () => { throw new BackendError('host-key-rejected', 'The key was revoked') } })
      await expect(sftpSession(server.port, context).connect()).rejects.toMatchObject({ code: 'host-key-rejected', message: 'The key was revoked' })
    })
    it('looks up an alias of the host key without the port, like OpenSSH', async () => {
      const server = await serve()
      const context = sftpContext({ credentials: user, options: configFile(`Host 127.0.0.1\n HostKeyAlias cluster`) })
      const hosts: object[] = []
      context.hostKeys.verify = async host => { hosts.push(host); return true }
      context.hostKeys.knownTypes = async host => { hosts.push(host); return [] }
      const session = sftpSession(server.port, context)
      await session.connect()
      expect(hosts).toEqual([{ hostname: 'cluster', port: 22 }, { hostname: 'cluster', port: 22 }])
      await session.close()
    })
    it('prefers the types that are already known', async () => {
      const server = await serve({ hostKeys: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ssh-rsa'] })
      for (const [known, algorithm] of [[[], 'ssh-ed25519'], [['ecdsa-sha2-nistp256'], 'ecdsa-sha2-nistp256'], [['ssh-rsa'], 'rsa-sha2-512'], [['unknown-type'], 'ssh-ed25519']] as const) {
        const context = sftpContext({ credentials: user })
        context.hostKeys.knownTypes = async () => [...known]
        const session = sftpSession(server.port, context)
        await session.connect()
        expect(context.lines.find(l => l.line.startsWith('Key exchange'))!.line).toContain(`host key ${algorithm},`)
        await session.close()
      }
    })
    it('does not ask again when the session keys are renewed', async () => {
      const server = await serve({ options: { rekey_bytes: 1_000_000 } })
      let asked = 0
      const { session } = await connect(server.port, user, { hostKeys: async () => { asked++; return true } })
      const data = Buffer.alloc(6_000_000, 'rekey')
      await session.features.write!(file('/rekey.bin'), bufferStream(data), { size: data.length })
      expect((await readAll(await session.features.read(file('/rekey.bin')))).equals(data)).toBe(true)
      expect(asked).toBe(1)
      await session.close()
    })
  })

  describe('outdated servers', () => {
    const legacy = { kex_algs: ['diffie-hellman-group14-sha1'], encryption_algs: ['aes256-cbc'], mac_algs: ['hmac-sha1'] }
    it('asks once per server before using outdated algorithms', async () => {
      const server = await serve({ options: legacy })
      const first = await connect(server.port)
      expect(first.context.confirms).toEqual([expect.stringContaining('outdated algorithms')])
      const second = await connect(server.port)
      expect(second.context.confirms).toEqual([])
      await Promise.all([first.session.close(), second.session.close()])
      const declining = await serve({ options: legacy })
      await expect(connect(declining.port, user, { confirm: false })).rejects.toMatchObject({ code: 'interoperability', message: 'The server supports no matching key exchange algorithm' })
    })
    it('asks again for the same address behind another jump host', async () => {
      const [target, first, second] = [await serve({ options: legacy }), await serve({ forward: true }), await serve({ forward: true })]
      const via = (jump: TestServer) => connect(22, user, { options: configFile(`Host target\n HostName 127.0.0.1\n Port ${target!.port}\n ProxyJump 127.0.0.1:${jump.port}`) }, { hostname: 'target' })
      for (const [jump, questions] of [[first, 1], [first, 0], [second, 1]] as const) {
        const { session, context } = await via(jump!)
        expect(context.confirms).toHaveLength(questions)
        await session.close()
      }
    })
    it('uses them by option', async () => {
      const server = await serve({ options: legacy })
      const { session, context } = await connect(server.port, user, { options: { 'ssh.algorithms.legacy.enable': 'true' } })
      expect(context.confirms).toEqual([])
      expect(context.lines.find(l => l.line.startsWith('Key exchange'))!.line).toMatch(/diffie-hellman-group14-sha1.*aes256-cbc.*hmac-sha1/)
      await session.close()
      // Outdated algorithms come last.
      const modern = await serve()
      const other = await connect(modern.port, user, { options: { 'ssh.algorithms.legacy.enable': 'true' } })
      expect(other.context.lines.find(l => l.line.startsWith('Key exchange'))!.line).toMatch(/Key exchange (mlkem768x25519|curve25519)-sha256.*, cipher aes/)
      await other.session.close()
    })
  })

  it.each([
    [{ kex_algs: ['mlkem768x25519-sha256'] }], [{ kex_algs: ['curve25519-sha256'] }], [{ kex_algs: ['ecdh-sha2-nistp521'] }], [{ kex_algs: ['diffie-hellman-group16-sha512'] }], [{ kex_algs: ['diffie-hellman-group-exchange-sha256'] }],
    [{ encryption_algs: ['aes128-gcm@openssh.com'] }], [{ encryption_algs: ['aes256-gcm@openssh.com'] }], [{ encryption_algs: ['aes256-ctr'], mac_algs: ['hmac-sha2-256-etm@openssh.com'] }], [{ encryption_algs: ['aes128-ctr'], mac_algs: ['hmac-sha2-512'] }],
    ...electron ? [] : [[{ encryption_algs: ['chacha20-poly1305@openssh.com'] }] as [Record<string, string[]>]],
  ])('transfers with %j', async options => {
    const server = await serve({ options })
    const { session } = await connect(server.port)
    const data = Buffer.alloc(300_000, 'algorithms')
    await session.features.write!(file('/algorithms.bin'), bufferStream(data), { size: data.length })
    expect((await readAll(await session.features.read(file('/algorithms.bin')))).equals(data)).toBe(true)
    await session.close()
  })

  describe('failures', () => {
    const listen = async (onConnection: Parameters<typeof createServer>[1]) => { const s = createServer(onConnection!); await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); return { port: (s.address() as AddressInfo).port, close: () => new Promise(r => s.close(r)) } }
    it('reports servers that are not reachable or do not speak SSH', async () => {
      const web = await listen(s => { s.on('error', () => {}).resume(); s.end('HTTP/1.1 400 Bad Request\r\n\r\n') })
      await expect(connect(web.port)).rejects.toMatchObject({ name: 'BackendError', code: expect.stringMatching(/connection-lost|interoperability/) })
      await web.close()
      await expect(connect(web.port)).rejects.toMatchObject({ code: 'connection-refused' })
    })
    it('gives up silent servers and stops when cancelled', async () => {
      const sockets: { destroy(): void }[] = []
      const silent = await listen(s => { s.on('error', () => {}); sockets.push(s) })
      await expect(connect(silent.port, user, { options: { 'connection.timeout.seconds': '0.3' } })).rejects.toMatchObject({ code: 'connection-timeout' })
      const connecting = sftpSession(silent.port, sftpContext({ credentials: user })).connect(AbortSignal.timeout(200))
      await expect(connecting).rejects.toMatchObject({ code: 'canceled' })
      sockets.forEach(s => s.destroy())
      await silent.close()
    })
    it('keeps idle connections alive and notices when they are dead', async () => {
      const server = await serve()
      let frozen = false
      const proxy = await listen(client => {
        const upstream = netConnect(server.port, '127.0.0.1')
        client.on('data', d => { upstream.write(d) }).on('close', () => upstream.destroy()).on('error', () => {})
        upstream.on('data', d => { if (!frozen) client.write(d) }).on('error', () => {})
      })
      const { session } = await connect(proxy.port, user, { options: { 'connection.keepalive.seconds': '0.05' } })
      await new Promise(r => setTimeout(r, 600))
      expect(session.connected).toBe(true)
      frozen = true
      await expect(session.ping()).rejects.toMatchObject({ code: 'connection-timeout' })
      expect(session.connected).toBe(false)
      await session.close()
      await proxy.close()
    })
    it('ends all operations when the connection is lost', async () => {
      const server = await serve()
      mkdirSync(join(root, 'lost'), { recursive: true })
      const { session } = await connect(server.port)
      await session.ping()
      const { features } = session
      servers.splice(0)
      await server.stop()
      await expect.poll(() => session.connected).toBe(false)
      await expect(session.ping()).rejects.toMatchObject({ code: 'connection-lost' })
      await expect(listAll(session, { path: '/lost', type: 'directory' })).rejects.toMatchObject({ code: 'connection-lost', retriable: true })
      await expect(features.write!(file('/lost/x'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'connection-lost' })
      await session.close()
    })
    it('reports servers without SFTP', async () => {
      const server = await serve({ sftp: false })
      await expect(connect(server.port)).rejects.toMatchObject({ code: 'unsupported', message: 'The server does not offer SFTP' })
    })
    it('rejects unknown character sets', async () => {
      await expect(connect(1, user, {}, { encoding: 'nonsense' })).rejects.toMatchObject({ code: 'invalid-argument' })
    })
  })
})
