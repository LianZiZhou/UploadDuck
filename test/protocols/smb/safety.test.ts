import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Connector, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { client, DEFAULTS, MiB, sha256, text } from './servers/harness.ts'
import { unavailable } from './servers/python.ts'
import { Smb3Server } from './servers/smb3.ts'

const READONLY = 0x1, HIDDEN = 0x2

/** Data must survive failures, interruptions and unusual servers. */
if (unavailable) describe.skip(`smb safety (${unavailable})`, () => { it('is skipped', () => {}) })
else {
  let server: Smb3Server
  beforeAll(async () => { server = await Smb3Server.start() })
  afterAll(() => server?.stop())
  const { open, using } = client(() => server)
  const replace = { overwrite: true }

  describe('smb replacement of files and folders', () => {
    it('keeps a folder until its replacement has arrived', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'swap/dir/inner', { text: 'precious' })
        await server.put('data', 'swap/new', { text: 'new' })
        const other = await open()
        const token = await other.session.features.lock!.lock(file('/data/swap/new'))
        await expect(session.features.move!.run(file('/data/swap/new'), file('/data/swap/dir'), replace)).rejects.toMatchObject({ code: 'locked' })
        expect((await server.get('data', 'swap/dir/inner'))?.size).toBe(8)
        await other.session.features.lock!.unlock(file('/data/swap/new'), token)
        // Windows moves no folder in which a file is open, neither the new nor the old one.
        await server.put('data', 'swap/dir/second', { text: 'precious' })
        await server.put('data', 'swap/source/file', { text: 'x' })
        for (const path of ['/data/swap/source/file', '/data/swap/dir/inner']) {
          const inner = await other.session.features.lock!.lock(file(path))
          await expect(session.features.move!.run(folder('/data/swap/source'), folder('/data/swap/dir'), replace)).rejects.toMatchObject({ name: 'BackendError', message: expect.stringContaining('in use') as string })
          expect((await server.names('data', 'swap')).sort()).toEqual(['dir', 'new', 'source'])
          expect((await server.names('data', 'swap/dir')).sort()).toEqual(['inner', 'second'])
          await other.session.features.lock!.unlock(file(path), inner)
        }
        await session.features.delete!.run([folder('/data/swap/source')])
        await other.session.close()
        await session.features.move!.run(file('/data/swap/new'), file('/data/swap/dir'), replace)
        expect(await server.names('data', 'swap')).toEqual(['dir'])
        expect(await text(session, file('/data/swap/dir'))).toBe('new')
      })
    })
    it('does not delete the source together with a folder above it', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'above/dir/file', { text: 'precious' })
        await server.put('data', 'above/link', { directory: true, link: 'dir' })
        for (const path of ['/data/above/dir/file', '/data/above/link/file']) {
          await expect(session.features.move!.run(file(path), file('/data/above/dir'), replace)).rejects.toMatchObject({ name: 'BackendError' })
          expect((await server.get('data', 'above/dir/file'))?.size).toBe(8)
        }
        expect(await server.names('data', 'above')).toHaveLength(2)
      })
    })
    it('explains why an open file cannot be replaced', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'busy/a', { text: 'a' })
        await server.put('data', 'busy/b', { text: 'b' })
        const reading = await session.features.read(file('/data/busy/b'))
        // Reading shares everything, and still Windows does not replace the file.
        const other = await open()
        const token = await other.session.features.lock!.lock(file('/data/busy/b'))
        await expect(session.features.move!.run(file('/data/busy/a'), file('/data/busy/b'), replace)).rejects.toMatchObject({ code: 'locked' })
        await other.session.features.lock!.unlock(file('/data/busy/b'), token)
        await other.session.close()
        await readAll(reading)
        await server.put('data', 'busy/protected', { text: 'c', attributes: READONLY })
        await expect(session.features.move!.run(file('/data/busy/a'), file('/data/busy/protected'), replace)).rejects.toMatchObject({ code: 'access-denied' })
      })
    })
    it('keeps the old contents when a copy fails', async () => {
      const day = Date.UTC(2024, 0, 1)
      const small = await Smb3Server.start({ capacity: 4 * MiB })
      const { session } = await open({}, '/data', small.port)
      const old = randomBytes(2 * MiB), current = randomBytes(1 * MiB), filler = randomBytes(1.5 * MiB)
      const f = file('/data/dir/doc')
      await session.features.mkdir!(folder('/data/dir'))
      await session.features.write!(f, bufferStream(old), { size: old.length, modified: day })
      await small.snapshot('data', day + 1000)
      await session.features.write!(f, bufferStream(current), { size: current.length })
      await session.features.write!(file('/data/filler'), bufferStream(filler), { size: filler.length })
      const [version] = await session.features.versioning!.versions(f)
      await expect(session.features.versioning!.revert!(version!)).rejects.toMatchObject({ code: 'quota-exceeded' })
      expect((await small.get('data', 'dir/doc'))!.sha256).toBe(sha256(current))
      expect(await small.names('data', 'dir')).toEqual(['doc'])
      await session.features.delete!.run([file('/data/filler')])
      await session.features.versioning!.revert!(version!)
      expect((await small.get('data', 'dir/doc'))!.sha256).toBe(sha256(old))
      expect(await small.names('data', 'dir')).toEqual(['doc'])
      await session.close()
      expect(await small.report()).toMatchObject({ violations: [], opens: 0 })
      await small.stop()
    })
    it('does not empty a file that is copied to itself through a link', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'self/real/file', { text: 'precious' })
        await server.put('data', 'self/link', { directory: true, link: 'real' })
        await session.features.copy!.run(file('/data/self/real/file'), file('/data/self/link/file'), replace).catch(() => undefined)
        expect(await text(session, file('/data/self/real/file'))).toBe('precious')
        expect(await server.names('data', 'self/real')).toEqual(['file'])
      })
    })
    it('keeps permissions and attributes of a replaced file', async () => {
      // A protected list without entries: nobody but the owner has access.
      const security = '010004900000000000000000000000001400000002000800' + '00000000'
      await using({}, async ({ session }) => {
        await server.put('data', 'acl/source', { text: 'new contents' })
        await server.put('data', 'acl/target', { text: 'old', attributes: HIDDEN, security })
        const { created } = (await server.get('data', 'acl/target'))!
        await session.features.copy!.run(file('/data/acl/source'), file('/data/acl/target'), replace)
        expect(await server.get('data', 'acl/target')).toMatchObject({ size: 12, security, created })
        expect((await server.get('data', 'acl/target'))!.attributes & HIDDEN).toBe(HIDDEN)
        await server.put('data', 'acl/folder/x')
        await expect(session.features.copy!.run(file('/data/acl/source'), file('/data/acl/folder'), replace)).rejects.toMatchObject({ code: 'conflict' })
        expect(await server.names('data', 'acl')).toEqual(['source', 'target', 'folder'])
      })
    })
    it('never replaces a file by one with other permissions', async () => {
      const security = '010004900000000000000000000000001400000002000800' + '00000000'
      for (const copychunk of [true, false]) await using({ permissions: false, copychunk }, async ({ session }) => {
        await server.put('data', 'unknown/source', { text: 'new' })
        await server.put('data', 'unknown/target', { text: 'the old contents', security })
        await session.features.copy!.run(file('/data/unknown/source'), file('/data/unknown/target'), replace)
        expect(await server.get('data', 'unknown/target')).toMatchObject({ size: 3, security })
        // The same file under two names stays intact.
        await server.put('data', 'unknown/link', { directory: true, link: '../unknown'.replace('/', '\\') })
        await session.features.copy!.run(file('/data/unknown/source'), file('/data/unknown/link/source'), replace)
        expect(await text(session, file('/data/unknown/source'))).toBe('new')
        await session.features.delete!.run([folder('/data/unknown')])
      })
      await using({ permissions: 'fixed' }, async ({ session }) => {
        await server.put('data', 'fixed/source', { text: 'new' })
        await server.put('data', 'fixed/target', { text: 'old', security })
        await expect(session.features.copy!.run(file('/data/fixed/source'), file('/data/fixed/target'), replace)).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('permissions') as string })
        expect((await server.get('data', 'fixed/target'))!.size).toBe(3)
        expect(await server.names('data', 'fixed')).toEqual(['source', 'target'])
        await session.features.delete!.run([folder('/data/fixed')])
      })
    })
  })

  describe('smb incomplete transfers', () => {
    /** The file on the server must be a beginning of `data`. */
    const expectPrefix = async (path: string, data: Buffer) => {
      const { size, sha256: actual } = (await server.get('data', path))!
      expect(actual).toBe(sha256(data.subarray(0, size)))
      return size
    }
    it('leaves no gap behind a write that failed', async () => {
      const data = randomBytes(20 * MiB)
      await using({ fail_write: 5 * MiB + 1 }, async ({ session }) => {
        await expect(session.features.write!(file('/data/gap'), bufferStream(data), { size: data.length })).rejects.toMatchObject({ code: 'quota-exceeded' })
        expect(await expectPrefix('gap', data)).toBe(5 * MiB)
      })
    })
    it('leaves no gap after an abort', async () => {
      const data = randomBytes(20 * MiB)
      await using({ fail_write: 9 * MiB }, async ({ session }) => {
        const controller = new AbortController()
        let sent = 0
        const source = Readable.from((async function* () { for (; sent < data.length; sent += MiB) { if (sent === 10 * MiB) controller.abort(); yield data.subarray(sent, sent + MiB) } })())
        await expect(session.features.write!(file('/data/aborted'), source, { size: data.length, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
        await expect.poll(async () => (await server.report()).opens).toBe(0)
        await expectPrefix('aborted', data)
      })
    })
    it('can be aborted while the source delivers nothing', async () => {
      await using({}, async ({ session }) => {
        for (const size of [10, 10 * MiB]) {
          const source = Readable.from((async function* () { yield Buffer.from('x'); await new Promise(() => undefined) })())
          const start = performance.now()
          await expect(session.features.write!(file('/data/blocked'), source, { size, signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: 'canceled' })
          expect(performance.now() - start).toBeLessThan(500)
        }
        await expect.poll(async () => (await server.report()).opens).toBe(0)
      })
    })
    it('waits for requests that are still being executed before it cuts the file', async () => {
      const data = randomBytes(20 * MiB)
      await using({ slow_write: 3 * MiB }, async ({ session }) => {
        const controller = new AbortController()
        const source = Readable.from((async function* () { for (let i = 0; i < 12; i++) yield data.subarray(i * MiB, (i + 1) * MiB); await new Promise(resolve => setTimeout(resolve, 100)); controller.abort(); await new Promise(() => undefined) })())
        const start = performance.now()
        await expect(session.features.write!(file('/data/overtaken'), source, { size: data.length, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
        expect(performance.now() - start).toBeLessThan(450)
        await expect.poll(async () => (await server.report()).opens, { timeout: 5000 }).toBe(0)
        // The slow request must not arrive afterwards.
        await new Promise(resolve => setTimeout(resolve, 600))
        expect(await expectPrefix('overtaken', data)).toBe(3 * MiB)
      })
    })
    it('continues an upload before the gap that a lost connection has left', async () => {
      const data = randomBytes(24 * MiB)
      await server.set({ ...DEFAULTS, lose_write: 6 * MiB })
      const f = file('/data/lost')
      const first = await open()
      await expect(first.session.features.write!(f, bufferStream(data), { size: data.length })).rejects.toMatchObject({ code: 'connection-lost' })
      await first.session.close()
      await server.set(DEFAULTS)
      const { session } = await open()
      const size = (await session.features.stat(f)).attributes.size!
      expect(size).toBeGreaterThan(6 * MiB)
      const append = (offset: number) => session.features.write!(f, bufferStream(data.subarray(offset)), { size: data.length - offset, append: true, offset })
      // The transfer engine understands this answer and starts there.
      const { status } = await append(size).then(() => { throw new Error('appended behind a gap') }, (e: { code: string; status: string }) => { expect(e.code).toBe('conflict'); return e })
      const offset = Number(/^resume:(\d+)$/.exec(status)![1])
      expect(offset).toBeLessThanOrEqual(6 * MiB)
      await append(offset)
      expect((await server.get('data', 'lost'))!.sha256).toBe(sha256(data))
      await session.close()
    })
    it('does not pass over missing data when a file becomes shorter', async () => {
      const data = randomBytes(30 * MiB)
      await using({}, async ({ session }) => {
        await session.features.write!(file('/data/shrinking'), bufferStream(data), { size: data.length })
        const stream = await session.features.read(file('/data/shrinking'))
        const parts: Buffer[] = []
        await expect((async () => {
          for await (const chunk of stream as AsyncIterable<Buffer>) { if (!parts.length) await server.resize('data', 'shrinking', 12 * MiB + 5); parts.push(chunk) }
        })()).rejects.toMatchObject({ code: 'retriable' })
        const received = Buffer.concat(parts)
        expect(received.equals(data.subarray(0, received.length))).toBe(true)
      })
    })
    it('handles files above 4 GiB', async () => {
      const GiB = 1024 * MiB, size = 5 * GiB
      const large = await Smb3Server.start({ capacity: 16 * GiB })
      await client(() => large).using({}, async ({ session }) => {
        await large.put('data', 'huge', { hole: size })
        const f = file('/data/huge')
        expect((await session.features.stat(f)).attributes.size).toBe(size)
        await session.features.write!(f, bufferStream('the end'), { size: 7, append: true, offset: size })
        expect((await listAll(session, folder('/data'))).find(i => i.name === 'huge')!.attributes.size).toBe(size + 7)
        expect((await readAll(await session.features.read(f, { offset: size - 2 }))).toString()).toBe('\0\0the end')
        expect((await readAll(await session.features.read(f, { offset: size + 4, length: 2 }))).toString()).toBe('en')
        expect((await readAll(await session.features.read(f, { offset: 4 * GiB - 5, length: 3 * MiB }))).equals(Buffer.alloc(3 * MiB))).toBe(true)
        await session.features.write!(f, bufferStream('X'), { size: 1, append: true, offset: size + 4 })
        expect((await readAll(await session.features.read(f, { offset: size }))).toString()).toBe('the X')
      })
      await large.stop()
    })
    it('does not create a file when there is nothing to append to', async () => {
      await using({}, async ({ session }) => {
        await expect(session.features.write!(file('/data/nothing-there'), bufferStream('abc'), { size: 3, append: true, offset: 5 })).rejects.toMatchObject({ name: 'BackendError' })
        expect(await server.get('data', 'nothing-there')).toBeNull()
      })
    })
    it('uses a lock only for the file that it belongs to', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'lock/a', { text: 'precious' })
        const token = await session.features.lock!.lock(file('/data/lock/a'))
        await session.features.write!(file('/data/lock/b'), bufferStream('other'), { size: 5, lockToken: token })
        expect((await server.get('data', 'lock/a'))!.size).toBe(8)
        expect((await server.get('data', 'lock/b'))!.size).toBe(5)
        await session.features.lock!.unlock(file('/data/lock/a'), token)
      })
    })
  })

  describe('smb deletion', () => {
    it('asks for other targets when the server of a DFS link is gone', async () => {
      const direct = createConnector({ trust: { verify: async () => true }, timeout: 5000 })
      const [a, b] = [await Smb3Server.start(), await Smb3Server.start()]
      const ports: Record<string, number> = { filesa: a.port, filesb: b.port }
      const connector: Connector = { ...direct, connect: o => direct.connect(ports[o.host] ? { ...o, host: '127.0.0.1', port: ports[o.host]! } : o) }
      for (const s of [a, b]) await s.put('data', 'team/file', { text: s === a ? 'a' : 'b' })
      await using({}, async ({ session }) => {
        await server.put('dfs', 'failover', { directory: true, referral: ['\\filesa\\data\\team', '\\filesb\\data\\team'] })
        const f = file('/dfs/failover/file')
        expect(await text(session, f)).toBe('a')
        await a.stop()
        await expect.poll(async () => text(session, f).catch(() => '')).toBe('b')
      }, { connector })
      await b.stop()
    })
    it('never deletes what a DFS link leads to', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'behind-the-link', { text: 'precious' })
        await server.put('dfs', 'space/sub/file', { text: 'x' })
        await server.put('dfs', 'space/link', { directory: true, referral: ['\\127.0.0.1\\data'] })
        // Also when the target of the link is known already.
        for (let i = 0; i < 2; i++) {
          await expect(session.features.delete!.run([folder('/dfs/space/link')])).rejects.toMatchObject({ code: 'unsupported' })
          await expect(session.features.move!.run(folder('/dfs/space/link'), folder('/dfs/space/renamed'))).rejects.toMatchObject({ code: 'unsupported' })
          await expect(session.features.delete!.run([folder('/dfs/space')])).rejects.toMatchObject({ code: 'unsupported' })
          expect((await server.get('data', 'behind-the-link'))?.size).toBe(8)
          expect((await server.get('dfs', 'space/sub/file'))?.size).toBe(1)
          expect((await listAll(session, folder('/dfs/space/link'))).map(x => x.name)).toContain('behind-the-link')
        }
        // Everything below the link belongs to the target.
        await session.features.delete!.run([file('/dfs/space/link/behind-the-link')])
        expect(await server.get('data', 'behind-the-link')).toBeNull()
      })
    })
    it('leaves a protected file protected when it cannot be deleted', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'kept-protected', { text: 'x', attributes: READONLY })
        const reading = await session.features.read(file('/data/kept-protected'))
        await readAll(reading)
        await session.features.delete!.run([file('/data/kept-protected')])
        expect(await server.get('data', 'kept-protected')).toBeNull()
      })
    })
    it('leaves no file open when the server fails the rest of a chain', async () => {
      await using({ strict_chains: true }, async ({ session }) => {
        const { features } = session
        await server.put('data', 'strict/a/b', { text: 'x', attributes: READONLY })
        await server.put('data', 'strict/c', { text: 'c' })
        await expect(features.delete!.run([file('/data/strict/a')])).rejects.toMatchObject({ code: 'conflict' })
        await expect(features.move!.run(file('/data/strict/c'), file('/data/strict/a'))).rejects.toMatchObject({ code: 'conflict' })
        await expect.poll(async () => (await server.report()).opens).toBe(0)
        await features.delete!.run([folder('/data/strict')])
        expect(await server.get('data', 'strict')).toBeNull()
      })
    })
  })

  describe('smb names', () => {
    it('tells similar names apart', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'similar/a.txt', { text: 'precious' })
        await server.put('data', 'similar/a\uf029txt', { text: 'odd' })
        await server.put('data', 'similar/b.', { text: 'dot' })
        await server.put('data', 'similar/c.\uf029', { text: 'two dots' })
        const items = await listAll(session, folder('/data/similar'))
        expect(new Set(items.map(i => i.path)).size).toBe(4)
        const contents = await Promise.all(items.map(i => text(session, i)))
        expect(contents.sort()).toEqual(['dot', 'odd', 'precious', 'two dots'])
        await session.features.delete!.run(items.filter(i => i.name !== 'a.txt'))
        expect(await server.names('data', 'similar')).toEqual(['a.txt'])
      })
    })
    it('does not address streams of other files', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'stream.txt', { text: 'precious' })
        for (const path of ['/data/stream.txt:hidden', '/data/stream.txt::$DATA']) {
          await expect(session.features.write!(file(path), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'invalid-filename' })
          await expect(session.features.delete!.run([file(path)])).rejects.toMatchObject({ code: 'invalid-filename' })
        }
      }, { options: { 'smb.names.map': 'false' } })
    })
    it('writes one line per request to the log', async () => {
      await using({}, async ({ session, context }) => {
        await session.features.touch!(file('/data/line\nbreak'))
        expect(context.lines.every(l => !/[\r\n]/.test(l.line))).toBe(true)
      })
    })
    it('ignores names that would lead to another folder', async () => {
      await using({}, async ({ session }) => {
        await server.put('data', 'evil/inside/good', { text: 'x' })
        await server.put('data', 'evil/inside/..\\..\\kept', { text: 'x' })
        await server.put('data', 'kept', { text: 'precious' })
        const unreadable: string[] = []
        const items: RemoteItem[] = []
        for await (const chunk of session.features.list(folder('/data/evil/inside'), { onUnreadable: e => unreadable.push(e.reason) })) items.push(...chunk)
        expect(items.map(i => i.name)).toEqual(['good'])
        expect(unreadable).toHaveLength(1)
        await expect(session.features.delete!.run([folder('/data/evil')])).rejects.toMatchObject({ code: 'invalid-filename' })
        expect((await server.get('data', 'kept'))?.size).toBe(8)
        expect((await server.get('data', 'evil/inside/good'))?.size).toBe(1)
      })
    })
  })

  describe('smb sessions', () => {
    it('ends the session when a renewed login is refused', async () => {
      await server.set(DEFAULTS)
      const { session } = await open()
      await listAll(session, folder('/data'))
      await server.set({ reject_logins: true })
      await server.interrupt('expire')
      const attempts = await Promise.allSettled([1, 2, 3].map(() => session.features.stat(folder('/data'))))
      expect(attempts.map(a => a.status)).toEqual(['rejected', 'rejected', 'rejected'])
      expect(session.connected).toBe(false)
      await expect(session.features.stat(folder('/data'))).rejects.toMatchObject({ code: 'connection-lost' })
      // Repeated attempts would lock the account.
      expect((await server.report()).stats.commands.SESSION_SETUP).toBe(2)
      await session.close()
    })
    it('continues when the session expires within a chain', async () => {
      const f = file('/data/expire/a')
      const work: [string, string, (session: Session) => Promise<unknown>][] = [
        ['touch', 'CREATE', s => s.features.touch!(file('/data/expire/new'))],
        ['read', 'CREATE', s => text(s, f)], ['read', 'READ', s => text(s, f)],
        ['list', 'CREATE', s => listAll(s, folder('/data/expire'))], ['list', 'QUERY_DIRECTORY', s => listAll(s, folder('/data/expire'))],
        ['write', 'CREATE', s => s.features.write!(f, bufferStream('again'), { size: 5 })], ['write', 'WRITE', s => s.features.write!(f, bufferStream('again'), { size: 5 })],
        ['move', 'CREATE', s => s.features.move!.run(f, file('/data/expire/b'))], ['move', 'SET_INFO', s => s.features.move!.run(f, file('/data/expire/b'))],
        ['delete', 'CREATE', s => s.features.delete!.run([f])], ['delete', 'SET_INFO', s => s.features.delete!.run([f])],
      ]
      let logins = 0
      for (const [name, expire_after, run] of work) {
        await server.put('data', 'expire/a', { text: 'text' })
        await using({}, async ({ session }) => {
          if (await server.get('data', 'expire/b')) await session.features.delete!.run([file('/data/expire/b')])
          if (await server.get('data', 'expire/new')) await session.features.delete!.run([file('/data/expire/new')])
          await server.set({ expire_after })
          await run(session).catch((e: unknown) => { throw new Error(`${name} after ${expire_after}`, { cause: e }) })
          await expect.poll(async () => (await server.report()).opens).toBe(0)
          logins += (await server.report()).stats.auth.length
          expect(await server.get('data', 'expire/a') !== null).toBe(!['move', 'delete'].includes(name))
        })
      }
      // A chain that has done its work is not repeated.
      await using({ strict_expiry: true }, async ({ session }) => {
        await server.set({ expire_after: 'CREATE' })
        await session.features.touch!(file('/data/expire/strict'))
        await expect.poll(async () => (await server.report()).opens).toBe(0)
      })
      // Not every chain has something behind that point for which the server demands a valid session.
      expect(logins).toBeGreaterThan(4)
    })
    it('accepts servers that do not know the validation of the negotiation, but no refusal', async () => {
      await using({ dialects: [0x300], validates: false }, async ({ session }) => { await listAll(session, folder('/data')) })
      await server.set({ ...DEFAULTS, dialects: [0x302], validates: null })
      const { session } = await open({}, '')
      await expect(listAll(session, folder('/data'))).rejects.toMatchObject({ code: 'interoperability' })
      await session.close()
    })
    it('refuses servers that announce impossible limits', async () => {
      for (const announced_size of [0, 1024]) {
        await server.set({ ...DEFAULTS, announced_size })
        await expect(open()).rejects.toMatchObject({ code: 'interoperability' })
      }
    })
  })

  describe('smb listings with versions', () => {
    const day = Date.UTC(2024, 0, 1)
    const show = (items: RemoteItem[]) => items.map(i => [i.name, i.type, i.versionId?.slice(16), i.attributes.previousVersion ?? false, i.attributes.size]).sort((a, b) => String(a) < String(b) ? -1 : 1)
    const list = async (session: Session, path: string) => { const out: RemoteItem[] = []; for await (const chunk of session.features.list(folder(path), { versions: true })) out.push(...chunk); return out }
    it('adds previous versions and deleted files', async () => {
      const volume = await Smb3Server.start()
      const { session } = await open({}, '/data', volume.port)
      expect(await list(session, '/data')).toEqual([])
      await volume.put('data', 'doc/changed.txt', { text: 'one', written: day })
      await volume.put('data', 'doc/same.txt', { text: 'same', written: day })
      await volume.put('data', 'doc/deleted.txt', { text: 'deleted', written: day })
      await volume.put('data', 'doc/gone/file.txt', { text: 'x', written: day })
      await volume.snapshot('data', day + 1000)
      await volume.put('data', 'doc/changed.txt', { text: 'second', written: day + 1500 })
      await volume.snapshot('data', day + 2000)
      await volume.put('data', 'doc/changed.txt', { text: 'current', written: day + 2500 })
      await session.features.delete!.run([file('/data/doc/deleted.txt'), folder('/data/doc/gone')])
      const items = await list(session, '/data/doc')
      expect(show(items)).toEqual([
        ['changed.txt', 'file', undefined, false, 7], ['changed.txt', 'file', '00.00.01', true, 3], ['changed.txt', 'file', '00.00.02', true, 6],
        ['deleted.txt', 'file', '00.00.02', true, 7], ['gone', 'directory', '00.00.02', true, undefined], ['same.txt', 'file', undefined, false, 4],
      ])
      expect((await listAll(session, folder('/data/doc'))).map(i => i.name).sort()).toEqual(['changed.txt', 'same.txt'])
      expect((await listAll(session, items.find(i => i.name === 'gone')!)).map(i => i.name)).toEqual(['file.txt'])
      const deleted = items.find(i => i.name === 'deleted.txt')!
      await session.features.versioning!.revert!(deleted)
      expect(await text(session, file('/data/doc/deleted.txt'))).toBe('deleted')
      await session.close()
      expect(await volume.report()).toMatchObject({ violations: [], opens: 0 })
      await volume.stop()
    })
  })
}
