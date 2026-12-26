import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Connector, Credentials, PathRef } from '../../../src/core/contracts/index.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/smb/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { unavailable } from './servers/python.ts'
import { Smb3Server } from './servers/smb3.ts'
import type { Smb3Config } from './servers/smb3.ts'

const MiB = 1024 * 1024
const HIDDEN = 0x2, READONLY = 0x1, SYSTEM = 0x4
const DEFAULTS: Smb3Config = {
  dialects: [0x202, 0x210, 0x300, 0x302, 0x311], ciphers: [2, 1, 4, 3], signing: [2, 1, 0], require_signing: false, encrypt_session: false, guest: false, anonymous: false, guest_fallback: false,
  kerberos_only: false, credits: 512, max_size: 8 * MiB, split_replies: false, list_shares: true, share_padding: 0, copy_limits: [16, MiB, 16 * MiB], copychunk: true, delay: 0.2, tamper: null, oplocks: false, stalled: false, namespaces: {},
}
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

if (unavailable) describe.skip(`smb 3 (${unavailable})`, () => { it('is skipped', () => {}) })
else {
  const [descriptor] = protocol.descriptors
  let server: Smb3Server
  beforeAll(async () => { server = await Smb3Server.start() })
  afterAll(() => server?.stop())

  const credentials: Credentials = { username: 'tester', password: 'secret' }
  const open = async (options: TestContextOptions = {}, defaultPath = '/data', port = server.port) => {
    const context = createTestContext({ credentials, ...options })
    const session = protocol.createSession(testHost(descriptor!, { port, defaultPath }), descriptor!, context)
    await session.connect()
    return { session, context }
  }
  /** Connects, runs `fn` and checks that the client followed the protocol and left no file open. */
  const using = async (config: Smb3Config, fn: (c: Awaited<ReturnType<typeof open>>) => Promise<void>, options: TestContextOptions = {}, defaultPath = '/data') => {
    await server.set({ ...DEFAULTS, ...config })
    const c = await open(options, defaultPath)
    const failure = await fn(c).then(() => undefined, (e: unknown) => ({ e }))
    const { violations, opens } = await server.report()
    await c.session.close()
    expect(violations).toEqual([])
    if (failure) throw failure.e
    expect(opens).toBe(0)
  }
  const text = async (session: Awaited<ReturnType<typeof open>>['session'], ref: PathRef) => (await readAll(await session.features.read(ref))).toString()

  // ---- the common behaviour with every kind of protection

  const variants: { name: string; config: Smb3Config; options?: Record<string, string>; protection: 'signed' | 'encrypted' }[] = [
    { name: '2.0.2, HMAC-SHA256', config: { dialects: [0x202] }, protection: 'signed' },
    { name: '2.1, HMAC-SHA256', config: { dialects: [0x202, 0x210], require_signing: true }, protection: 'signed' },
    { name: '3.0, AES-128-CCM', config: { dialects: [0x300] }, protection: 'encrypted' },
    { name: '3.0.2, AES-CMAC', config: { dialects: [0x302] }, options: { 'smb.encrypt': 'false' }, protection: 'signed' },
    { name: '3.1.1, AES-128-GCM', config: { encrypt_session: true }, protection: 'encrypted' },
    { name: '3.1.1, AES-256-GCM, separate replies', config: { ciphers: [4], split_replies: true }, protection: 'encrypted' },
    { name: '3.1.1, AES-256-CCM', config: { ciphers: [3] }, protection: 'encrypted' },
    { name: '3.1.1, AES-128-CCM', config: { ciphers: [1] }, protection: 'encrypted' },
    { name: '3.1.1, AES-GMAC, few credits', config: { credits: 8 }, options: { 'smb.encrypt': 'false' }, protection: 'signed' },
    { name: '3.1.1, AES-CMAC', config: { signing: [1] }, options: { 'smb.encrypt': 'false' }, protection: 'signed' },
    { name: '3.1.1, HMAC-SHA256', config: { signing: [0] }, options: { 'smb.encrypt': 'false' }, protection: 'signed' },
  ]
  variants.forEach(({ name, config, options, protection }, i) => {
    conformance(`smb ${name}`, {
      root: `/data/variant${i}`,
      async connect() {
        await server.set({ ...DEFAULTS, ...config })
        await server.put('data', `variant${i}`, { directory: true })
        return (await open(options ? { options } : {})).session
      },
      async teardown() {
        const { violations, stats, opens } = await server.report()
        expect(violations).toEqual([])
        expect(opens).toBe(0)
        expect(stats[protection]).toBeGreaterThan(50)
        // Everything after the login is protected.
        expect(stats[protection === 'signed' ? 'encrypted' : 'signed']).toBe(0)
        expect(stats.auth).toEqual(['mechListMIC'])
      },
    })
  })

  describe('smb security', () => {
    it('refuses modified, unsigned and unencrypted replies', async () => {
      for (const [tamper, encrypt] of [['signature', 'false'], ['unsigned', 'false'], ['plain', 'true']] as const) {
        await server.set({ ...DEFAULTS, tamper })
        const { session } = await open({ options: { 'smb.encrypt': encrypt } }, '')
        await expect(session.features.stat(file('/data/x'))).rejects.toMatchObject({ code: 'interoperability' })
        expect(session.connected).toBe(false)
        await session.close()
      }
    })
    it('detects a downgrade of the negotiation', async () => {
      await server.set({ ...DEFAULTS, dialects: [0x300], tamper: 'downgrade' })
      const { session } = await open({}, '')
      await expect(listAll(session, folder('/data'))).rejects.toMatchObject({ message: expect.stringContaining('negotiation was modified') as string })
      await session.close()
    })
    it('signs only what is necessary without signing and encryption', async () => {
      const options = { options: { 'smb.encrypt': 'false', 'smb.sign': 'false' } }
      await using({}, async ({ session }) => {
        await listAll(session, folder('/data'))
        expect(session.encrypted).toBe(false)
        // The tree connect in 3.1.1
        expect((await server.report()).stats).toMatchObject({ signed: 1, encrypted: 0 })
      }, options)
      await using({ require_signing: true }, async ({ session }) => {
        await listAll(session, folder('/data'))
        expect((await server.report()).stats.signed).toBeGreaterThan(2)
      }, options)
    })
    it('encrypts single shares when the server demands it', async () => {
      for (const dialect of [0x300, 0x311]) {
        await using({ dialects: [dialect] }, async ({ session }) => {
          await session.features.write!(file('/data/a.txt'), bufferStream('x'), { size: 1 })
          expect((await server.report()).stats.encrypted).toBe(0)
          await session.features.write!(file('/secret/a.txt'), bufferStream('y'), { size: 1 })
          expect(await text(session, file('/secret/a.txt'))).toBe('y')
          expect((await server.report()).stats.encrypted).toBeGreaterThan(1)
          expect(session.encrypted).toBe(false)
        }, { options: { 'smb.encrypt': 'false' } })
      }
      await using({ encrypt_session: true }, async ({ session }) => { expect(session.encrypted).toBe(true) }, { options: { 'smb.encrypt': 'false' } })
      await using({}, async ({ session }) => {
        await expect(session.features.stat(file('/secret/a.txt'))).rejects.toMatchObject({ code: 'access-denied' })
      }, { options: { 'smb.encrypt.ciphers': '' } })
    })
    it('explains why a login is impossible', async () => {
      await server.set({ ...DEFAULTS, kerberos_only: true })
      await expect(open()).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('Kerberos') as string })
      await server.set({ ...DEFAULTS, dialects: [0x202] })
      await expect(open({ options: { 'smb.dialects': '3.1.1' } })).rejects.toMatchObject({ code: 'unsupported' })
    })
    it('accepts the usual forms of user names', async () => {
      for (const username of ['tester', 'CORP\\tester', 'TESTER@corp.example']) await using({}, async ({ session }) => { expect(session.connected).toBe(true) }, { credentials: { username, password: 'secret' } })
      await using({}, async ({ context }) => { expect(context.prompts).toHaveLength(1) }, { credentials: { username: 'OTHER\\tester', password: 'secret' }, answers: [credentials] })
    })
    it('logs in as guest or anonymous user', async () => {
      const anonymous = { credentials: { anonymous: true } }
      await using({ guest: true, anonymous: true }, async ({ session }) => {
        await session.features.touch!(file('/data/guest.txt'))
        expect((await server.report()).stats.auth).toEqual(['guest'])
        expect(session.encrypted).toBe(false)
      }, anonymous)
      await using({ anonymous: true }, async () => { expect((await server.report()).stats.auth).toEqual(['anonymous']) }, anonymous)
      await server.set(DEFAULTS)
      await expect(open(anonymous)).rejects.toMatchObject({ code: 'login-canceled' })
      // The server ignores the wrong password and grants guest access.
      await server.set({ ...DEFAULTS, guest_fallback: true })
      const c = createTestContext({ credentials: { username: 'tester', password: 'wrong' } })
      await expect(protocol.createSession(testHost(descriptor!, { port: server.port }), descriptor!, c).connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(c.prompts[0]!.reason).toContain('guest access')
    })
  })

  describe('smb shares', () => {
    it('lists shares over several fragments', async () => {
      await using({ share_padding: 200 }, async ({ session }) => {
        const shares = await listAll(session, folder('/'))
        expect(shares).toHaveLength(206)
        expect(shares.every(s => s.type === 'volume')).toBe(true)
        expect(shares.find(s => s.name === 'data')!.attributes).toEqual({ custom: { 'smb.comment': 'Test files' } })
        expect(shares.find(s => s.name === 'C$')!.attributes.hidden).toBe(true)
        expect(shares.some(s => s.name === 'printer' || s.name === 'IPC$')).toBe(false)
      }, {}, '')
    })
    it('adds the share of the bookmark when it exists', async () => {
      const shares = { data: {}, unlisted: { unlisted: true } }
      const own = await Smb3Server.start({ shares })
      for (const [path, expected] of [['/unlisted/folder', ['data', 'unlisted']], ['/misspelled', ['data']]] as const) {
        const { session } = await open({}, path, own.port)
        expect((await listAll(session, folder('/'))).map(s => s.name)).toEqual(expected)
        await session.close()
      }
      await own.stop()
    })
    it('asks for a share when the server lists none', async () => {
      await using({ list_shares: false }, async ({ session, context }) => {
        expect((await listAll(session, folder('/'))).map(s => s.path)).toEqual(['/data'])
        expect(context.prompts.map(p => p.title)).toEqual(['Share Name', 'Share Name'])
        await listAll(session, folder('/'))
        expect(context.prompts).toHaveLength(2)
      }, { answers: [{ username: 'wrong' }, { username: 'data' }] }, '')
      await using({ list_shares: false }, async ({ session, context }) => {
        expect((await listAll(session, folder('/'))).map(s => s.path)).toEqual(['/data'])
        expect(context.prompts).toHaveLength(0)
      })
    })
    it('reports refused shares and the free space', async () => {
      await using({}, async ({ session }) => {
        await expect(listAll(session, folder('/denied'))).rejects.toMatchObject({ code: 'access-denied' })
        await expect(session.features.touch!(file('/readonly/x'))).rejects.toMatchObject({ code: 'access-denied', path: '/readonly/x', status: 'STATUS_ACCESS_DENIED' })
        const quota = await session.features.quota!()
        expect(quota.used).toBeGreaterThanOrEqual(0)
        expect(quota.used + quota.available!).toBe(1024 * MiB - 4096)
      })
    })
  })

  describe('smb transfers', () => {
    it('uses large requests in parallel', async () => {
      const data = randomBytes(40 * MiB + 12345)
      await using({}, async ({ session }) => {
        await session.features.write!(file('/data/large'), Readable.from(data.length ? [data] : []), { size: data.length })
        expect((await server.get('data', 'large'))!.sha256).toBe(sha256(data))
        expect(sha256(await readAll(await session.features.read(file('/data/large'))))).toBe(sha256(data))
        const { stats } = await server.report()
        expect(stats.max_charge).toBe(16)
        expect(stats.max_parallel).toBeGreaterThan(48)
      })
    })
    it('works with a server that grants few credits', async () => {
      const data = randomBytes(3 * MiB + 1)
      await using({ credits: 6 }, async ({ session }) => {
        const names = ['a', 'b', 'c', 'd']
        await Promise.all(names.map(n => session.features.write!(file(`/data/few-${n}`), bufferStream(data), { size: data.length })))
        const contents = await Promise.all(names.map(async n => readAll(await session.features.read(file(`/data/few-${n}`)))))
        for (const c of contents) expect(sha256(c)).toBe(sha256(data))
      })
    })
    it('uploads small files in one round trip', async () => {
      await using({}, async ({ session }) => {
        const before = (await server.report()).stats.compounds
        const modified = Date.UTC(2019, 3, 4, 5, 6, 7), created = Date.UTC(2018, 0, 1)
        const result = await session.features.write!(file('/data/small'), bufferStream('small'), { size: 5, modified, created })
        expect(result.attributes).toMatchObject({ size: 5, modified, created })
        expect((await server.report()).stats.compounds).toBe(before + 1)
        expect(await server.get('data', 'small')).toMatchObject({ size: 5, written: modified, created })
      })
    })
    it('respects the size limits of old servers', async () => {
      const data = randomBytes(200_000)
      await using({ dialects: [0x202] }, async ({ session }) => {
        await session.features.write!(file('/data/old'), bufferStream(data), { size: data.length })
        expect(sha256(await readAll(await session.features.read(file('/data/old'))))).toBe(sha256(data))
        expect((await server.report()).stats.max_charge).toBe(1)
      })
    })
    it('resumes uploads and rejects wrong offsets', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'part', { text: '0123456789' })
        await session.features.write!(file('/data/part'), bufferStream('abc'), { size: 3, append: true, offset: 5 })
        expect(await text(session, file('/data/part'))).toBe('01234abc')
        await expect(session.features.write!(file('/data/part'), bufferStream('abc'), { size: 3, append: true, offset: 100 })).rejects.toMatchObject({ code: 'conflict' })
      })
    })
    it('fails when the source has another size or breaks', async () => {
      await using({}, async ({ session }) => {
        await expect(session.features.write!(file('/data/size'), bufferStream('abc'), { size: 4 })).rejects.toMatchObject({ code: 'interoperability' })
        await expect(session.features.write!(file('/data/size'), bufferStream(randomBytes(MiB)), { size: MiB + 1 })).rejects.toMatchObject({ code: 'interoperability' })
        const broken = () => Readable.from((async function* () { yield randomBytes(3 * MiB); throw Object.assign(new Error('disk'), { code: 'EIO' }) })())
        await expect(session.features.write!(file('/data/broken'), broken(), {})).rejects.toMatchObject({ name: 'BackendError', code: 'local-io' })
        const small = Readable.from((async function* () { yield Buffer.from('x'); throw Object.assign(new Error('disk'), { code: 'EIO' }) })())
        await expect(session.features.write!(file('/data/broken'), small, { size: 2 })).rejects.toMatchObject({ name: 'BackendError', code: 'local-io' })
      })
    })
    it('reports a full disk', async () => {
      const small = await Smb3Server.start({ capacity: 2 * MiB })
      const { session } = await open({}, '/data', small.port)
      await expect(session.features.write!(file('/data/x'), bufferStream(randomBytes(5 * MiB)), { size: 5 * MiB })).rejects.toMatchObject({ code: 'quota-exceeded' })
      expect((await small.report()).opens).toBe(0)
      await session.close()
      await small.stop()
    })
    it('closes files after reading was given up', async () => {
      await using({}, async ({ session }) => {
        await session.features.write!(file('/data/given-up'), bufferStream(randomBytes(20 * MiB)), { size: 20 * MiB })
        const unread = await session.features.read(file('/data/given-up'))
        unread.destroy()
        const started = await session.features.read(file('/data/given-up'))
        for await (const _ of started) break
        const controller = new AbortController()
        const aborted = await session.features.read(file('/data/given-up'), { signal: controller.signal })
        await expect((async () => { for await (const _ of aborted) controller.abort() })()).rejects.toMatchObject({ code: 'canceled' })
        await expect.poll(async () => (await server.report()).opens).toBe(0)
        expect(session.connected).toBe(true)
      })
    })
    it('cancels requests on which the server is still working', async () => {
      await using({ delay: 30 }, async ({ session }) => {
        await server.put('data', 'slow.txt', { text: 'slow' })
        const controller = new AbortController()
        const pending = session.features.stat(file('/data/slow.txt'), { signal: controller.signal })
        setTimeout(() => controller.abort(), 300)
        await expect(pending).rejects.toMatchObject({ code: 'canceled' })
        await expect.poll(async () => (await server.report()).stats.canceled).toBe(1)
        expect(await session.features.home()).toMatchObject({ path: '/' })
        await listAll(session, folder('/data'))
      })
    })
    it('can always be aborted when the server stalls', async () => {
      const size = 40 * MiB
      await using({}, async ({ session }) => {
        const { features } = session
        await features.write!(file('/data/stall'), bufferStream(randomBytes(size)), { size })
        await server.put('data', 'stalled/a', { text: 'a' })
        await server.put('data', 'stall4', { text: 'a' })
        /** Stalls the server while `work` is running, aborts, and expects the end long before any timeout. */
        const stall = async (work: (signal: AbortSignal, stalled: () => Promise<void>) => Promise<unknown>) => {
          const controller = new AbortController()
          let start = 0
          const running = work(controller.signal, async () => {
            await server.set({ stalled: true })
            setTimeout(() => { start = performance.now(); controller.abort() }, 50)
          })
          await expect(running).rejects.toMatchObject({ code: 'canceled' })
          expect(performance.now() - start).toBeLessThan(500)
          await server.set({ stalled: false })
          await expect.poll(async () => (await server.report()).opens).toBe(0)
        }
        await stall(async (signal, stalled) => {
          let first = true
          for await (const _ of await features.read(file('/data/stall'), { signal })) if (first) { first = false; await stalled() }
        })
        await stall(async (signal, stalled) => {
          const source = Readable.from((async function* () { yield randomBytes(5 * MiB); await stalled(); yield randomBytes(5 * MiB); await new Promise(() => undefined) })())
          await features.write!(file('/data/stall2'), source, { signal })
        })
        for (const work of [
          (signal: AbortSignal) => features.read(file('/data/stall'), { signal }),
          (signal: AbortSignal) => features.stat(file('/data/stall'), { signal }),
          (signal: AbortSignal) => (async () => { for await (const _ of features.list(folder('/data/stalled'), { signal })); })(),
          (signal: AbortSignal) => (async () => { for await (const _ of features.list(folder('/'), { signal })); })(),
          (signal: AbortSignal) => features.write!(file('/data/stall3'), bufferStream('x'), { size: 1, signal }),
          (signal: AbortSignal) => features.copy!.run(file('/data/stall'), file('/data/stall6'), { signal }),
          (signal: AbortSignal) => features.move!.run(file('/data/stall4'), file('/data/stall5'), { signal }),
          (signal: AbortSignal) => features.delete!.run([folder('/data/stalled')], { signal }),
        ]) await stall(async (signal, stalled) => { await stalled(); await work(signal) })
        // Without a signal the reader ends the stream.
        const stream = await features.read(file('/data/stall'))
        for await (const _ of stream.iterator({ destroyOnReturn: false })) break
        await server.set({ stalled: true })
        const closed = once(stream, 'close')
        const start = performance.now()
        stream.destroy()
        await closed
        expect(performance.now() - start).toBeLessThan(500)
        await server.set({ stalled: false })
        await expect.poll(async () => (await server.report()).opens).toBe(0)
        expect(session.connected).toBe(true)
      })
    })
    it('does not cancel what others wait for', async () => {
      await using({}, async ({ session }) => {
        const controller = new AbortController()
        const first = session.features.stat(folder('/readonly'), { signal: controller.signal })
        const second = session.features.stat(folder('/readonly'))
        controller.abort()
        await expect(first).rejects.toMatchObject({ code: 'canceled' })
        expect((await second).type).toBe('volume')
      })
    })
    it('waits for slow requests longer than the timeout, but not for a dead server', async () => {
      await using({ delay: 1.5 }, async ({ session }) => {
        await server.put('data', 'slow.txt', { text: 'slow' })
        expect(await text(session, file('/data/slow.txt'))).toBe('slow')
        expect((await server.report()).stats.commands.ECHO).toBeGreaterThan(0)
      }, { options: { 'connection.timeout.seconds': '0.4' } })
      const silent = createServer(() => undefined).listen(0, '127.0.0.1')
      await once(silent, 'listening')
      await expect(open({ options: { 'connection.timeout.seconds': '0.2' } }, '', (silent.address() as AddressInfo).port)).rejects.toMatchObject({ code: 'connection-timeout' })
      silent.close()
    })
    it('recognises servers that do not speak SMB 2', async () => {
      for (const [answer, message] of [['HTTP/1.1 400 Bad Request\r\n\r\n', 'does not speak SMB'], ['\0\0\0\x24\xffSMB' + 'r'.repeat(32), 'SMB 1']] as const) {
        const other = createServer(socket => { socket.on('error', () => undefined).once('data', () => socket.end(Buffer.from(answer, 'latin1'))) }).listen(0, '127.0.0.1')
        await once(other, 'listening')
        await expect(open({}, '', (other.address() as AddressInfo).port)).rejects.toMatchObject({ code: 'interoperability', message: expect.stringContaining(message) as string })
        other.close()
      }
    })
  })

  describe('smb files', () => {
    it('shows and preserves DOS attributes', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'attributes/hidden.txt', { text: 'old content', attributes: HIDDEN | SYSTEM })
        await server.put('data', 'attributes/protected.txt', { text: 'x', attributes: READONLY })
        const items = await listAll(session, folder('/data/attributes'))
        expect(items.find(i => i.name === 'hidden.txt')!.attributes).toMatchObject({ hidden: true, custom: { 'smb.attributes': 'HS' } })
        expect(items.find(i => i.name === 'protected.txt')!.attributes).toMatchObject({ writable: false, custom: { 'smb.attributes': 'R' } })
        // Windows refuses to overwrite hidden files directly.
        await session.features.write!(file('/data/attributes/hidden.txt'), bufferStream('new'), { size: 3, exists: true })
        await session.features.write!(file('/data/attributes/hidden.txt'), bufferStream('newer'), { exists: true })
        expect(await server.get('data', 'attributes/hidden.txt')).toMatchObject({ size: 5, attributes: HIDDEN | SYSTEM })
        await expect(session.features.write!(file('/data/attributes/protected.txt'), bufferStream('new'), { size: 3 })).rejects.toMatchObject({ code: 'access-denied' })
        await session.features.delete!.run([folder('/data/attributes')])
        expect(await server.get('data', 'attributes')).toBeNull()
      })
    })
    it('maps names that Windows does not allow', async () => {
      await using({}, async ({ session }) => {
        const names = ['a:b', 'what?', '<x>|"y"*', 'back\\slash', 'trailing.', 'trailing ', 'tab\there', '...']
        await session.features.mkdir!(folder('/data/names'))
        for (const n of names) await session.features.write!(file(`/data/names/${n}`), bufferStream(n), { size: Buffer.byteLength(n) })
        expect((await listAll(session, folder('/data/names'))).map(i => i.name).sort()).toEqual([...names].sort())
        for (const n of names) expect(await text(session, file(`/data/names/${n}`))).toBe(n)
        expect((await server.get('data', 'names/a\uf022b'))!.size).toBe(3)
        await expect(session.features.touch!(file('/data/names/nul\0'))).rejects.toMatchObject({ code: 'invalid-filename' })
      })
      await using({}, async ({ session }) => {
        await expect(session.features.touch!(file('/data/a:b'))).rejects.toMatchObject({ code: 'invalid-filename' })
      }, { options: { 'smb.names.map': 'false' } })
    })
    it('renames, replaces and detects conflicts', async () => {
      await using({}, async ({ session }) => {
        const { move, mkdir, touch } = session.features
        await server.put('data', 'mv/a', { text: 'a' })
        await server.put('data', 'mv/b', { text: 'b' })
        await server.put('data', 'mv/dir/inner', { text: 'inner' })
        await expect(move!.run(file('/data/mv/a'), file('/data/mv/b'))).rejects.toMatchObject({ code: 'conflict' })
        expect((await move!.run(file('/data/mv/a'), file('/data/mv/A'), { overwrite: true })).name).toBe('A')
        await move!.run(file('/data/mv/A'), file('/data/mv/dir'), { overwrite: true })
        expect(await text(session, file('/data/mv/dir'))).toBe('a')
        await expect(mkdir!(folder('/data/mv/b'))).rejects.toMatchObject({ code: 'conflict' })
        await expect(touch!(file('/data/mv/b'))).rejects.toMatchObject({ code: 'conflict' })
        await expect(session.features.read(folder('/data/mv'))).rejects.toMatchObject({ code: 'invalid-argument' })
        await expect(listAll(session, folder('/data/mv/b'))).rejects.toMatchObject({ code: 'not-found' })
        expect(move!.supported(file('/data/x'), file('/secret/x'))).toBe(false)
      })
    })
    it('deletes large trees and links without following them', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'keep/file', { text: 'keep' })
        for (let i = 0; i < 60; i++) await server.put('data', `tree/${i % 3}/${i % 5}/${i}`, { text: 'x', attributes: i % 7 ? 0 : READONLY })
        await server.put('data', 'tree/link', { directory: true, link: '..\\keep' })
        const deleted: string[] = []
        await session.features.delete!.run([folder('/data/tree')], { onDeleted: i => deleted.push(i.path) })
        expect(deleted).toEqual(['/data/tree'])
        expect(await server.get('data', 'tree')).toBeNull()
        expect(await server.get('data', 'keep/file')).not.toBeNull()
        await expect(session.features.delete!.run([file('/data/tree')])).rejects.toMatchObject({ code: 'not-found' })
      })
    })
    it('reads folders with thousands of files in pages', async () => {
      await using({}, async ({ session }) => {
        for (let i = 0; i < 2500; i++) await server.put('data', `pages/some file name ${i}`)
        let chunks = 0
        const names = new Set<string>()
        for await (const chunk of session.features.list(folder('/data/pages'))) { chunks++; for (const i of chunk) names.add(i.name) }
        expect(names.size).toBe(2500)
        expect(chunks).toBeGreaterThan(1)
        // Given up after the first page.
        for await (const _ of session.features.list(folder('/data/pages'))) break
      })
    })
  })

  describe('smb copies', () => {
    it('copies on the server within its limits', async () => {
      const data = randomBytes(5 * MiB + 77)
      await using({ copy_limits: [4, 256 * 1024, MiB] }, async ({ session }) => {
        const modified = Date.UTC(2020, 5, 5)
        await session.features.write!(file('/data/original'), bufferStream(data), { size: data.length, modified })
        const { stats: before } = await server.report()
        const copy = await session.features.copy!.run(file('/data/original'), file('/secret/copy'))
        expect(copy.attributes).toMatchObject({ size: data.length, modified })
        expect((await server.get('secret', 'copy'))!.sha256).toBe(sha256(data))
        expect((await server.report()).stats.commands.READ).toBe(before.commands.READ)
        await expect(session.features.copy!.run(file('/data/original'), file('/secret/copy'))).rejects.toMatchObject({ code: 'conflict' })
        await expect(session.features.copy!.run(file('/data/original'), file('/data/Original'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
        expect((await server.get('data', 'original'))!.size).toBe(data.length)
      })
    })
    it('copies through the client when the server cannot', async () => {
      const data = randomBytes(3 * MiB)
      await using({ copychunk: false }, async ({ session }) => {
        await session.features.write!(file('/data/original2'), bufferStream(data), { size: data.length })
        await session.features.copy!.run(file('/data/original2'), file('/data/copy2'))
        expect((await server.get('data', 'copy2'))!.sha256).toBe(sha256(data))
      })
    })
  })

  describe('smb links and DFS', () => {
    for (const dialect of [0x210, 0x311]) it(`shows and follows symbolic links, dialect ${dialect.toString(16)}`, async () => {
      await using({ dialects: [dialect] }, async ({ session }) => {
        await server.put('data', 'links/real/file.txt', { text: 'linked' })
        await server.put('data', 'links/relative', { directory: true, link: '..\\links\\real' })
        await server.put('data', 'links/to-file', { link: 'real\\file.txt' })
        await server.put('data', 'links/absolute', { directory: true, link: '\\\\127.0.0.1\\data\\links\\real', relative: false })
        await server.put('data', 'links/drive', { directory: true, link: '\\??\\C:\\Temp', relative: false })
        await server.put('data', 'links/elsewhere', { directory: true, link: '\\\\evil.example\\share', relative: false })
        await server.put('data', 'links/loop', { link: 'loop' })
        const items = Object.fromEntries((await listAll(session, folder('/data/links'))).map(i => [i.name, i]))
        expect(items.relative).toMatchObject({ type: 'symlink', linkTarget: '../links/real', linkTargetType: 'directory' })
        expect(items['to-file']).toMatchObject({ type: 'symlink', linkTarget: 'real/file.txt', linkTargetType: 'file' })
        expect(items.real!.type).toBe('directory')
        expect((await session.features.stat(items['to-file']!)).type).toBe('symlink')
        expect(await text(session, items['to-file']!)).toBe('linked')
        for (const n of ['relative', 'absolute']) {
          expect((await listAll(session, items[n]!)).map(i => i.path)).toEqual([`/data/links/${n}/file.txt`])
          expect(await text(session, file(`/data/links/${n}/file.txt`))).toBe('linked')
        }
        // Links on the way to both ends of a move
        await server.put('data', 'links/real/move me', { text: 'moved' })
        await session.features.move!.run(file('/data/links/relative/move me'), file('/data/links/absolute/moved'))
        expect((await server.get('data', 'links/real/moved'))!.size).toBe(5)
        await session.features.delete!.run([file('/data/links/relative/moved')])
        await expect(listAll(session, items.drive!)).rejects.toMatchObject({ code: 'not-found' })
        // The login must not be sent to servers that a link names.
        await expect(listAll(session, items.elsewhere!)).rejects.toMatchObject({ code: 'unsupported' })
        await expect(session.features.read(items.loop!)).rejects.toMatchObject({ code: 'not-found' })
      })
    })
    it('follows DFS links inside of the server and to another one', async () => {
      const second = await Smb3Server.start()
      await second.put('data', 'team/report.txt', { text: 'from the second server' })
      const direct = createConnector({ trust: { verify: async () => true }, timeout: 5000 })
      const connector: Connector = { ...direct, connect: o => direct.connect(o.host === 'files2' ? { ...o, host: '127.0.0.1', port: second.port } : o) }
      await using({}, async ({ session }) => {
        await server.put('data', 'target/a.txt', { text: 'same server' })
        await server.put('dfs', 'plain/b.txt', { text: 'in the namespace' })
        await server.put('dfs', 'links/local', { directory: true, referral: ['\\127.0.0.1\\data\\target'] })
        await server.put('dfs', 'links/remote', { directory: true, referral: ['\\offline\\data', '\\files2\\data\\team'] })
        expect(await text(session, file('/dfs/plain/b.txt'))).toBe('in the namespace')
        expect((await listAll(session, folder('/dfs/links'))).map(i => [i.name, i.type])).toEqual([['local', 'directory'], ['remote', 'directory']])
        expect((await listAll(session, folder('/dfs/links/local'))).map(i => i.path)).toEqual(['/dfs/links/local/a.txt'])
        expect(await text(session, file('/dfs/links/remote/report.txt'))).toBe('from the second server')
        await session.features.write!(file('/dfs/links/remote/new.txt'), bufferStream('new'), { size: 3 })
        expect((await second.get('data', 'team/new.txt'))!.size).toBe(3)
        await session.features.copy!.run(file('/dfs/links/remote/new.txt'), file('/dfs/links/local/copy.txt'))
        expect((await server.get('data', 'target/copy.txt'))!.size).toBe(3)
        await expect(session.features.move!.run(file('/dfs/links/remote/new.txt'), file('/dfs/plain/new.txt'))).rejects.toMatchObject({ code: 'unsupported' })
        // Referrals are remembered.
        const { stats } = await server.report()
        await session.features.stat(file('/dfs/links/remote/report.txt'))
        expect((await server.report()).stats.commands.IOCTL).toBe(stats.commands.IOCTL)
      }, { connector })
      expect((await second.report()).violations).toEqual([])
      await second.stop()
    })
    it('gives up connecting to a DFS target on request', async () => {
      const direct = createConnector({ trust: { verify: async () => true }, timeout: 5000 })
      const connector: Connector = { ...direct, connect: o => o.host === 'black-hole' ? new Promise(() => undefined) : direct.connect(o) }
      await using({}, async ({ session }) => {
        await server.put('dfs', 'links/hole', { directory: true, referral: ['\\\\black-hole\\data'] })
        const signal = AbortSignal.timeout(200)
        await expect(session.features.stat(file('/dfs/links/hole/x'), { signal })).rejects.toMatchObject({ code: 'canceled' })
      }, { connector })
    })
    it('resolves domain-based namespaces', async () => {
      await using({ namespaces: { '127.0.0.1\\public': ['\\127.0.0.1\\data'] } }, async ({ session }) => {
        await server.put('data', 'ns.txt', { text: 'namespace' })
        expect(await text(session, file('/public/ns.txt'))).toBe('namespace')
      }, {}, '')
      await using({}, async ({ session }) => { await expect(session.features.stat(file('/public/ns.txt'))).rejects.toMatchObject({ code: 'not-found' }) }, {}, '')
    })
  })

  describe('smb versions and locks', () => {
    const day = Date.UTC(2024, 0, 1)
    it('offers previous versions from snapshots', async () => {
      const volume = await Smb3Server.start()
      await volume.put('data', 'doc/v.txt', { text: 'one', written: day })
      await volume.snapshot('data', day + 1000)
      await volume.snapshot('data', day + 2000)
      await volume.put('data', 'doc/v.txt', { text: 'second', written: day + 5000 })
      await volume.snapshot('data', day + 6000)
      await volume.put('data', 'doc/v.txt', { text: 'current text', written: day + 9000 })
      const { session } = await open({}, '/data', volume.port)
      const { versioning } = session.features
      const versions = await versioning!.versions(file('/data/doc/v.txt'))
      expect(versions.map(v => [v.versionId, v.attributes.size, v.attributes.previousVersion])).toEqual([['@GMT-2024.01.01-00.00.06', 6, true], ['@GMT-2024.01.01-00.00.02', 3, true]])
      expect(await text(session, versions[1]!)).toBe('one')
      expect(await session.features.stat(versions[0]!)).toMatchObject({ versionId: versions[0]!.versionId, attributes: { modified: day + 5000 } })
      expect((await listAll(session, { ...folder('/data/doc'), versionId: versions[1]!.versionId! }))[0]).toMatchObject({ versionId: versions[1]!.versionId, attributes: { size: 3, previousVersion: true } })
      expect(versioning!.deletable).toBe(false)
      await expect(session.features.delete!.run([versions[0]!])).rejects.toMatchObject({ code: 'unsupported' })
      await versioning!.revert!(versions[1]!)
      expect(await text(session, file('/data/doc/v.txt'))).toBe('one')
      await expect(session.features.stat({ ...file('/data/doc/v.txt'), versionId: 'nonsense' })).rejects.toMatchObject({ code: 'invalid-argument' })
      await session.close()
      // With `.duckversions` in use, snapshots take precedence only where they exist.
      const own = { options: { 'versioning.enable': 'true' } }
      const a = await open(own, '/data', volume.port)
      expect(a.session.features.versioning).toBeDefined()
      await a.session.close()
      const b = await open(own, '/secret', volume.port)
      expect(b.session.features.versioning).toBeUndefined()
      await b.session.close()
      expect((await volume.report()).violations).toEqual([])
      await volume.stop()
    })
    it('locks files against changes by others', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'locked.txt', { text: 'before the change' })
        const other = await open()
        const f = file('/data/locked.txt')
        const token = await session.features.lock!.lock(f)
        await expect(other.session.features.lock!.lock(f)).rejects.toMatchObject({ code: 'locked' })
        await expect(other.session.features.write!(f, bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'locked' })
        await expect(other.session.features.delete!.run([f])).rejects.toMatchObject({ code: 'locked' })
        expect(await text(other.session, f)).toBe('before the change')
        // Another session of this application may use the lock.
        expect((await other.session.features.write!(f, bufferStream('after'), { size: 5, lockToken: token })).attributes.size).toBe(5)
        expect(await text(other.session, f)).toBe('after')
        await session.features.lock!.unlock(f, token)
        await other.session.features.write!(f, bufferStream('free'), { size: 4 })
        await expect(session.features.lock!.unlock(f, token)).rejects.toMatchObject({ code: 'not-found' })
        await other.session.close()
      })
    })
    it('forgets locks of a lost connection', async () => {
      await server.set(DEFAULTS)
      await server.put('data', 'lost-lock.txt', { text: 'x' })
      const f = file('/data/lost-lock.txt')
      const { session } = await open()
      const token = await session.features.lock!.lock(f)
      await server.interrupt('disconnect')
      await expect.poll(() => session.connected).toBe(false)
      const other = await open()
      await expect.poll(async () => (await server.get('data', 'lost-lock.txt'))!.opens).toBe(0)
      await other.session.features.write!(f, bufferStream('new'), { size: 3, lockToken: token })
      expect((await server.get('data', 'lost-lock.txt'))!.size).toBe(3)
      await other.session.features.lock!.unlock(f, token)
      await other.session.close()
      await session.close()
    })
    it('acknowledges oplock breaks', async () => {
      await using({ oplocks: true }, async ({ session }) => {
        await server.put('data', 'oplock.txt', { text: 'shared' })
        const token = await session.features.lock!.lock(file('/data/oplock.txt'))
        expect(await text(session, file('/data/oplock.txt'))).toBe('shared')
        await session.features.lock!.unlock(file('/data/oplock.txt'), token)
        expect((await server.report()).stats.oplock_acks).toBeGreaterThan(0)
      })
    })
  })

  describe('smb interruptions', () => {
    it('logs in again when the session expires, also during a transfer', async () => {
      const data = randomBytes(30 * MiB)
      await using({}, async ({ session }) => {
        await session.features.write!(file('/data/expiring'), bufferStream(data), { size: data.length })
        await server.interrupt('expire')
        expect((await session.features.stat(file('/data/expiring'))).attributes.size).toBe(data.length)
        const stream = await session.features.read(file('/data/expiring'))
        const parts: Buffer[] = []
        for await (const chunk of stream as AsyncIterable<Buffer>) { if (!parts.length) await server.interrupt('expire'); parts.push(chunk) }
        expect(sha256(Buffer.concat(parts))).toBe(sha256(data))
        expect((await server.report()).stats.auth).toHaveLength(3)
      })
    })
    it('connects shares again', async () => {
      await using({}, async ({ session }) => {
        await listAll(session, folder('/data'))
        await server.interrupt('forget_trees')
        await listAll(session, folder('/data'))
      })
    })
    it('reports lost connections and connects again', async () => {
      await server.set(DEFAULTS)
      const { session } = await open()
      for (const how of ['disconnect', 'delete_sessions'] as const) {
        expect(session.connected).toBe(true)
        await server.interrupt(how)
        await expect(session.features.stat(folder('/data'))).rejects.toMatchObject({ code: 'connection-lost' })
        expect(session.connected).toBe(false)
        await expect(session.ping!()).rejects.toMatchObject({ code: 'connection-lost' })
        await session.connect()
        await session.ping!()
      }
      await session.close()
      await expect(session.features.stat(folder('/data'))).rejects.toMatchObject({ code: 'connection-lost' })
    })
  })
}
