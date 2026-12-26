import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createConnector } from '../../src/core/net/connector.ts'
import { HttpClient, redact } from '../../src/core/net/http.ts'
import { parseXml, textOf } from '../../src/core/net/xml.ts'
import { createRpcClient, portPair, serveRpc } from '../../src/shared/rpc.ts'
import { BackendError } from '../../src/core/errors.ts'
import { bufferStream } from '../../src/core/util/streams.ts'
import { createTestContext } from '../support/context.ts'

let server: http.Server, proxy: http.Server, base: string, tunnels = 0, flaky = 0, resets = 0, received = 0
beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    if (req.url === '/cut') return void req.on('error', () => {}).once('data', () => req.socket.destroy())
    if (req.url === '/hasty') return void res.end('Welcome')
    if (req.url === '/large') return void res.end(Buffer.alloc(8e6))
    if (req.url === '/stuck') return void res.writeHead(200, { 'content-length': '9000000' }).write(Buffer.alloc(8e6))
    if (req.url!.startsWith('/deny')) { res.writeHead(403).end('no'); return }
    try { for await (const c of req) chunks.push(c as Buffer) } catch { return } // The client gave up.
    if (req.url === '/store') received++
    if (req.url === '/redirect') return void res.writeHead(307, { location: '/echo' }).end()
    if (req.url === '/flaky' && flaky++ < 1) return void res.writeHead(503, { 'retry-after': '0' }).end()
    if (req.url === '/reset' && resets++ < 1) return void req.socket.destroy()
    if (req.url === '/auth' && req.headers.authorization !== 'Bearer 2') return void res.writeHead(401).end()
    if (req.url === '/slow') return
    res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString(), headers: req.headers }))
  }).listen(0, '127.0.0.1')
  server.on('checkContinue', (req, res) => { if (req.url === '/deny') { res.writeHead(403).write('Access'); setTimeout(() => res.end('Denied'), 30) } else if (req.url === '/hasty') res.end('Welcome'); else { res.writeContinue(); server.emit('request', req, res) } })
  await new Promise(r => server.once('listening', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  proxy = http.createServer().listen(0, '127.0.0.1')
  proxy.on('connect', (req, client, head) => { tunnels++; const [h, p] = req.url!.split(':'); const up = net.connect(Number(p), h, () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); up.write(head); up.pipe(client).pipe(up) }); up.on('error', () => client.destroy()); client.on('error', () => up.destroy()) })
  await new Promise(r => proxy.once('listening', r))
})
afterAll(() => { server.closeAllConnections(); server.close(); proxy.closeAllConnections(); proxy.close() })

describe('HttpClient', () => {
  const make = (o: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}, options = {}) => new HttpClient({ context: createTestContext({ options: { 'connection.retry': '1', ...options } }), baseUrl: base, ...o })
  it('sends bodies, follows redirects and replays them', async () => {
    const c = make()
    expect(await c.json({ method: 'POST', url: '/redirect', json: { a: 1 } })).toMatchObject({ method: 'POST', body: '{"a":1}' })
    expect(await c.json({ method: 'PUT', url: '/echo', body: bufferStream('stream'), contentLength: 6 })).toMatchObject({ body: 'stream', headers: { 'content-length': '6' } })
    c.close()
  })
  it('repeats retriable failures and connection resets', async () => {
    const c = make()
    expect((await c.json({ url: '/flaky' })).method).toBe('GET')
    expect((await c.json({ url: '/reset' })).method).toBe('GET')
    c.close()
  })
  it('refreshes authorization once', async () => {
    let token = 1
    const c = make({ authorize: r => { r.headers.authorization = `Bearer ${token}` }, onUnauthorized: async () => { token++; return true } })
    expect((await c.json({ url: '/auth' })).headers.authorization).toBe('Bearer 2')
    c.close()
  })
  it('surfaces an early rejection with expect-continue', async () => {
    let reason = ''
    const c = make({ mapError: (_, body) => { reason = body.toString(); return undefined } })
    await expect(c.request({ method: 'PUT', url: '/deny', body: bufferStream(Buffer.alloc(1e6)), contentLength: 1e6, expectContinue: true })).rejects.toMatchObject({ code: 'access-denied', status: 403 })
    expect(reason).toBe('AccessDenied')
    // The connection still waits for the body that was never sent, so it must not be reused.
    await expect.poll(() => new Promise(r => server.getConnections((_, n) => r(n)))).toBe(0)
    expect((await c.json({ method: 'PUT', url: '/echo', body: bufferStream('ok'), contentLength: 2, expectContinue: true })).body).toBe('ok')
    c.close()
  })
  it('reports a failing body as what it is, without repeating the request', async () => {
    const c = make()
    const broken = (code: string, data?: string) => new Readable({ read() { if (data) { this.push(data); data = undefined } else this.destroy(Object.assign(new Error('gone'), { code })) } })
    const put = (body: Readable | (() => Readable), more = {}) => c.request({ method: 'PUT', url: '/echo', contentLength: 5, body, ...more })
    await expect(put(broken('ENOENT'))).rejects.toMatchObject({ code: 'local-not-found' })
    await expect(put(broken('ENOENT', 'ab'), { expectContinue: true })).rejects.toMatchObject({ code: 'local-not-found' })
    let opened = 0
    await expect(put(() => { opened++; return broken('EACCES', 'ab') })).rejects.toMatchObject({ code: 'local-access-denied' })
    expect(opened).toBe(1)
    // The other way round, the connection is to blame, although the pipeline destroys the body with the same error.
    await expect(c.request({ method: 'PUT', url: '/cut', contentLength: 1e7, body: Readable.from((function* () { for (let i = 0; i < 100; i++) yield Buffer.alloc(1e5) })()) })).rejects.toMatchObject({ code: 'connection-lost' })
    await expect(put(new Readable({ read() {} }), { signal: AbortSignal.timeout(30) })).rejects.toMatchObject({ code: 'canceled' })
    c.close()
  })
  it('does not believe a success that comes before the content', async () => {
    const c = make()
    const slow = () => Readable.from((async function* () { yield Buffer.alloc(1000); await new Promise(r => setTimeout(r, 200)); yield Buffer.alloc(1000) })())
    for (const more of [{}, { expectContinue: true }]) {
      await expect(c.request({ method: 'PUT', url: '/hasty', body: slow(), contentLength: 2000, ...more })).rejects.toMatchObject({ code: 'interoperability' })
      await expect(c.request({ method: 'PUT', url: '/hasty', body: slow(), ...more })).rejects.toMatchObject({ code: 'interoperability' })
    }
    await expect(c.request({ method: 'PUT', url: '/hasty', body: 'text', expectContinue: true })).rejects.toMatchObject({ code: 'interoperability' })
    for (const n of [1, 70_000, 3e6]) expect((await c.json({ method: 'PUT', url: '/echo', body: bufferStream(Buffer.alloc(n, 97)), contentLength: n })).body.length).toBe(n)
    c.close()
  })
  it('never sends more or less than announced', async () => {
    const c = make()
    const before = received
    for (const chunks of [['abcdefghij'], ['abcde', 'f'], ['ab', 'cdef'], ['abc'], []]) {
      await expect(c.request({ method: 'PUT', url: '/store', body: Readable.from(chunks.map(x => Buffer.from(x)), { objectMode: false }), contentLength: 5 })).rejects.toMatchObject({ code: 'local-io' })
    }
    expect(received).toBe(before)
    await c.send({ method: 'PUT', url: '/store', body: Readable.from([Buffer.from('ab'), Buffer.from('cde'), Buffer.alloc(0)], { objectMode: false }), contentLength: 5 })
    expect(received).toBe(before + 1)
    c.close()
  })
  it('tells pauses of our own side from a silent server', async () => {
    const c = make({}, { 'connection.retry': '0' })
    const pause = () => new Promise(r => setTimeout(r, 350))
    const total = async (body: Readable) => { let n = 0; for await (const chunk of body) n += (chunk as Buffer).length; return n }
    const large = await c.request({ url: '/large', timeout: 100 })
    await pause()
    expect(await total(large.body)).toBe(8e6)
    const stuck = await c.request({ url: '/stuck', timeout: 100 })
    await pause()
    await expect(total(stuck.body)).rejects.toMatchObject({ code: 'connection-timeout' })
    const slow = Readable.from((async function* () { yield 'ab'; await pause(); yield 'cde' })())
    expect(await c.json({ method: 'PUT', url: '/echo', contentLength: 5, body: slow, timeout: 100 })).toMatchObject({ body: 'abcde' })
    // Kept-alive connections collect no listeners.
    const sockets = new Set<unknown>()
    for (let i = 0; i < 12; i++) { const r = await c.request({ url: '/echo' }); const { socket } = r.body as http.IncomingMessage; sockets.add(socket); await r.discard(); await expect.poll(() => socket.listenerCount('timeout')).toBeLessThan(3) }
    expect(sockets.size).toBeLessThan(12)
    await expect(c.request({ method: 'PUT', url: '/slow', contentLength: 5, body: bufferStream('abcde'), timeout: 100 })).rejects.toMatchObject({ code: 'connection-timeout' })
    c.close()
  })
  it('cancels and times out', async () => {
    const c = make({}, { 'connection.retry': '0' })
    await expect(c.request({ url: '/slow', signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: 'canceled' })
    await expect(c.request({ url: '/slow', timeout: 80 })).rejects.toMatchObject({ code: 'connection-timeout' })
    c.close()
  })
  it('tunnels through an HTTP proxy', async () => {
    const trust = { verify: async () => true }
    const connector = createConnector({ trust, proxy: async () => ({ kind: 'http', host: '127.0.0.1', port: (proxy.address() as AddressInfo).port }) })
    const c = new HttpClient({ context: createTestContext({ connector }), baseUrl: base })
    expect((await c.json({ url: '/echo' })).method).toBe('GET')
    expect(tunnels).toBe(1)
    c.close()
  })
  it('masks secrets in the transcript', async () => {
    const context = createTestContext()
    const c = new HttpClient({ context, baseUrl: base, authorize: r => { r.headers.authorization = 'Bearer topsecret' } })
    await c.send({ url: '/echo?X-Amz-Signature=topsecret' })
    await c.send({ url: '/echo?uploadType=resumable&upload_id=topsecret', headers: { 'X-GUploader-UploadID': 'topsecret', DPoP: 'topsecret', location: 'https://host/o?name=a&upload_id=topsecret' } })
    expect(context.lines.length).toBeGreaterThan(3)
    expect(JSON.stringify(context.lines)).not.toContain('topsecret')
    // Signed and encrypted JSON web tokens inside a path
    for (const token of ['eyJhbGciOi.eyJzdWIi.c2ln-_x', 'eyJlbmMi..aXY.Y2lwaGVy.dGFn']) {
      await c.send({ method: 'PATCH', url: `/data/tus/${token}`, body: 'x' })
      await c.send({ url: '/deny', headers: { 'x-target': `https://host/data/tus/${token}?a=1` } }).catch(() => {})
      const error = await c.send({ url: `/deny/${token}` }).catch(e => e as Error)
      expect((error as Error).message).toBe('GET /deny/********: 403 Forbidden')
      expect(JSON.stringify(context.lines)).not.toContain(token.slice(-6))
    }
    c.close()
  })
})

it('masks signatures that Azure and S3 quote', () => {
  expect(redact('<Code>SignatureDoesNotMatch</Code><SignatureProvided>1b/G+M=</SignatureProvided>')).toBe('<Code>SignatureDoesNotMatch</Code><SignatureProvided>********</SignatureProvided>')
  expect(redact("The MAC signature found in the HTTP request 'q1+w/2=' is not the same as any computed signature.")).toBe("The MAC signature found in the HTTP request '********' is not the same as any computed signature.")
})
it('masks tokens in quoted headers and JSON, but not the reason of a failure', () => {
  expect(redact('host:sts.amazonaws.com\nx-amz-date:20261226T000000Z\nx-amz-security-token:FwoGZXIvYXdz//topsecret==\n\nhost')).toBe('host:sts.amazonaws.com\nx-amz-date:20261226T000000Z\nx-amz-security-token:********\n\nhost')
  expect(redact('authorization: Bearer topsecret')).toBe('authorization: Bearer ********')
  expect(redact('{"access_token": "topsecret","expires_in":3600,"password":"topsecret"}')).toBe('{"access_token": "********","expires_in":3600,"password":"********"}')
  expect(redact('Negotiate oRQwEqADCgEAoQsGCSqGSIb3EgECAg==, NTLM TlRMTVNTUAACAAAADAAMADgAAAA=')).toBe('Negotiate ********, NTLM ********')
  for (const text of ['The server does not accept NTLM authentication', 'Code: 403', 'Invalid password: too short', '{"code":"token_expired","message":"The token is not valid"}']) expect(redact(text)).toBe(text)
})
it('resolves XML namespaces and entities', () => {
  const n = parseXml('<?xml version="1.0"?><d:a xmlns:d="DAV:"><d:b x="1"> a &amp; b&#10;</d:b><c xmlns="urn:x"/></d:a>')
  expect(n).toMatchObject({ name: 'a', ns: 'DAV:' })
  expect(textOf(n, 'b')).toBe(' a & b\n')
  expect(n.children[1]!.ns).toBe('urn:x')
  expect(textOf(parseXml('<a><b><![CDATA[x &amp; <y>]]></b></a>'), 'b')).toBe('x &amp; <y>')
  const many = parseXml(`<l>${'<e>&quot;etag&quot;</e>'.repeat(20_000)}</l>`)
  expect(many.children).toHaveLength(20_000)
  expect(many.children.at(-1)!.text).toBe('"etag"')
  expect(() => parseXml('nope')).toThrow(BackendError)
})

it('carries results, errors and events over RPC', async () => {
  const [a, b] = portPair()
  const rpc = serveRpc<object, { ping: number }>(b, { async add(x: number, y: number) { return x + y }, async fail() { throw new BackendError('locked', 'nope', { path: '/x' }) } })
  const client = createRpcClient<{ add(x: number, y: number): Promise<number>; fail(): Promise<void>; other(): Promise<void> }, { ping: number }>(a)
  expect(await client.call('add', 1, 2)).toBe(3)
  await expect(client.call('fail')).rejects.toMatchObject({ code: 'locked', path: '/x' })
  await expect(client.call('other')).rejects.toMatchObject({ code: 'unsupported' })
  const got = new Promise(r => client.on('ping', r))
  rpc.emit('ping', 7)
  expect(await got).toBe(7)
})
