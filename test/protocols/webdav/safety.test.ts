import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { encodeHref, parseHref } from '../../../src/protocols/webdav/href.ts'
import type { WebDavSession } from '../../../src/protocols/webdav/session.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { entry, forward, hasPython, multistatus, openSession, startFront, startWsgidav } from './servers.ts'
import type { TestServer } from './servers.ts'

/** Cases in which a careless client loses data or addresses the wrong item. */
describe('safety', () => {
  let front: Awaited<ReturnType<typeof startFront>>, handler: (req: IncomingMessage, res: ServerResponse) => unknown, s: WebDavSession
  const log: string[] = []
  const root = (res: ServerResponse) => multistatus(res, [{ href: '/', folder: true }])
  beforeAll(async () => {
    handler = (req, res) => { req.resume(); root(res) }
    front = await startFront((req, res) => { log.push(`${req.method} ${req.url}`); return handler(req, res) })
    s = (await openSession(front.port)).session
  })
  afterAll(async () => { await s.close(); await front.stop() })
  const serve = (h: typeof handler) => { log.length = 0; handler = h }
  const large = Buffer.alloc(300_000, 'x')

  describe('names', () => {
    it('never sends dot segments, which address another folder', async () => {
      serve((req, res) => { req.resume(); root(res) })
      for (const path of ['/dir/..', '/dir/.', '/dir/../x']) {
        expect(() => encodeHref(path, true)).toThrow(expect.objectContaining({ code: 'invalid-filename' }))
        await expect(s.features.delete!.run([folder(path)])).rejects.toMatchObject({ code: 'invalid-filename' })
        await expect(s.features.move!.run(file('/a'), file(path))).rejects.toMatchObject({ code: 'invalid-filename' })
      }
      expect(log).toEqual([])
    })
    it('does not show encoded dot segments as items', async () => {
      const base = new URL('http://host/')
      expect(parseHref('/a/%2E%2e/b', base).path).toBe('/b')
      serve((req, res) => { req.resume(); multistatus(res, [{ href: '/dir/', folder: true }, { href: '/dir/%2E%2E/', folder: true }, { href: '/dir/%2e/', folder: true }, { href: '/dir/x' }]) })
      expect((await listAll(s, folder('/dir'))).map(i => i.path)).toEqual(['/dir/x'])
    })
    it('addresses names in a legacy character set below the requested folder, not below the internal one', async () => {
      serve((req, res) => { req.resume(); if (req.method === 'GET') return res.end('data'); multistatus(res, [{ href: 'http://internal/srv/docs/', folder: true }, { href: 'http://internal/srv/docs/gr%fcn.txt' }]) })
      const [item] = await listAll(s, folder('/proxied'))
      expect(item!.path).toBe('/proxied/grün.txt')
      await readAll(await s.features.read(item!))
      expect(log.at(-1)).toBe('GET /proxied/gr%fcn.txt')
    })
    it('keeps two names apart that look the same after decoding', async () => {
      for (const names of [['gr%fcn', 'gr%C3%BCn'], ['gr%C3%BCn', 'gr%fcn']]) {
        serve((req, res) => { req.resume(); if (req.method === 'DELETE') return res.writeHead(204).end(); multistatus(res, [{ href: '/twins/', folder: true }, ...names.map(n => ({ href: `/twins/${n}` }))]) })
        const items = await listAll(s, folder('/twins'))
        expect(new Set(items.map(i => i.path)).size).toBe(2)
        for (const item of items) await s.features.delete!.run([item])
        expect(log.filter(l => l.startsWith('DELETE'))).toEqual(names.map(n => `DELETE /twins/${n}`))
      }
    })
    it('forgets the legacy form once the server has another item of that name', async () => {
      let name = 'alt%e4'
      serve((req, res) => { req.resume(); if (req.method === 'GET') return res.end('data'); multistatus(res, [{ href: '/changed/', folder: true }, { href: `/changed/${name}` }]) })
      await listAll(s, folder('/changed'))
      name = 'alt%C3%A4'
      const [item] = await listAll(s, folder('/changed'))
      await readAll(await s.features.read(item!))
      expect(log.at(-1)).toBe('GET /changed/alt%C3%A4')
    })
    it('escapes delimiters in names it has to repeat as sent', async () => {
      serve((req, res) => { req.resume(); if (req.method === 'DELETE') return res.writeHead(204).end(); multistatus(res, [{ href: '/odd/', folder: true }, { href: '/odd/a?b%fc' }]) })
      const [item] = await listAll(s, folder('/odd'))
      await s.features.delete!.run([item!])
      // Without the escape this would delete `/odd/a`.
      expect(log.at(-1)).toBe('DELETE /odd/a%3Fb%fc')
    })
  })

  describe('listings', () => {
    const names = async (path: string, ...entries: Parameters<typeof entry>[0][]) => { serve((req, res) => { req.resume(); multistatus(res, entries) }); return (await listAll(s, folder(path))).map(i => i.path) }
    const dir = (href: string) => ({ href, folder: true })
    it('finds the children when the server reports another prefix and leaves out the folder', async () => {
      expect(await names('/dav/docs', { href: '/srv/docs/a' }, { href: '/srv/docs/b' })).toEqual(['/dav/docs/a', '/dav/docs/b'])
      expect(await names('/dav/docs', dir('/srv/docs/a/'), { href: '/srv/docs/b' })).toEqual(['/dav/docs/a', '/dav/docs/b'])
      expect(await names('/dav/docs', { href: '/srv/docs/only' })).toEqual(['/dav/docs/only'])
      expect(await names('/d', dir('/d/a/'))).toEqual(['/d/a'])
    })
    it('does not show the root of a proxied server inside itself', async () => {
      expect(await names('/', dir('/internal/'), { href: '/internal/a' }, dir('/internal/b/'))).toEqual(['/a', '/b'])
    })
    it('accepts the folder at any place and repeatedly', async () => {
      expect(await names('/d', { href: '/d/a' }, dir('/d/'), { href: '/d/b' }, dir('/d/'))).toEqual(['/d/a', '/d/b'])
    })
    it('fails when only the folder itself could not be read', async () => {
      await expect(names('/private', { href: '/private/', status: '403 Forbidden' })).rejects.toMatchObject({ code: 'access-denied' })
      await expect(names('/gone', { href: '/gone/', status: '404 Not Found' })).rejects.toMatchObject({ code: 'not-found' })
    })
    it('gives up on an endless element', async () => {
      serve((req, res) => {
        req.resume(); res.writeHead(207); res.write('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/')
        const block = 'x'.repeat(1024 * 1024)
        const more = () => { while (!res.destroyed) if (!res.write(block)) return void res.once('drain', more) }
        more()
      })
      await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: 'interoperability' })
    }, 20_000)
  })

  describe('downloads', () => {
    const read = async (offset: number, length?: number) => (await readAll(await s.features.read(file('/f'), { offset, ...(length !== undefined && { length }) }))).toString()
    const partial = (range: string | undefined, body: string, type = 'text/plain') => serve((_, res) => { res.writeHead(206, { 'content-type': type, ...(range && { 'content-range': range }) }).end(body) })
    it('does not take a shorter part for the rest of the file', async () => {
      partial('bytes 3-5/10', '345')
      await expect(read(3)).rejects.toMatchObject({ code: 'interoperability' })
      await expect(read(3, 6)).rejects.toMatchObject({ code: 'interoperability' })
      expect(await read(3, 3)).toBe('345')
      partial('bytes 3-9/10', '3456789')
      expect([await read(3), await read(3, 100)]).toEqual(['3456789', '3456789'])
    })
    it('never returns more than was asked for', async () => {
      partial('bytes 3-9/10', '3456789')
      expect(await read(3, 2)).toBe('34')
    })
    it('rejects parts without a position', async () => {
      partial(undefined, '--b\r\nContent-Range: bytes 3-4/10\r\n\r\n34\r\n--b--', 'multipart/byteranges; boundary=b')
      await expect(read(3, 2)).rejects.toMatchObject({ code: 'interoperability' })
    })
  })

  describe('uploads', () => {
    const put = (data: Buffer, options: object) => s.features.write!(file('/f'), bufferStream(data), options)
    it('does not believe an answer that came before the content', async () => {
      serve((_, res) => { res.writeHead(201, { connection: 'close' }).end() })
      await expect(put(large, { size: large.length })).rejects.toMatchObject({ name: 'BackendError' })
    })
    it('refuses a source of another size than announced', async () => {
      let received = 0
      serve(async (req, res) => { if (req.headers.expect) res.writeContinue(); try { for await (const c of req) received += (c as Buffer).length } catch { return } res.writeHead(201).end() })
      await expect(put(large, { size: large.length - 1000 })).rejects.toMatchObject({ code: 'local-io' })
      await expect(put(large, { size: large.length + 1000 })).rejects.toMatchObject({ code: 'local-io' })
      await put(large, { size: large.length })
    })
    it('notices when a server stores nothing of an upload without a length', async () => {
      let stored = 0
      const answer = (keep: boolean) => serve(async (req, res) => {
        if (req.method !== 'PUT') { req.resume(); return multistatus(res, [{ href: req.url!, folder: req.url === '/', props: `<D:getcontentlength>${stored}</D:getcontentlength>` }]) }
        if (req.headers.expect) res.writeContinue()
        const { length } = await readAll(req); stored = keep ? length : 0; res.writeHead(201).end()
      })
      answer(false)
      await expect(put(large, {})).rejects.toMatchObject({ code: 'interoperability' })
      answer(true)
      expect((await put(large, {})).attributes.size).toBe(large.length)
    })
    it('does not wait for permission to send small files', async () => {
      const { session } = await openSession(front.port)
      // Ignores the header instead of answering `100 Continue`.
      serve(async (req, res) => { await readAll(req); res.writeHead(201).end() })
      const start = Date.now()
      for (let i = 0; i < 2; i++) await session.features.write!(file('/small'), bufferStream('small'), { size: 5 })
      expect(Date.now() - start).toBeLessThan(2000)
      await session.close()
    })
  })

  describe('lost answers', () => {
    /** The server has done its work when the connection breaks. */
    const lose = (method: string, before: string[], after: string[]) => {
      let items = before, lost = false
      serve((req, res) => {
        req.resume()
        if (req.method === 'PROPFIND') return items.includes(req.url!) ? multistatus(res, [{ href: req.url!, folder: req.url!.endsWith('/') }]) : res.writeHead(404).end()
        if (req.method !== method) return res.writeHead(500).end()
        if (!lost) { lost = true; items = after; return void req.socket.destroy() }
        res.writeHead(method === 'MKCOL' ? 405 : method === 'COPY' ? 412 : 404).end()
      })
    }
    let retrying: WebDavSession
    beforeAll(async () => { serve((req, res) => { req.resume(); root(res) }); retrying = (await openSession(front.port, { options: { 'connection.retry': '1' } })).session })
    afterAll(() => retrying.close())
    it('knows that a rename was done', async () => {
      lose('MOVE', ['/a'], ['/b'])
      expect((await retrying.features.move!.run(file('/a'), file('/b'))).path).toBe('/b')
      expect(log.filter(l => l.startsWith('MOVE'))).toHaveLength(1)
    })
    it('does not report a rename that was not done', async () => {
      lose('MOVE', ['/a', '/b'], ['/a', '/b'])
      await expect(retrying.features.move!.run(file('/a'), file('/b'), { overwrite: true })).rejects.toMatchObject({ code: 'connection-lost' })
    })
    it('repeats a deletion without complaining about the missing file', async () => {
      lose('DELETE', ['/a'], [])
      await retrying.features.delete!.run([file('/a')])
      await expect(retrying.features.delete!.run([file('/a')])).rejects.toMatchObject({ code: 'not-found' })
    })
    it('does not take its own new folder for an existing one', async () => {
      lose('MKCOL', [], ['/new/'])
      expect(await retrying.features.mkdir!(folder('/new'))).toMatchObject({ path: '/new', type: 'directory' })
    })
  })

  it('survives the loss of a lock', async () => {
    const { session } = await openSession(front.port)
    serve((req, res) => {
      req.resume()
      if (req.method !== 'LOCK') return root(res)
      if (req.headers.if) return res.writeHead(412).end()
      res.writeHead(200, { 'lock-token': '<opaquelocktoken:1>' }).end('<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:timeout>Second-0</D:timeout></D:activelock></D:lockdiscovery></D:prop>')
    })
    await session.features.lock?.lock(file('/x'))
    const lock = (session as unknown as { lock(f: object): Promise<string> }).lock
    await lock.call(session, file('/x'))
    await session.ping()
    await session.ping()
    expect(log.filter(l => l === 'LOCK /x')).toHaveLength(2)
    await session.close()
  })
})

describe.skipIf(!hasPython)('safety with wsgidav', () => {
  let server: TestServer, s: WebDavSession
  beforeAll(async () => { server = await startWsgidav('anonymous'); s = (await openSession(server.port)).session })
  afterAll(async () => { await s.close(); await server.stop() })
  const at = (name: string) => join(server.root, name)
  const text = (name: string) => readFile(at(name), 'utf8')

  // The test server is case-insensitive where the file system is.
  describe('names that differ only in case', () => {
    for (const overwrite of [false, true]) it(`renames files and folders${overwrite ? ', also when told to overwrite' : ''}`, async () => {
      const n = overwrite ? 'o' : 'k'
      await writeFile(at(`${n}-readme.txt`), 'precious')
      await mkdir(at(`${n}-folder`)); await writeFile(at(`${n}-folder/x`), 'inside')
      await s.features.move!.run(file(`/${n}-readme.txt`), file(`/${n}-README.txt`), { overwrite })
      await s.features.move!.run(folder(`/${n}-folder`), folder(`/${n}-FOLDER`), { overwrite })
      expect(readdirSync(server.root).filter(f => f.startsWith(n + '-')).sort()).toEqual([`${n}-FOLDER`, `${n}-README.txt`])
      expect([await text(`${n}-README.txt`), await text(`${n}-FOLDER/x`)]).toEqual(['precious', 'inside'])
    })
    it('does not copy a file onto itself', async () => {
      await writeFile(at('self.txt'), 'precious')
      const same = existsSync(at('SELF.txt'))
      if (same) await expect(s.features.copy!.run(file('/self.txt'), file('/SELF.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
      for (const feature of [s.features.copy!, s.features.move!]) await expect(feature.run(file('/self.txt'), file('/self.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
      expect(await text('self.txt')).toBe('precious')
    })
  })

  describe('locks', () => {
    it('copies over a file this session has locked', async () => {
      await writeFile(at('from.txt'), 'new'); await writeFile(at('locked.txt'), 'old')
      const token = await s.features.lock!.lock(file('/locked.txt'))
      await s.features.copy!.run(file('/from.txt'), file('/locked.txt'), { overwrite: true })
      expect(await text('locked.txt')).toBe('new')
      await s.features.lock!.unlock(file('/locked.txt'), token).catch(() => undefined)
    })
    it('moves and deletes a folder with a file this session has locked', async () => {
      await mkdir(at('holder')); await writeFile(at('holder/in.txt'), 'x')
      await s.features.lock!.lock(file('/holder/in.txt'))
      await s.features.move!.run(folder('/holder'), folder('/holder2'))
      expect(await text('holder2/in.txt')).toBe('x')
      await s.features.lock!.lock(file('/holder2/in.txt'))
      await s.features.delete!.run([folder('/holder2')])
      expect(existsSync(at('holder2'))).toBe(false)
    })
    it('stores date and properties with a lock of another session', async () => {
      await writeFile(at('other.txt'), 'old')
      const token = await s.features.lock!.lock(file('/other.txt'))
      const { session } = await openSession(server.port)
      const modified = Date.UTC(2019, 4, 6, 7, 8, 9)
      const result = await session.features.write!(file('/other.txt'), bufferStream('new'), { size: 3, lockToken: token, modified, metadata: { author: 'me' } })
      expect(result.attributes.modified).toBe(modified)
      expect(await session.features.metadata!.get(file('/other.txt'))).toEqual({ author: 'me' })
      await session.close()
      await s.features.lock!.unlock(file('/other.txt'), token)
    })
  })

  it('passes a lock on when the server only accepts its own address', async () => {
    // Behind a proxy that ends TLS the server knows itself by another scheme and takes paths only.
    const front = await startFront((req, res) => /^https?:/.test(String(req.headers.destination ?? '')) ? (req.resume(), res.writeHead(502, { 'content-length': 0 }).end()) : forward(server.port, req, res))
    const { session } = await openSession(front.port)
    await writeFile(at('behind.txt'), 'x')
    expect((await session.features.move!.run(file('/behind.txt'), file('/moved.txt'))).path).toBe('/moved.txt')
    await session.close(); await front.stop()
  })
})
