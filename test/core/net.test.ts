import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createConnector } from '../../src/core/net/connector.ts'
import { HttpClient } from '../../src/core/net/http.ts'
import { parseXml, textOf } from '../../src/core/net/xml.ts'
import { createRpcClient, portPair, serveRpc } from '../../src/shared/rpc.ts'
import { BackendError } from '../../src/core/errors.ts'
import { bufferStream } from '../../src/core/util/streams.ts'
import { createTestContext } from '../support/context.ts'

let server: http.Server, proxy: http.Server, base: string, tunnels = 0, flaky = 0, resets = 0
beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    if (req.url === '/deny') { res.writeHead(403).end('no'); return }
    for await (const c of req) chunks.push(c as Buffer)
    if (req.url === '/redirect') return void res.writeHead(307, { location: '/echo' }).end()
    if (req.url === '/flaky' && flaky++ < 1) return void res.writeHead(503, { 'retry-after': '0' }).end()
    if (req.url === '/reset' && resets++ < 1) return void req.socket.destroy()
    if (req.url === '/auth' && req.headers.authorization !== 'Bearer 2') return void res.writeHead(401).end()
    if (req.url === '/slow') return
    res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString(), headers: req.headers }))
  }).listen(0, '127.0.0.1')
  server.on('checkContinue', (req, res) => { if (req.url === '/deny') res.writeHead(403).end('no'); else { res.writeContinue(); server.emit('request', req, res) } })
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
    const c = make()
    await expect(c.request({ method: 'PUT', url: '/deny', body: bufferStream(Buffer.alloc(1e6)), contentLength: 1e6, expectContinue: true })).rejects.toMatchObject({ code: 'access-denied', status: 403 })
    expect((await c.json({ method: 'PUT', url: '/echo', body: bufferStream('ok'), contentLength: 2, expectContinue: true })).body).toBe('ok')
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
    expect(context.lines.length).toBeGreaterThan(3)
    expect(JSON.stringify(context.lines)).not.toContain('topsecret')
    c.close()
  })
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
