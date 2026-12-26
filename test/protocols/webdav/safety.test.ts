import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Duplex } from 'node:stream'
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
    it('shows items that may not be read, so that nobody takes them for deleted', async () => {
      serve((req, res) => { req.resume(); multistatus(res, [dir('/mixed/'), { href: '/mixed/secret/', status: '403 Forbidden' }, { href: '/mixed/gone', status: '404 Not Found' }, { href: '/mixed/a' }]) })
      expect((await listAll(s, folder('/mixed'))).map(i => [i.path, i.type, i.attributes.readable])).toEqual([['/mixed/secret', 'directory', false], ['/mixed/a', 'file', undefined]])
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
    it('ends within a second when the source or the server stalls', async () => {
      const stalled = (first: number) => Readable.from((async function* () { yield Buffer.alloc(first); await new Promise(() => {}) })(), { objectMode: false })
      const { session, context } = await openSession(front.port)
      const sockets: Duplex[] = [], { connect } = context.connector
      context.connector.connect = async o => { const socket = await connect(o); sockets.push(socket); return socket }
      serve((req, res) => { if (req.headers.expect) res.writeContinue(); req.resume() })
      for (const [first, size] of [[10, 1000], [300_000, 1_000_000], [300_000, undefined], [0, 1000]] as const) {
        const controller = new AbortController(), source = stalled(first)
        const upload = session.features.write!(file('/f'), source, { ...(size !== undefined && { size }), signal: controller.signal })
        setTimeout(() => controller.abort(), 200)
        const start = Date.now()
        await expect(upload).rejects.toMatchObject({ code: 'canceled' })
        expect(Date.now() - start).toBeLessThan(1000)
        expect(source.destroyed).toBe(true)
      }
      const controller = new AbortController()
      const upload = session.features.write!(file('/f'), bufferStream(large), { size: large.length, signal: controller.signal })
      setTimeout(() => controller.abort(), 200)
      await expect(upload).rejects.toMatchObject({ code: 'canceled' })
      // A reader that stops while the server stalls.
      serve((_, res) => { res.writeHead(200, { 'content-length': 100 }); res.write('begin') })
      const stream = await session.features.read(file('/f'))
      await new Promise(done => stream.once('data', done))
      stream.destroy()
      await expect.poll(() => sockets.filter(x => !x.destroyed).length, { timeout: 1000 }).toBe(0)
      await session.close()
    })
    it('gives a source that fails early a listener', async () => {
      serve(async (req, res) => { if (req.headers.expect) res.writeContinue(); try { await readAll(req) } catch { return } res.writeHead(201).end() })
      const source = new Readable({ read() {} })
      const upload = s.features.write!(file('/f'), source, { size: large.length })
      source.destroy(Object.assign(new Error('gone'), { code: 'ENOENT' }))
      await expect(upload).rejects.toMatchObject({ code: 'local-not-found' })
    })
    it('finds out about `Content-Range` without touching the file', async () => {
      // Replaces the content by the part, like the servers based on the WebDAV package of Go.
      const files = new Map<string, Buffer>([['/f', Buffer.from('0123456789')]])
      serve(async (req, res) => {
        const { url = '' } = req, body = await readAll(req)
        if (req.method === 'PUT') { files.set(url, body); return res.writeHead(201).end() }
        if (req.method === 'DELETE') { files.delete(url); return res.writeHead(204).end() }
        if (req.method === 'GET') return res.end(files.get(url))
        multistatus(res, [{ href: url, folder: url === '/', props: `<D:getcontentlength>${files.get(url)?.length ?? 0}</D:getcontentlength>` }])
      })
      for (let i = 0; i < 2; i++) await expect(put(Buffer.from('abc'), { size: 3, append: true, offset: 10 })).rejects.toMatchObject({ code: 'unsupported' })
      expect([...files].map(([name, data]) => [name, data.toString()])).toEqual([['/f', '0123456789']])
      expect(log.filter(l => l.startsWith('PUT'))).toHaveLength(2)
    })
    it('does not fail because of attributes the server refuses', async () => {
      serve(async (req, res) => { await readAll(req); if (req.method === 'PROPPATCH') return res.writeHead(403).end(); if (req.method === 'PUT') return res.writeHead(201).end(); root(res) })
      await put(Buffer.from('x'), { size: 1, metadata: { 'not a name': '1' }, modified: Date.now() })
      await put(Buffer.from('x'), { size: 1, metadata: { name: '1' } })
      await expect(s.features.metadata!.set(file('/f'), { name: '1' })).rejects.toMatchObject({ code: 'access-denied' })
    })
    it('still stores dates after a file that must not be changed', async () => {
      const { session } = await openSession(front.port)
      let date = ''
      serve(async (req, res) => {
        const body = (await readAll(req)).toString()
        if (req.method !== 'PROPPATCH') return multistatus(res, [{ href: req.url!, props: `<D:getlastmodified>${date}</D:getlastmodified>` }])
        if (req.url === '/readonly') return res.writeHead(403).end()
        date = /getlastmodified>([^<]+)</.exec(body)?.[1] ?? date
        res.writeHead(200).end()
      })
      const modified = Date.UTC(2020, 1, 2), { timestamps } = session.features
      await expect(timestamps!.set(file('/readonly'), { modified })).rejects.toMatchObject({ code: 'access-denied' })
      await timestamps!.set(file('/normal'), { modified })
      expect(date).toBe(new Date(modified).toUTCString())
      await session.close()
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
        if (!lost || before === after) { lost = true; items = after; return void req.socket.destroy() }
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
      const unchanged = ['/a', '/b']
      lose('MOVE', unchanged, unchanged)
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

  it('finishes a rename in two steps although it was canceled in between', async () => {
    // Case-insensitive, and slow enough to be canceled.
    let name = '/case.txt'
    const moves: string[] = []
    serve(async (req, res) => {
      req.resume()
      const same = req.url!.toLowerCase() === name.toLowerCase()
      if (req.method === 'PROPFIND') return same ? multistatus(res, [{ href: req.url! }]) : res.writeHead(404).end()
      const target = new URL(String(req.headers.destination)).pathname
      moves.push(target)
      if (!same) return res.writeHead(404).end()
      name = target
      await new Promise(r => setTimeout(r, 150))
      res.writeHead(201).end()
    })
    const start = Date.now()
    await expect(s.features.move!.run(file('/case.txt'), file('/CASE.txt'), { signal: AbortSignal.timeout(80) })).rejects.toMatchObject({ code: 'canceled' })
    expect(Date.now() - start).toBeLessThan(1000)
    await expect.poll(() => name).toBe('/CASE.txt')
    expect(moves).toHaveLength(2)
  })
  it('does not let one canceled upload decide for the others', async () => {
    serve((req, res) => { req.resume(); root(res) })
    const { session } = await openSession(front.port)
    const files = new Map<string, Buffer>([['/f', Buffer.from('01')], ['/g', Buffer.from('01')]])
    serve(async (req, res) => {
      const { url = '' } = req, body = await readAll(req)
      const [, from] = /^bytes (\d+)-/.exec(String(req.headers['content-range'] ?? '')) ?? []
      if (req.method === 'PUT') { await new Promise(r => setTimeout(r, 100)); files.set(url, from ? Buffer.concat([files.get(url)!.subarray(0, Number(from)), body]) : body); return res.writeHead(201).end() }
      if (req.method === 'DELETE') { files.delete(url); return res.writeHead(204).end() }
      if (req.method === 'GET') return res.end(files.get(url))
      multistatus(res, [{ href: url, folder: url === '/', props: `<D:getcontentlength>${files.get(url)?.length ?? 0}</D:getcontentlength>` }])
    })
    const append = (path: string, signal?: AbortSignal) => session.features.write!(file(path), bufferStream('23'), { size: 2, append: true, offset: 2, ...(signal && { signal }) })
    const first = expect(append('/f', AbortSignal.timeout(50))).rejects.toMatchObject({ code: 'canceled' })
    await append('/g')
    await first
    expect([...files].map(([name, data]) => name + data)).toEqual(['/f01', '/g0123'])
    await session.close()
  })
  describe('address of the target', () => {
    /** Renames on a server that only accepts some forms of its address. */
    const rename = async (accepts: (destination: string) => boolean, times = 1) => {
      serve((req, res) => { req.resume(); root(res) })
      const { session } = await openSession(front.port, { options: { 'connection.retry': '2' } })
      const seen: string[] = []
      let name = '/n0'
      serve((req, res) => {
        req.resume()
        if (req.method === 'PROPFIND') return req.url === name ? multistatus(res, [{ href: name }]) : res.writeHead(404).end()
        const destination = String(req.headers.destination)
        seen.push(destination)
        if (!accepts(destination)) return res.writeHead(destination.startsWith('/') ? 400 : 502).end()
        name = new URL(destination, 'http://x').pathname
        res.writeHead(201).end()
      })
      try { for (let i = 0; i < times; i++) await session.features.move!.run(file(`/n${i}`), file(`/n${i + 1}`)); return seen } finally { await session.close() }
    }
    it('tries the path when the server does not know its address, and remembers it', async () => {
      expect(await rename(d => d.startsWith('/'), 2)).toEqual([`http://127.0.0.1:${front.port}/n1`, '/n1', '/n2'])
    })
    it('names the cause when no form is accepted', async () => {
      await expect(rename(() => false)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('Destination') })
    })
  })
  it('stores properties that the server left out of its answer', async () => {
    // Tomcat 11 keeps the last property of each namespace in a request and only mentions that one.
    const stored = new Map<string, string>()
    let requests = 0
    serve(async (req, res) => {
      const body = (await readAll(req)).toString()
      if (req.method === 'PROPPATCH') {
        requests++
        const last = new Map([...body.matchAll(/<x:([\w-]+) xmlns:x="([^"]+)">([^<]*)</g)].map(m => [m[2]!, m]))
        for (const [ns, m] of last) stored.set(`${ns} ${m[1]}`, m[3]!)
        return multistatus(res, [`<D:response><D:href>/f</D:href><D:propstat><D:prop>${[...last.values()].map(m => `<x:${m[1]} xmlns:x="${m[2]}"/>`).join('')}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`])
      }
      multistatus(res, [{ href: req.url!, folder: req.url === '/', props: '<D:getlastmodified>Tue, 05 Mar 2024 10:20:30 GMT</D:getlastmodified>' + [...stored].map(([k, v]) => { const [ns, name] = k.split(' '); return `<x:${name} xmlns:x="${ns}">${v}</x:${name}>` }).join('') }])
    })
    const { session } = await openSession(front.port)
    await session.features.metadata!.set(file('/f'), { first: '1', second: '2', '{urn:x}third': '3' })
    expect(await session.features.metadata!.get(file('/f'))).toEqual({ first: '1', second: '2', '{urn:x}third': '3' })
    expect(requests).toBe(2)
    const modified = Date.UTC(2020, 1, 29, 12, 34, 56)
    await session.features.timestamps!.set(file('/f'), { modified })
    expect((await session.features.stat(file('/f'))).attributes.modified).toBe(modified)
    await session.close()
  })
  it('stores dates like the clients of ownCloud where nothing else works', async () => {
    // rclone refuses every property but this one.
    let date = 'Tue, 05 Mar 2024 10:20:30 GMT'
    serve(async (req, res) => {
      const body = (await readAll(req)).toString()
      if (req.method !== 'PROPPATCH') return multistatus(res, [{ href: req.url!, folder: req.url === '/', props: `<D:getlastmodified>${date}</D:getlastmodified>` }])
      const seconds = /<D:lastmodified>(\d+)</.exec(body)?.[1]
      if (seconds) date = new Date(Number(seconds) * 1000).toUTCString()
      const names = [...body.matchAll(/<(?:D:prop><)?(D:\w*lastmodified|x:\w+ xmlns:x="[^"]+")>/g)].map(m => `<${m[1]}/>`).join('')
      multistatus(res, [`<D:response><D:href>/f</D:href><D:propstat><D:prop>${names}</D:prop><D:status>HTTP/1.1 ${seconds ? '200 OK' : '403 Forbidden'}</D:status></D:propstat></D:response>`])
    })
    const { session } = await openSession(front.port)
    const modified = Date.UTC(2020, 1, 29, 12, 34, 56)
    await session.features.timestamps!.set(file('/f'), { modified })
    expect((await session.features.stat(file('/f'))).attributes.modified).toBe(modified)
    await session.close()
  })
  it('submits the locks of everything a request changes', async () => {
    // RFC 4918, sections 7.4 and 10.4.3. wsgidav refuses locked members even then, so a mock checks the header.
    const headers: Record<string, string | undefined> = {}
    serve((req, res) => {
      req.resume()
      if (req.method === 'OPTIONS') return res.writeHead(200, { dav: '1, 2' }).end()
      if (req.method === 'LOCK') return res.writeHead(200, { 'lock-token': `<urn:${req.url}>` }).end()
      if (req.method === 'PROPFIND') return multistatus(res, [{ href: req.url!, folder: req.url!.endsWith('/') }])
      headers[req.method!] = req.headers.if as string
      res.writeHead(204).end()
    })
    const { session } = await openSession(front.port)
    const lock = (path: string) => session.features.lock!.lock(file(path))
    const tag = (path: string) => `<http://127.0.0.1:${front.port}${path}> (<urn:${path}>)`
    await lock('/dir/a%20b'.replace('%20', ' ')); await lock('/direct'); await lock('/target')
    await session.features.copy!.run(file('/x'), file('/target'), { overwrite: true })
    expect(headers.COPY).toBe(tag('/target'))
    await session.features.move!.run(folder('/dir'), folder('/other'))
    expect(headers.MOVE).toBe(tag('/dir/a%20b'))
    await lock('/other/c')
    await session.features.delete!.run([folder('/other')])
    expect(headers.DELETE).toBe(tag('/other/c'))
    await session.features.delete!.run([file('/direct')])
    expect(headers.DELETE).toBe('(<urn:/direct>)')
    // The locks are gone with the items.
    await session.features.delete!.run([folder('/other'), folder('/dir')])
    expect(headers.DELETE).toBeUndefined()
    await session.close()
  })
  it('survives the loss of a lock', async () => {
    serve((req, res) => {
      req.resume()
      if (req.method === 'OPTIONS') return res.writeHead(200, { dav: '1, 2' }).end()
      if (req.method !== 'LOCK') return root(res)
      if (req.headers.if) return res.writeHead(412).end()
      res.writeHead(200, { 'lock-token': '<opaquelocktoken:1>' }).end('<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:timeout>Second-0</D:timeout></D:activelock></D:lockdiscovery></D:prop>')
    })
    const { session } = await openSession(front.port)
    await session.features.lock!.lock(file('/x'))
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

  it('remembers that the server only accepts paths as target', async () => {
    // Behind a proxy that ends TLS the server knows itself by another scheme and takes paths only.
    let refused = 0
    const front = await startFront((req, res) => /^https?:/.test(String(req.headers.destination ?? '')) ? (refused++, req.resume(), res.writeHead(502, { 'content-length': 0 }).end()) : forward(server.port, req, res))
    const { session } = await openSession(front.port)
    await writeFile(at('behind.txt'), 'x')
    expect((await session.features.move!.run(file('/behind.txt'), file('/moved.txt'))).path).toBe('/moved.txt')
    await session.features.move!.run(file('/moved.txt'), file('/again.txt'))
    expect(refused).toBe(1)
    await session.close(); await front.stop()
  })
})
