import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { Credentials, LoginPrompt } from '../../../src/core/contracts/index.ts'
import { createProxyConnector, createProxyState } from '../../../src/core/proxy/index.ts'
import type { ProxyConnectorOptions } from '../../../src/core/proxy/index.ts'
import { testCredentials, testLogger, testPreferences } from '../auth/support.ts'

const closers: (() => void)[] = []
afterEach(() => { for (const c of closers.splice(0)) c() })
async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>()
  server.on('connection', s => { sockets.add(s); s.on('error', () => undefined); s.once('close', () => sockets.delete(s)) })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  closers.push(() => { server.close(); for (const s of sockets) s.destroy() })
  return (server.address() as AddressInfo).port
}
/** CONNECT proxy that sends every tunnel to the echo server, whatever the target is. */
async function httpProxy(echo: number, login?: string): Promise<{ port: number; targets: string[]; rejected: number }> {
  const seen = { port: 0, targets: [] as string[], rejected: 0 }
  const server = http.createServer()
  server.on('connect', (req, client) => {
    if (login && req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from(login).toString('base64')) { seen.rejected++; return void client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="x"\r\n\r\n') }
    seen.targets.push(req.url!)
    const up = net.connect(echo, '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(client).pipe(up) })
    up.on('error', () => client.destroy())
    client.on('error', () => up.destroy())
  })
  seen.port = await listen(server)
  return seen
}
/** SOCKS5 server (RFC 1928, 1929) with user name and password. */
async function socksProxy(echo: number, user: string, password: string): Promise<{ port: number; targets: string[] }> {
  const seen = { port: 0, targets: [] as string[] }
  seen.port = await listen(net.createServer(client => {
    let step = 0
    client.on('data', (d: Buffer) => {
      if (step === 0) {
        const offered = d.subarray(2, 2 + d[1]!).includes(2)
        step = 1
        client.write(Buffer.from([5, offered ? 2 : 0xff]))
        if (!offered) client.end()
      } else if (step === 1) {
        const u = d.toString('utf8', 2, 2 + d[1]!), p = d.toString('utf8', 3 + d[1]!)
        const ok = u === user && p === password
        step = 2
        client.write(Buffer.from([1, ok ? 0 : 1]))
        if (!ok) client.end()
      } else if (step === 2) {
        step = 3
        seen.targets.push(`${d.toString('utf8', 5, 5 + d[4]!)}:${d.readUInt16BE(5 + d[4]!)}`)
        const up = net.connect(echo, '127.0.0.1', () => { client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 1])); up.pipe(client).pipe(up) })
        up.on('error', () => client.destroy())
      }
    })
  }))
  return seen
}
const echoServer = () => listen(net.createServer(s => s.pipe(s)))
async function deadPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  await new Promise(r => server.close(r))
  return port
}
function setup(options: Record<string, string>, o: Partial<ProxyConnectorOptions> & { system?: string; answers?: (Credentials | null)[] } = {}) {
  const asked: LoginPrompt[] = []
  const lookups: string[] = []
  const credentials = testCredentials()
  const log = testLogger()
  const connector = createProxyConnector({
    options: testPreferences(options), trust: { verify: async () => false }, timeout: 5000, credentials, log,
    platform: { resolveSystemProxy: async url => { lookups.push(url); return o.system ?? 'DIRECT' } },
    prompt: async p => { asked.push(p); await new Promise(r => setTimeout(r, 30)); return o.answers?.shift() ?? null },
    ...o,
  })
  return { connector, asked, lookups, credentials, log }
}
async function roundTrip(connector: ReturnType<typeof setup>['connector'], host: string, port: number): Promise<string> {
  const socket = await connector.connect({ host, port })
  socket.write('hello')
  const reply = await new Promise<string>((resolve, reject) => { socket.once('data', (d: Buffer) => resolve(d.toString())); socket.once('error', reject) })
  socket.destroy()
  return reply
}

describe('createProxyConnector', () => {
  it('uses the system proxy, skips unreachable ones and remembers that', async () => {
    const proxy = await httpProxy(await echoServer())
    const state = createProxyState()
    const { connector, lookups } = setup({}, { state, system: `PROXY 127.0.0.1:${await deadPort()}; PROXY 127.0.0.1:${proxy.port}` })
    expect(await roundTrip(connector, 'files.test', 22)).toBe('hello')
    expect(await roundTrip(connector, 'files.test', 80)).toBe('hello')
    expect(proxy.targets).toEqual(['files.test:22', 'files.test:80'])
    expect(lookups).toEqual(['https://files.test:22/', 'http://files.test:80/'])
    expect(state.unreachable.size).toBe(1)
  })
  it('connects directly when disabled, for loopback and for bypassed targets', async () => {
    const echo = await echoServer()
    const manual = { 'connection.proxy.url': `127.0.0.1:${await deadPort()}` }
    expect(await roundTrip(setup(manual).connector, '127.0.0.1', echo)).toBe('hello')
    const { connector, lookups } = setup({ 'connection.proxy.enable': 'false', ...manual }, { system: 'PROXY 127.0.0.1:1' })
    expect(await roundTrip(connector, 'localhost', echo)).toBe('hello')
    expect(lookups).toEqual([])
  })
  it('asks once for the password, for parallel connections too, and saves it', async () => {
    const proxy = await httpProxy(await echoServer(), 'joe:se:cret')
    const options = { 'connection.proxy.url': `http://127.0.0.1:${proxy.port}` }
    const { connector, asked, credentials, log } = setup(options, { answers: [{ username: 'joe', password: 'wrong' }, { username: 'joe', password: 'se:cret', save: true }] })
    expect(await Promise.all([1, 2, 3].map(() => roundTrip(connector, 'files.test', 22)))).toEqual(['hello', 'hello', 'hello'])
    expect(asked.map(p => p.fields.username?.value)).toEqual([undefined, 'joe'])
    // Another run finds the saved password.
    const next = setup(options, { credentials })
    expect(await roundTrip(next.connector, 'files.test', 22)).toBe('hello')
    expect(next.asked).toEqual([])
    expect(log.text()).not.toContain('se:cret')
  })
  it('reports a dismissed prompt as canceled login', async () => {
    const proxy = await httpProxy(await echoServer(), 'joe:x')
    await expect(setup({ 'connection.proxy.url': `127.0.0.1:${proxy.port}` }).connector.connect({ host: 'files.test', port: 22 })).rejects.toMatchObject({ code: 'login-canceled' })
  })
  it('logs in to a SOCKS5 proxy that resolves names itself', async () => {
    const proxy = await socksProxy(await echoServer(), 'joe', 'secret')
    const { connector, asked } = setup({ 'connection.proxy.url': `socks5://127.0.0.1:${proxy.port}` }, { answers: [{ username: 'joe', password: 'bad' }, { username: 'joe', password: 'secret' }] })
    expect(await roundTrip(connector, 'files.test', 2222)).toBe('hello')
    expect(asked).toHaveLength(2)
    expect(proxy.targets).toEqual(['files.test:2222'])
  })
  it('takes proxies with passwords from the environment', async () => {
    const echo = await echoServer()
    const proxy = await httpProxy(echo, 'joe:secret')
    const environment = { all_proxy: `http://joe:secret@127.0.0.1:${proxy.port}`, no_proxy: '<local>' }
    const { connector, asked, lookups } = setup({}, { environment })
    expect(await roundTrip(connector, 'files.test', 22)).toBe('hello')
    expect(asked).toEqual([])
    expect(lookups).toEqual([])
  })
  it('does not connect directly when a proxy address in the environment is not valid', async () => {
    const { connector } = setup({}, { environment: { all_proxy: 'http://joe:hunter2@proxy:99999' } })
    const error = await connector.connect({ host: 'files.test', port: 22 }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'proxy-failure', message: 'The proxy address in the environment is not valid' })
  })
  it('remembers a login although the proxy cannot reach the first target', async () => {
    const seen: string[] = []
    const port = await listen(net.createServer(s => { s.on('data', d => {
      const text = d.toString()
      seen.push(/authorization/i.test(text) ? 'login' : 'anonymous')
      s.write(!/authorization/i.test(text) ? 'HTTP/1.1 407 x\r\nProxy-Authenticate: Basic\r\nContent-Length: 0\r\n\r\n' : /down/.test(text) ? 'HTTP/1.1 502 x\r\nContent-Length: 0\r\n\r\n' : 'HTTP/1.1 200 OK\r\n\r\n')
    }) }))
    const { connector, asked } = setup({ 'connection.proxy.url': `127.0.0.1:${port}` }, { answers: [{ username: 'joe', password: 'x' }] })
    await expect(connector.connect({ host: 'down.test', port: 22 })).rejects.toMatchObject({ code: 'proxy-failure', message: expect.stringContaining('502') })
    ;(await connector.connect({ host: 'files.test', port: 22 })).destroy()
    expect(asked).toHaveLength(1)
  })
  it('keeps and saves a login when TLS with the target fails behind the tunnel', async () => {
    const proxy = await httpProxy(await echoServer(), 'joe:x')
    const { connector, asked, credentials } = setup({ 'connection.proxy.url': `127.0.0.1:${proxy.port}` }, { answers: [{ username: 'joe', password: 'x', save: true }] })
    const [secure, plain] = await Promise.allSettled([connector.connect({ host: 'files.test', port: 443, tls: {} }), roundTrip(connector, 'files.test', 22)])
    expect(secure).toMatchObject({ status: 'rejected', reason: { code: 'ssl-failure' } })
    expect(plain).toMatchObject({ status: 'fulfilled', value: 'hello' })
    expect(asked).toHaveLength(1)
    expect(credentials.secrets.size).toBe(1)
  })
  it('leaves the question about the proxy password to the window when the caller cannot cancel', async () => {
    const proxy = await httpProxy(await echoServer(), 'joe:x')
    const signals: unknown[] = []
    const { connector } = setup({ 'connection.proxy.url': `127.0.0.1:${proxy.port}` }, { prompt: async (_p, signal) => { signals.push(signal !== undefined); return { username: 'joe', password: 'x' } } })
    expect(await roundTrip(connector, 'files.test', 22)).toBe('hello')
    const other = setup({ 'connection.proxy.url': `127.0.0.1:${proxy.port}` }, { prompt: async (_p, signal) => { signals.push(signal !== undefined); return { username: 'joe', password: 'x' } } })
    ;(await other.connector.connect({ host: 'files.test', port: 22, signal: new AbortController().signal })).destroy()
    expect(signals).toEqual([false, true])
  })
  it('keeps the password of an unreachable proxy out of the error', async () => {
    const { connector, log } = setup({ 'connection.proxy.url': `http://joe:hunter2@127.0.0.1:${await deadPort()}` })
    const error = await connector.connect({ host: 'files.test', port: 22 }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'proxy-failure' })
    expect(String(error) + log.text()).not.toContain('hunter2')
  })
  it('can be canceled while a proxy does not answer', async () => {
    const port = await listen(net.createServer(() => undefined))
    for (const kind of ['http', 'socks5']) {
      const { connector } = setup({ 'connection.proxy.url': `${kind}://127.0.0.1:${port}` })
      await expect(connector.connect({ host: 'files.test', port: 22, signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: 'canceled' })
    }
  })
})
