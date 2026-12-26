import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import { createConnector } from '../../src/core/net/connector.ts'
import { HttpClient } from '../../src/core/net/http.ts'
import { BackendError } from '../../src/core/errors.ts'
import { parseXml } from '../../src/core/net/xml.ts'
import fs from 'node:fs'
import tls from 'node:tls'
import { createTestContext } from '../support/context.ts'

const closers: (() => void)[] = []
afterAll(() => { for (const c of closers) c() })
const listen = async (server: net.Server, host = '127.0.0.1') => { await new Promise<void>(r => server.listen(0, host, r)); closers.push(() => server.close()); return (server.address() as AddressInfo).port }

describe('redirect to another host', () => {
  const run = async (o: { headers?: Record<string, string>; request?: Record<string, string>; authorize?: boolean }) => {
    const seen: http.IncomingHttpHeaders[] = []
    const other = http.createServer((q, s) => { seen.push(q.headers); s.end('{}') })
    const otherPort = await listen(other)
    const first = http.createServer((q, s) => { s.writeHead(307, { location: `http://localhost:${otherPort}/x` }).end() })
    const port = await listen(first)
    const c = new HttpClient({ context: createTestContext(), baseUrl: `http://127.0.0.1:${port}`, ...(o.headers && { headers: o.headers }), ...(o.authorize && { authorize: r => { r.headers.authorization = 'Bearer topsecret' } }) })
    await c.send({ url: '/a', ...(o.request && { headers: o.request }) })
    c.close()
    return seen[0]!
  }
  it('keeps the token of authorize', async () => { expect(JSON.stringify(await run({ authorize: true }))).not.toContain('topsecret') })
  it('keeps client headers', async () => { expect(JSON.stringify(await run({ headers: { cookie: 'topsecret' } }))).not.toContain('topsecret') })
  it('keeps request headers', async () => { expect(JSON.stringify(await run({ request: { 'x-auth-token': 'topsecret' } }))).not.toContain('topsecret') })
})

it('does not let a host name add lines to the CONNECT request', async () => {
  let head = ''
  const port = await listen(net.createServer(s => { s.on('error', () => {}); s.on('data', d => { head += d; s.end('HTTP/1.1 502 x\r\n\r\n') }) }))
  const connector = createConnector({ trust: { verify: async () => true }, proxy: async () => ({ kind: 'http', host: '127.0.0.1', port }) })
  await connector.connect({ host: 'a.test:22 HTTP/1.1\r\nX-Injected: 1\r\nFoo: b', port: 22 }).catch(() => {})
  expect(head).not.toMatch(/^X-Injected/m)
})

it('accepts every 2xx answer to CONNECT', async () => {
  const port = await listen(net.createServer(s => { s.on('error', () => {}); s.once('data', () => s.write('HTTP/1.1 201 Fine\r\n\r\nhello')) }))
  const connector = createConnector({ trust: { verify: async () => true }, proxy: async () => ({ kind: 'http', host: '127.0.0.1', port }) })
  const s = await connector.connect({ host: 'a.test', port: 22 }); s.destroy()
})

it('closes a connection that is established after close()', async () => {
  const socket = new net.Socket()
  const { promise, resolve } = Promise.withResolvers<never>()
  const c = new HttpClient({ context: createTestContext({ connector: { connect: () => promise, upgrade: () => promise } }), baseUrl: 'http://127.0.0.1:1' })
  const request = c.request({ url: '/', signal: AbortSignal.timeout(30) }).catch((e: unknown) => e)
  await new Promise(r => setTimeout(r, 60))
  c.close()
  resolve(socket as never)
  await request
  await new Promise(r => setTimeout(r, 50))
  expect(socket.destroyed).toBe(true)
})
it('passes the signal of the request to the connector', async () => {
  let signal: AbortSignal | undefined
  const c = new HttpClient({ context: createTestContext({ connector: { connect: o => { signal = o.signal; return new Promise((_, reject) => o.signal?.addEventListener('abort', () => reject(new BackendError('canceled')))) }, upgrade: () => new Promise(() => {}) } }), baseUrl: 'http://127.0.0.1:1' })
  const r = await Promise.race([c.request({ url: '/', signal: AbortSignal.timeout(30) }).catch(e => e.code), new Promise(r => setTimeout(() => r('hangs'), 1500))])
  c.close()
  expect([r, signal?.aborted]).toEqual(['canceled', true])
})

it('does not cancel the requests that wait behind a cancelled one', async () => {
  const port = await listen(http.createServer((q, s) => { if (q.url !== '/stuck') s.end('ok') }))
  for (const more of [() => ({ signal: AbortSignal.timeout(80) }), () => ({ timeout: 80 })]) {
    const c = new HttpClient({ context: createTestContext({ options: { 'connection.retry': '0' } }), baseUrl: `http://127.0.0.1:${port}`, maxSockets: 1 })
    const stuck = c.request({ url: '/stuck', ...more() }).catch(e => e.code)
    // They only queue up behind a connection that exists.
    await new Promise(r => setTimeout(r, 20))
    const waiting = Promise.all([1, 2, 3].map(async () => (await c.request({ url: '/' })).text().catch(e => e.code)))
    expect(['canceled', 'connection-timeout']).toContain(await stuck)
    expect(await waiting).toEqual(['ok', 'ok', 'ok'])
    c.close()
  }
})
it('reports oversized headers without repeating the request', async () => {
  let requests = 0
  const port = await listen(net.createServer(s => { s.on('error', () => {}); s.once('data', () => { requests++; s.end('HTTP/1.1 200 OK\r\nx: ' + 'a'.repeat(100_000) + '\r\n\r\n') }) }))
  const c = new HttpClient({ context: createTestContext({ options: { 'connection.retry': '1' } }), baseUrl: `http://127.0.0.1:${port}` })
  const e = await c.request({ url: '/' }).catch(e => e)
  c.close()
  expect([e.code, requests]).toEqual(['interoperability', 1])
})

describe('hostile XML', () => {
  const bomb = `<?xml version="1.0"?><!DOCTYPE l [<!ENTITY a "aaaaaaaaaa">${Array.from({ length: 9 }, (_, i) => `<!ENTITY ${'bcdefghij'[i]} "${`&${'abcdefghij'[i]};`.repeat(10)}">`).join('')}]><l>&j;</l>`
  it('does not expand entities', () => { let text = ''; try { text = parseXml(bomb).text } catch { /* fine */ } expect(text.length).toBeLessThan(100) })
  it('leaves unknown entities alone', () => { expect(parseXml('<a>&constructor;&toString;</a>').text).toBe('&constructor;&toString;') })
  it('survives deep nesting', () => { const start = Date.now(); expect(() => parseXml('<a>'.repeat(200_000) + '</a>'.repeat(200_000))).toThrow(/Invalid XML/); expect(Date.now() - start).toBeLessThan(5000) })
  it('uses string prefixes only', () => { expect(parseXml('<constructor:a/>').ns).toBe('') })
  it('external entity', () => { let text = ''; try { text = parseXml('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///C:/Windows/win.ini">]><a>&x;</a>').text } catch { /* fine */ } expect(text).not.toContain('fonts') })
})
it('rejects truncated XML', () => { for (const x of ['<a><b>1</b>', '<a><b>1</b><b>2', '<a', '<a></b>', '<a><b></a></b>']) expect(() => parseXml(x), x).toThrow(/Invalid XML|Empty XML/) })
it('accepts complete documents', () => { for (const x of ['<a/>', '<a />\n', '<!-- <x> --><a></a >', '<?xml version="1.0"?><d:a xmlns:d="u"><b/></d:a><!-- <c> --> ', '<!DOCTYPE a><a>t</a>']) expect(parseXml(x).name, x).toBe('a') })
it('rejects an unclosed element that ends with an empty one', () => { expect(() => parseXml('<a><b/>')).toThrow(/Invalid XML/) })
it('accepts a valid certificate for an address', async () => {
  const pem = fs.readFileSync('test/core/auth/fixtures/server.pem', 'utf8')
  const port = await listen(tls.createServer({ key: pem, cert: pem }, s => { s.on('error', () => {}); s.end('ok') }))
  const before = tls.getCACertificates('default')
  tls.setDefaultCACertificates([...before, fs.readFileSync('test/core/auth/fixtures/ca.pem', 'utf8')])
  const reasons: string[] = []
  try { (await createConnector({ trust: { verify: async (_h, _c, reason) => { reasons.push(reason); return true } } }).connect({ host: '127.0.0.1', port, tls: {} })).destroy() } finally { tls.setDefaultCACertificates(before) }
  expect(reasons).toEqual([])
})
it('gives up on an endless redirect body', async () => {
  const port = await listen(http.createServer((q, s) => { if (q.url === '/end') return void s.end('{}'); s.writeHead(302, { location: '/end' }); const t = setInterval(() => s.write(Buffer.alloc(65536)), 1); s.on('close', () => clearInterval(t)) }))
  const c = new HttpClient({ context: createTestContext(), baseUrl: `http://127.0.0.1:${port}` })
  const r = await Promise.race([c.send({ url: '/' }).then(() => 'done'), new Promise(r => setTimeout(() => r('hangs'), 3000))])
  c.close()
  expect(r).toBe('done')
})
describe('redirect targets', () => {
  const to = async (location: string, request: object) => {
    const port = await listen(http.createServer((q, s) => { s.writeHead(307, { location }).end() }))
    const c = new HttpClient({ context: createTestContext(), baseUrl: `http://127.0.0.1:${port}` })
    const e = await c.send({ url: '/', ...request }).catch(e => e); c.close(); return e
  }
  it('does not post a form or JSON to another server', async () => {
    let body = ''
    const port = await listen(http.createServer((q, s) => { q.on('data', d => { body += d }).on('end', () => s.end()) }))
    for (const r of [{ json: { password: 'topsecret' } }, { body: new URLSearchParams({ password: 'topsecret' }) }]) expect(await to(`http://localhost:${port}/`, { method: 'POST', ...r })).toMatchObject({ code: 'interoperability' })
    expect(body).toBe('')
    await to(`http://localhost:${port}/`, { method: 'PUT', body: Buffer.from('content') })
    expect(body).toBe('content')
  })
  it('follows web addresses only', async () => { for (const l of ['ftp://127.0.0.1/', 'file:///c:/x', 'http://[bad']) expect(await to(l, {})).toMatchObject({ code: 'interoperability' }) })
})
