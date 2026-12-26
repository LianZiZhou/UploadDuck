import { existsSync, statSync } from 'node:fs'
import { open, readFile, utimes, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RemoteItem } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { parseHref } from '../../../src/protocols/webdav/href.ts'
import type { WebDavSession } from '../../../src/protocols/webdav/session.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { entry, forward, hasPython, multistatus, openSession, startFront, startMock, startWsgidav } from './servers.ts'
import type { MockServer, TestServer } from './servers.ts'

const refuse = (req: IncomingMessage, res: ServerResponse, status: number, headers = {}) => { req.resume(); res.writeHead(status, { 'content-length': 0, ...headers }).end() }
const decoded = (url: string) => decodeURIComponent(new URL(url, 'http://x').pathname)

describe.skipIf(!hasPython)('nginx', () => {
  /** Rules of ngx_http_dav_module and the PROPFIND of nginx-dav-ext-module, in front of wsgidav. */
  const start = async () => {
    const server = await startWsgidav('anonymous')
    const isFolder = (path: string) => { const p = join(server.root, path); return existsSync(p) && statSync(p).isDirectory() }
    const front = await startFront((req, res) => {
      const { method = '', headers, url = '' } = req
      const path = decoded(url)
      const collection = isFolder(path)
      if (method === 'OPTIONS') return refuse(req, res, 200, { dav: '2', allow: 'GET,HEAD,PUT,DELETE,MKCOL,COPY,MOVE,PROPFIND,OPTIONS', server: 'nginx/1.27.3' })
      if (['PROPPATCH', 'LOCK', 'UNLOCK'].includes(method)) return refuse(req, res, 405)
      if (method === 'PROPFIND' && headers.depth === 'infinity') return refuse(req, res, 403)
      if (method === 'MKCOL' && !url.endsWith('/')) return refuse(req, res, 409)
      if (method === 'PUT' && (url.endsWith('/') || headers['content-range'])) return refuse(req, res, headers['content-range'] ? 501 : 409)
      if (method === 'DELETE' && (collection !== url.endsWith('/') || (collection && ![undefined, 'infinity'].includes(headers.depth as string)))) return refuse(req, res, 409)
      if (method === 'MOVE' || method === 'COPY') {
        const target = String(headers.destination)
        if (!target.startsWith(`http://${headers.host}/`)) return refuse(req, res, 400)
        if (collection !== url.endsWith('/') || collection !== target.endsWith('/')) return refuse(req, res, 409)
        if (collection && ![undefined, 'infinity'].includes(headers.depth as string)) return refuse(req, res, 400)
      }
      if (method === 'PUT' && headers.date) { const date = new Date(headers.date); res.once('finish', () => void utimes(join(server.root, path), date, date)) }
      if (headers.expect) res.writeContinue()
      forward(server.port, req, res, h => ({ ...h, server: 'nginx/1.27.3' }))
    })
    return { port: front.port, root: server.root, stop: async () => { await front.stop(); await server.stop() } }
  }
  let conforming: TestServer
  conformance('webdav (nginx)', { async connect() { conforming = await start(); return (await openSession(conforming.port)).session }, teardown: () => conforming.stop() })
  it('offers what the server can do and sends dates with the upload', async () => {
    const server = await start()
    const { session: s } = await openSession(server.port)
    expect(s.features).toMatchObject({ move: {}, copy: {}, delete: {} })
    for (const missing of ['timestamps', 'metadata', 'lock'] as const) expect(s.features[missing]).toBeUndefined()
    const modified = Date.UTC(2018, 1, 2, 3, 4, 5)
    await s.features.write!(file('/a.txt'), bufferStream('a'), { size: 1, modified })
    await expect.poll(async () => (await s.features.stat(file('/a.txt'))).attributes.modified).toBe(modified)
    await expect(s.features.write!(file('/a.txt'), bufferStream('b'), { size: 1, append: true, offset: 1 })).rejects.toMatchObject({ code: 'unsupported' })
    expect(await readFile(join(server.root, 'a.txt'), 'utf8')).toBe('a')
    await s.close(); await server.stop()
  })
})

describe.skipIf(!hasPython)('Apache behind a TLS proxy', () => {
  let server: TestServer, front: Awaited<ReturnType<typeof startFront>>, s: WebDavSession
  const methods: string[] = []
  beforeAll(async () => {
    server = await startWsgidav('anonymous')
    front = await startFront(async (req, res) => {
      methods.push(req.method!)
      const { headers, url = '' } = req
      const path = join(server.root, decoded(url))
      // Knows itself by another scheme and host.
      if (/^https?:/.test(String(headers.destination ?? ''))) return refuse(req, res, 502)
      if (headers.expect) res.writeContinue()
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(headers['content-range'] ?? ''))
      if (req.method === 'PUT' && range) {
        const handle = await open(path, 'r+')
        const data = await readAll(req)
        await handle.write(data, 0, data.length, Number(range[1]))
        await handle.close()
        return refuse(req, res, 204)
      }
      forward(server.port, req, res, h => ({ ...h, server: 'Apache/2.4.62 (Unix)' }))
    })
    s = (await openSession(front.port)).session
  })
  afterAll(async () => { await s.close(); await front.stop(); await server.stop() })
  it('moves with a relative destination after a 502', async () => {
    await writeFile(join(server.root, 'a b.txt'), 'x')
    expect((await s.features.move!.run(file('/a b.txt'), file('/ü.txt'))).path).toBe('/ü.txt')
    expect((await s.features.copy!.run(file('/ü.txt'), file('/c.txt'))).attributes.size).toBe(1)
  })
  it('resumes uploads with Content-Range', async () => {
    const data = Buffer.alloc(400_000, 'abcdefg')
    await writeFile(join(server.root, 'part.bin'), data.subarray(0, 150_000))
    const result = await s.features.write!(file('/part.bin'), bufferStream(data.subarray(150_000)), { size: 250_000, append: true, offset: 150_000 })
    expect(result.attributes.size).toBe(400_000)
    expect((await readFile(join(server.root, 'part.bin'))).equals(data)).toBe(true)
  })
})

describe('IIS', () => {
  let server: MockServer, s: WebDavSession, modified = 'Tue, 05 Mar 2024 10:20:30 GMT', patched = ''
  const microsoft = { server: 'Microsoft-IIS/10.0' }
  beforeAll(async () => {
    server = await startMock((req, res) => {
      const base = 'http://web01.corp.local/dav'
      if (req.method === 'OPTIONS') return void res.writeHead(200, { ...microsoft, dav: '1,2,3', 'ms-author-via': 'DAV', allow: 'OPTIONS, TRACE, GET, HEAD, POST, PROPFIND, PROPPATCH, MKCOL, PUT, DELETE, COPY, MOVE, LOCK, UNLOCK', public: 'OPTIONS, TRACE, GET, HEAD, POST, PROPFIND, PROPPATCH, MKCOL, PUT, DELETE, COPY, MOVE, LOCK, UNLOCK' })
      if (req.method === 'PROPPATCH') {
        patched = req.body
        modified = /Win32LastModifiedTime[^>]*>([^<]+)</.exec(req.body)?.[1] ?? modified
        return multistatus(res, ['<D:response><D:href>http://web01.corp.local/dav/page.aspx</D:href><D:propstat><D:prop><Z:Win32LastModifiedTime xmlns:Z="urn:schemas-microsoft-com:"/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'], microsoft)
      }
      if (req.method === 'GET') return void res.writeHead(req.headers.translate === 'f' ? 200 : 500).end('<%@ Page %>')
      const page = { href: `${base}/page.aspx`, props: `<D:getcontentlength>11</D:getcontentlength><D:getlastmodified>${modified}</D:getlastmodified><D:creationdate>2024-01-02T03:04:05.678Z</D:creationdate><D:getetag>"abc:0"</D:getetag><D:iscollection>0</D:iscollection>` }
      if (req.url!.endsWith('.aspx')) return multistatus(res, [page], microsoft)
      multistatus(res, [{ href: `${base}/`, folder: true }, page, { href: `${base}/B%c3%bccher%20%26%20mehr/`, folder: true }], microsoft)
    })
    s = (await openSession(server.port, { host: { defaultPath: '/dav' } })).session
  })
  afterAll(async () => { await s.close(); await server.stop() })
  it('lists items with the internal address of the server', async () => {
    const items = await listAll(s, folder('/dav'))
    expect(items).toEqual([
      { path: '/dav/page.aspx', name: 'page.aspx', type: 'file', attributes: { size: 11, modified: Date.UTC(2024, 2, 5, 10, 20, 30), created: Date.UTC(2024, 0, 2, 3, 4, 5, 678), etag: 'abc:0' } },
      { path: '/dav/Bücher & mehr', name: 'Bücher & mehr', type: 'directory', attributes: {} },
    ] satisfies RemoteItem[])
  })
  it('reads the source of scripts', async () => {
    expect((await readAll(await s.features.read(file('/dav/page.aspx')))).toString()).toBe('<%@ Page %>')
  })
  it('sets the date like Windows does', async () => {
    const date = Date.UTC(2017, 5, 4, 3, 2, 1)
    await s.features.timestamps!.set(file('/dav/page.aspx'), { modified: date, created: date })
    expect(patched).toContain('Win32CreationTime')
    expect((await s.features.stat(file('/dav/page.aspx'))).attributes.modified).toBe(date)
  })
  it('explains SharePoint errors', async () => {
    const mock = await startMock((req, res) => req.method === 'PUT' ? void res.writeHead(409, { 'x-msdavext_error': '589829; The%20file%20is%20checked%20out' }) : multistatus(res, [{ href: '/', folder: true }], microsoft))
    const { session } = await openSession(mock.port)
    await expect(session.features.write!(file('/a'), bufferStream('a'), { size: 1 })).rejects.toMatchObject({ code: 'conflict', message: 'The file is checked out' })
    await session.close(); await mock.stop()
  })
})

describe('listings', () => {
  const list = async (path: string, body: string | Buffer | ((res: ServerResponse) => Promise<unknown>), type = 'application/xml'): Promise<RemoteItem[]> => {
    let probed = false
    const mock = await startMock(async (req, res) => {
      if (!probed) { probed = true; return multistatus(res, [{ href: '/', folder: true }]) }
      if (req.method !== 'PROPFIND') return
      expect(req.headers.depth).toBe('1')
      res.writeHead(207, { 'content-type': type })
      if (typeof body === 'function') await body(res)
      else res.end(body)
    })
    const { session } = await openSession(mock.port)
    try { return await listAll(session, folder(path)) } finally { await session.close(); await mock.stop() }
  }
  const wrap = (...entries: string[]) => `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${entries.join('')}</D:multistatus>`
  const names = async (path: string, ...hrefs: string[]) => (await list(path, wrap(...hrefs.map(href => entry({ href, folder: href.endsWith('/') }))))).map(i => i.path)

  it('understands all kinds of references', async () => {
    expect(await names('/a b', '/a%20b/', '/a%20b/x%2By', '/a b/raw name', 'http://other:81/a%20b/100%', '/a%20b/50%25', '/a%20b/h#1?.txt', '/A%20B/sub/')).toEqual(['/a b/x+y', '/a b/raw name', '/a b/100%', '/a b/50%', '/a b/h#1?.txt', '/a b/sub'])
    expect(await names('/d', './', 'x', 'y/', '../d/z')).toEqual(['/d/x', '/d/y', '/d/z'])
    expect(await names('/', '/', '/x', 'http://host/')).toEqual(['/x'])
    expect(parseHref('http://host', new URL('http://host/a/'))).toMatchObject({ path: '/', exact: true })
    expect(parseHref('/a/%2E%2E/b%2Fc', new URL('http://host/'))).toMatchObject({ path: '/a/%2E%2E/b%2Fc', exact: false })
    expect(await names('/dav/docs', '/internal/docs/', '/internal/docs/x', '/internal/docs/deep/er')).toEqual(['/dav/docs/x'])
    expect(await names('/d', '/d/x')).toEqual(['/d/x'])
  })
  it('accepts other prefixes, comments and CDATA in any chunking', async () => {
    const xml = '<!-- <a> --><multistatus xmlns="DAV:"><response><href>/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response><!-- > --><response><href><![CDATA[/a&b>]]></href><propstat><prop><getcontentlength>5</getcontentlength><resourcetype/></prop><status>HTTP/1.1 200 OK</status></propstat><propstat><prop><getetag/></prop><status>HTTP/1.1 404 Not Found</status></propstat></response><response><href>/ü</href><propstat><prop><resourcetype/></prop><status>HTTP/1.1 425 Too Early</status></propstat></response><responsedescription>ok</responsedescription></multistatus>'
    const items = await list('/', async res => { for (const byte of Buffer.from(xml)) { res.write(Buffer.from([byte])); if (byte === 62) await new Promise(setImmediate) } res.end() })
    expect(items).toEqual([{ path: '/a&b>', name: 'a&b>', type: 'file', attributes: { size: 5 } }, { path: '/ü', name: 'ü', type: 'file', attributes: {} }])
  })
  it('decodes the declared character set', async () => {
    const xml = wrap(entry({ href: '/', folder: true }), entry({ href: '/grün' }))
    expect((await list('/', Buffer.from(xml, 'latin1'), 'text/xml; charset="iso-8859-1"')).map(i => i.name)).toEqual(['grün'])
    expect((await list('/', Buffer.from(xml.replace('?>', ' encoding="windows-1252"?>'), 'latin1'), 'text/xml')).map(i => i.name)).toEqual(['grün'])
  })
  it('shows large folders while they arrive', async () => {
    let finish = () => {}
    const mock = await startMock((req, res) => {
      if (req.headers.depth !== '1') return multistatus(res, [{ href: '/', folder: true }])
      res.writeHead(207)
      res.write(`<D:multistatus xmlns:D="DAV:">${entry({ href: '/', folder: true })}${Array.from({ length: 5000 }, (_, i) => entry({ href: `/f${i}` })).join('')}<D:resp`)
      return new Promise<void>(done => { finish = () => { res.end('onse><D:href>/last</D:href></D:response></D:multistatus>'); done() } })
    })
    const { session } = await openSession(mock.port)
    let count = 0, last = ''
    for await (const chunk of session.features.list(folder('/'))) { count += chunk.length; last = chunk.at(-1)!.name; if (count === 5000) finish() }
    expect([count, last]).toEqual([5001, 'last'])
    await session.close(); await mock.stop()
  })
  it('fails for incomplete answers and other documents', async () => {
    await expect(list('/', wrap(entry({ href: '/x' })).slice(0, -5))).rejects.toMatchObject({ code: 'interoperability' })
    await expect(list('/', '<!DOCTYPE html><html><body>Hi</body></html>', 'text/html')).rejects.toMatchObject({ code: 'interoperability' })
    await expect(list('/', '')).rejects.toMatchObject({ code: 'interoperability' })
    await expect(list('/', async res => { res.write(wrap(entry({ href: '/x' })).slice(0, -5)); await new Promise(r => setTimeout(r, 20)); res.destroy() })).rejects.toMatchObject({ code: 'connection-lost' })
  })
  it('keeps names in legacy character sets usable in all sessions', async () => {
    const mock = await startMock((req, res) => {
      if (req.method === 'GET') return void res.writeHead(req.url === '/gr%fcn/%80.txt' ? 200 : 404).end('data')
      multistatus(res, [{ href: '/gr%fcn/', folder: true }, { href: '/gr%fcn/%80.txt' }])
    })
    const { session } = await openSession(mock.port), { session: other } = await openSession(mock.port)
    const items = await listAll(session, folder('/grün'))
    expect(items.map(i => i.path)).toEqual(['/grün/€.txt'])
    expect((await readAll(await other.features.read(file('/grün/€.txt')))).toString()).toBe('data')
    await session.close(); await other.close(); await mock.stop()
  })
  it('asks for all properties when the server rejects a selection', async () => {
    const mock = await startMock((req, res) => req.method === 'PROPFIND' && !req.body.includes('allprop') ? void res.writeHead(400) : multistatus(res, [{ href: '/', folder: true }, { href: '/x' }]))
    const { session } = await openSession(mock.port)
    expect(await listAll(session, folder('/'))).toHaveLength(1)
    expect(await listAll(session, folder('/'))).toHaveLength(1)
    expect(mock.requests.filter(r => r.headers.depth === '1')).toHaveLength(3)
    await session.close(); await mock.stop()
  })
})

describe('SabreDAV and locks', () => {
  it('resumes uploads with a partial update', async () => {
    let content = 'first'
    const mock = await startMock((req, res) => {
      if (req.method === 'OPTIONS') return void res.writeHead(200, { dav: '1, 3, extended-mkcol, sabredav-partialupdate', allow: 'OPTIONS, GET, HEAD, DELETE, PROPFIND, PUT, PROPPATCH, COPY, MOVE, REPORT, PATCH' })
      if (req.method === 'PATCH') {
        // http://sabre.io/dav/http-patch/
        if (req.headers['content-type'] !== 'application/x-sabredav-partialupdate') return void res.writeHead(415)
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers['x-update-range'])) ?? []
        if (Number(to) - Number(from) + 1 !== req.body.length || Number(req.headers['content-length']) !== req.body.length) return void res.writeHead(416)
        content = content.slice(0, Number(from)) + req.body
        return void res.writeHead(204)
      }
      multistatus(res, [{ href: req.url!, folder: req.url === '/', props: `<D:getcontentlength>${content.length}</D:getcontentlength>` }])
    })
    const { session } = await openSession(mock.port)
    await session.features.write!(file('/x'), bufferStream('second'), { size: 6, append: true, offset: 5 })
    expect(content).toBe('firstsecond')
    expect(session.features.lock).toBeUndefined()
    await session.close(); await mock.stop()
  })
  it('renews locks before they expire', async () => {
    const answer = (seconds: number) => `<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:timeout>Second-${seconds}</D:timeout><D:locktoken><D:href>opaquelocktoken:1</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`
    const mock = await startMock((req, res) => {
      if (req.method === 'OPTIONS') return void res.writeHead(200, { dav: '1,2' })
      if (req.method === 'LOCK') return void res.writeHead(200).end(answer(req.headers.if ? 3600 : 0))
      multistatus(res, [{ href: '/', folder: true }])
    })
    const { session } = await openSession(mock.port, { credentials: { username: 'A & B', password: '' } })
    expect(await session.features.lock!.lock(file('/x'))).toBe('opaquelocktoken:1')
    expect(mock.requests.at(-1)!.body).toContain('A &amp; B')
    await session.ping(); await session.ping()
    expect(mock.requests.filter(r => r.method === 'LOCK').map(r => r.headers.if)).toEqual([undefined, '(<opaquelocktoken:1>)'])
    await session.close(); await mock.stop()
  })
})

describe('redirects', () => {
  const credentials = { username: 'u', password: 'p' }
  const dav = (requests: IncomingMessage['headers'][] = []) => startMock((req, res) => { requests.push(req.headers); return req.headers.authorization ? multistatus(res, [{ href: '/dav/', folder: true }, { href: '/dav/x' }]) : void res.writeHead(401, { 'www-authenticate': 'Basic realm="r"' }) })
  it('continues at another server after confirmation', async () => {
    const target = await dav()
    const mock = await startMock((req, res) => void res.writeHead(301, { location: `http://localhost:${target.port}${req.url}` }))
    const { session, context } = await openSession(mock.port, { credentials, host: { defaultPath: '/dav' } })
    expect(context.confirms[0]).toContain('localhost')
    expect(await listAll(session, folder('/dav'))).toHaveLength(1)
    expect(mock.requests).toHaveLength(1)
    await session.close()
    const other = await startMock((req, res) => void res.writeHead(302, { location: `http://localhost:${target.port}${req.url}` }))
    await expect(openSession(other.port, { credentials, confirm: false })).rejects.toMatchObject({ code: 'login-canceled' })
    await other.stop(); await mock.stop(); await target.stop()
  })
  it('never sends credentials to the target of a download', async () => {
    const headers: IncomingMessage['headers'][] = []
    const storage = await startMock((req, res) => { headers.push(req.headers); res.end('data') })
    const mock = await startMock((req, res) => req.method === 'GET' ? void res.writeHead(302, { location: `http://127.0.0.1:${storage.port}/blob` }) : req.headers.authorization ? multistatus(res, [{ href: '/', folder: true }]) : void res.writeHead(401, { 'www-authenticate': 'Basic realm="r"' }))
    const { session } = await openSession(mock.port, { credentials })
    expect((await readAll(await session.features.read(file('/x')))).toString()).toBe('data')
    expect(headers).toHaveLength(1)
    expect(headers[0]!.authorization).toBeUndefined()
    await session.close(); await mock.stop(); await storage.stop()
  })
  it('reports servers without WebDAV', async () => {
    const mock = await startMock((_, res) => void res.writeHead(405, { allow: 'GET, HEAD' }))
    await expect(openSession(mock.port, { host: { defaultPath: '/dav' } })).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('/dav') })
    await mock.stop()
  })
})

describe('transfers', () => {
  let front: Awaited<ReturnType<typeof startFront>>, handler: (req: IncomingMessage, res: ServerResponse) => unknown, s: WebDavSession
  const large = Buffer.alloc(300_000, 'x')
  const upload = (data: Buffer = large) => s.features.write!(file('/f'), bufferStream(data), { size: data.length })
  beforeAll(async () => {
    front = await startFront((req, res) => { if (req.method === 'PROPFIND' || req.method === 'OPTIONS') { req.resume(); return multistatus(res, [{ href: '/', folder: true }]) } return handler(req, res) })
    s = (await openSession(front.port, { credentials: { username: 'u', password: 'p' } })).session
  })
  afterAll(async () => { await s.close(); await front.stop() })

  it('authenticates before the body when only uploads need a login', async () => {
    let received = 0, denied = 0
    handler = async (req, res) => {
      if (!req.headers.authorization) { denied++; return res.writeHead(401, { 'www-authenticate': 'Basic realm="r"', connection: 'close' }).end() }
      if (req.headers.expect) res.writeContinue()
      for await (const chunk of req) received += (chunk as Buffer).length
      res.writeHead(201, { etag: 'W/"e1"' }).end()
    }
    expect((await upload()).attributes).toMatchObject({ size: 300_000, etag: 'W/e1' })
    expect([received, denied]).toEqual([300_000, 1])
  })
  it('does not send a body the server refuses', async () => {
    let received = 0
    handler = (req, res) => { req.on('data', (c: Buffer) => { received += c.length }); res.writeHead(507, { 'content-type': 'application/xml' }).end('<?xml version="1.0"?><d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:exception>Sabre\\DAV\\Exception\\InsufficientStorage</s:exception><s:message>Quota of 5 GB used up</s:message></d:error>') }
    await expect(upload()).rejects.toMatchObject({ code: 'quota-exceeded', message: 'Quota of 5 GB used up', path: '/f' })
    expect(received).toBe(0)
  })
  it('works with servers that reject or ignore Expect', async () => {
    const seen: (string | undefined)[] = []
    handler = async (req, res) => {
      seen.push(req.headers.expect)
      if (req.headers.expect) return res.writeHead(417, { connection: 'close' }).end()
      await readAll(req); res.writeHead(201).end()
    }
    await upload(); await upload()
    expect(seen).toEqual(['100-continue', undefined, undefined])
    const { session } = await openSession(front.port)
    seen.length = 0
    handler = async (req, res) => { seen.push(req.headers.expect); await readAll(req); res.writeHead(201).end() }
    for (let i = 0; i < 2; i++) await session.features.write!(file('/f'), bufferStream(large), { size: large.length })
    expect(seen).toEqual(['100-continue', undefined])
    await session.close()
  })
  it('cuts ranges out of complete answers and verifies partial ones', async () => {
    handler = (_, res) => res.end('0123456789')
    const read = async (offset: number, length?: number) => (await readAll(await s.features.read(file('/f'), { offset, ...(length !== undefined && { length }) }))).toString()
    expect([await read(3), await read(3, 2), await read(3, 0), await read(20)]).toEqual(['3456789', '34', '', ''])
    handler = (_, res) => res.writeHead(206, { 'content-range': 'bytes 0-9/10' }).end('0123456789')
    await expect(read(3)).rejects.toMatchObject({ code: 'interoperability' })
    handler = (_, res) => res.writeHead(416, { 'content-range': 'bytes */10' }).end()
    expect(await read(10)).toBe('')
  })
  it('notices interrupted downloads and changed sources', async () => {
    handler = (_, res) => { res.writeHead(200, { 'content-length': 10 }); res.write('01234'); setTimeout(() => res.destroy(), 20) }
    await expect(s.features.read(file('/f')).then(readAll)).rejects.toMatchObject({ code: 'connection-lost' })
    await expect(s.features.write!(file('/f'), bufferStream('abc'), { size: 4 })).rejects.toMatchObject({ code: 'local-io' })
  })
  it('reports members that could not be deleted', async () => {
    handler = (_, res) => multistatus(res, [{ href: '/dir/', status: '424 Failed Dependency' }, { href: '/dir/locked.txt', status: '423 Locked' }])
    await expect(s.features.delete!.run([folder('/dir')])).rejects.toMatchObject({ code: 'locked', message: expect.stringContaining('/dir/locked.txt') })
  })
  it('takes over dates the server accepted with the upload', async () => {
    handler = async (req, res) => { await readAll(req); res.writeHead(201, { 'x-oc-mtime': req.headers['x-oc-mtime'] === '1500000000' ? 'accepted' : 'no' }).end() }
    expect((await s.features.write!(file('/f'), bufferStream('a'), { size: 1, modified: 1_500_000_000_000 })).attributes.modified).toBe(1_500_000_000_000)
  })
  it('uses the web address of the bookmark', async () => {
    const { session } = await openSession(front.port, { host: { webUrl: 'https://www.example.com/pub/', defaultPath: '/dav' } })
    const item = (path: string): RemoteItem => ({ path, type: 'file', name: 'x', attributes: {} })
    expect((await session.features.urls!(item('/dav/a b.html'))).map(u => [u.kind, u.url])).toEqual([['web', 'https://www.example.com/pub/a%20b.html'], ['provider', `http://127.0.0.1:${front.port}/dav/a%20b.html`]])
    expect((await session.features.urls!(item('/other'))).map(u => u.kind)).toEqual(['provider'])
    await session.close()
  })
  it('survives a paused download', async () => {
    const { session } = await openSession(front.port, { options: { 'connection.timeout.seconds': '1' } })
    handler = (_, res) => res.end(Buffer.alloc(8_000_000))
    const stream = await session.features.read(file('/f'))
    await new Promise(r => setTimeout(r, 2500))
    expect((await readAll(stream)).length).toBe(8_000_000)
    await session.close()
  })
  it('stays on one connection', async () => {
    const { session, context } = await openSession(front.port)
    let connections = 0
    const { connect } = context.connector
    context.connector.connect = o => { connections++; return connect(o) }
    handler = async (req, res) => { if (req.headers.expect) res.writeContinue(); await readAll(req); res.end('data') }
    for (let i = 0; i < 3; i++) {
      await session.features.stat(folder('/'))
      await listAll(session, folder('/'))
      await session.features.write!(file('/f'), bufferStream(large), { size: large.length })
      await readAll(await session.features.read(file('/f')))
    }
    expect(connections).toBe(0)
    await session.close()
  })
  it('notices when Content-Range was ignored', async () => {
    let size = 100, puts = 0
    const mock = await startMock((req, res) => {
      if (req.method === 'PUT') { puts++; size = req.body.length; return void res.writeHead(204) }
      multistatus(res, [{ href: req.url!, folder: req.url === '/', props: `<D:getcontentlength>${size}</D:getcontentlength>` }])
    })
    const { session } = await openSession(mock.port)
    for (let i = 0; i < 2; i++) await expect(session.features.write!(file('/x'), bufferStream('tail'), { size: 4, append: true, offset: 100 })).rejects.toMatchObject({ code: 'unsupported' })
    expect(puts).toBe(1)
    await session.close(); await mock.stop()
  })
  it('closes everything', async () => {
    await s.close()
    expect(s.connected).toBe(false)
    await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: 'connection-lost' })
    await s.connect()
    expect(await listAll(s, folder('/'))).toEqual([])
  })
})
