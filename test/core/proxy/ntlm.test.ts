import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { Credentials } from '../../../src/core/contracts/index.ts'
import { createProxyConnector } from '../../../src/core/proxy/index.ts'
import { testCredentials, testLogger, testPreferences } from '../auth/support.ts'

const python = path.resolve(process.platform === 'win32' ? '.venv-test/Scripts/python.exe' : '.venv-test/bin/python')
const root = path.resolve(`.tmp/review-security/ntlm-${process.pid}`)
const closers: (() => void)[] = []
// A Kerberos ticket of whoever runs the tests must not be used.
vi.stubEnv('KRB5CCNAME', path.join(root, 'no-ticket'))
afterEach(() => { for (const c of closers.splice(0)) c() })
afterAll(() => fs.rm(root, { recursive: true, force: true }))
const login = { username: 'CORP\\jörg', password: 'pä ss' }

async function startProxy(schemes: string, mode = 'strict'): Promise<{ port: number; events: string[] }> {
  await fs.mkdir(root, { recursive: true })
  await fs.writeFile(path.join(root, 'users'), 'CORP:jörg:pä ss\n')
  const child = spawn(python, ['-X', 'utf8', path.join(import.meta.dirname, 'ntlm_proxy.py'), schemes, mode, path.join(root, 'users')], { stdio: ['ignore', 'pipe', 'inherit'] })
  closers.push(() => child.kill())
  const events: string[] = []
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject).once('exit', () => reject(new Error('The proxy did not start')))
    createInterface(child.stdout).on('line', line => { if (/^\d+$/.test(line)) resolve(Number(line)); else events.push(line) })
  })
  return { port, events }
}
function setup(port: number, answers: (Credentials | null)[]) {
  const log = testLogger()
  const reasons: string[] = []
  const connector = createProxyConnector({
    options: testPreferences({ 'connection.proxy.url': `http://127.0.0.1:${port}` }), trust: { verify: async () => false }, timeout: 5000, credentials: testCredentials(), log,
    platform: { resolveSystemProxy: async () => 'DIRECT' }, prompt: async p => { reasons.push(p.reason); await new Promise(r => setTimeout(r, 20)); return answers.shift() ?? null },
  })
  const echo = async () => {
    const socket = await connector.connect({ host: 'files.test', port: 22 })
    socket.write('hello')
    const reply = await new Promise<string>((resolve, reject) => { socket.once('data', (d: Buffer) => resolve(d.toString())); socket.once('error', reject) })
    socket.destroy()
    return reply
  }
  return { echo, log, reasons }
}

describe.skipIf(!existsSync(python))('NTLM login, verified by pyspnego', () => {
  it.each([['NTLM', 'NTLM,Basic'], ['Negotiate', 'Negotiate']])('logs in with %s when the proxy offers %s', async (_scheme, schemes) => {
    const { port, events } = await startProxy(schemes)
    const { echo, log } = setup(port, [login])
    expect(await echo()).toBe('hello')
    expect(events).toEqual(['anonymous', 'anonymous', 'negotiate', 'user CORP\\jörg complete True'])
    expect(log.text()).not.toMatch(/pä ss|NTLM|TlRM/)
  })
  it('sends a wrong password once for all connections and never falls back to Basic', async () => {
    const { port, events } = await startProxy('Basic,NTLM')
    const { echo, reasons } = setup(port, [{ ...login, password: 'wrong' }, login])
    // The first five learn that a login is needed.
    expect(await Promise.all([1, 2, 3, 4, 5].map(echo))).toEqual(Array(5).fill('hello'))
    expect(events.filter(e => e.startsWith('refused'))).toHaveLength(1)
    expect(events.filter(e => e.startsWith('user'))).toHaveLength(5)
    expect(events.join()).not.toContain('basic')
    expect(reasons).toHaveLength(2)
    expect(reasons[1]).toContain('did not accept')
  })
  it('gives up when the proxy closes the connection between the messages', async () => {
    const { port, events } = await startProxy('NTLM', 'close')
    await expect(setup(port, [login, login]).echo()).rejects.toMatchObject({ code: 'proxy-failure', message: expect.stringMatching(/closed/i) })
    expect(events.filter(e => e === 'negotiate')).toHaveLength(1)
  })
  it('reports a proxy that only knows Kerberos, and uses Basic if that is offered as well', async () => {
    const only = await startProxy('Negotiate', 'kerberos')
    await expect(setup(only.port, [login]).echo()).rejects.toMatchObject({ code: 'proxy-failure', message: expect.stringContaining('not supported: Kerberos') })
    const both = await startProxy('Negotiate,Basic', 'kerberos')
    expect(await setup(both.port, [login]).echo()).toBe('hello')
    expect(both.events.at(-1)).toBe('basic CORP\\jörg:pä ss')
  })
})

describe('unusual proxies', () => {
  const serve = async (answers: string[]) => {
    const requests: string[] = []
    const server = net.createServer(s => s.on('error', () => undefined).on('data', d => { requests.push(d.toString()); const a = answers.shift(); if (a === undefined) s.destroy(); else if (a.endsWith('!')) s.end(a.slice(0, -1)); else s.write(a) }))
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    closers.push(() => server.close())
    return { port: (server.address() as AddressInfo).port, requests }
  }
  it('names a login method that is not supported without asking for a password', async () => {
    const { port } = await serve(['HTTP/1.1 407 x\r\nProxy-Authenticate: Digest realm="x", nonce="y"\r\nContent-Length: 0\r\n\r\n'])
    const { echo, reasons } = setup(port, [login])
    await expect(echo()).rejects.toMatchObject({ code: 'proxy-failure', message: expect.stringContaining('DIGEST') })
    expect(reasons).toEqual([])
  })
  it.each([
    ['closes the connection', 'HTTP/1.1 407 x\r\nProxy-Authenticate: Basic\r\nProxy-Connection: close\r\n\r\nbody!'], ['speaks HTTP 1.0', 'HTTP/1.0 407 x\r\nProxy-Authenticate: Basic\r\n\r\n'],
    ['sends an endless body', `HTTP/1.1 407 x\r\nProxy-Authenticate: Basic\r\nContent-Length: 99999999\r\n\r\n${'x'.repeat(5000)}`], ['does not name a method', 'HTTP/1.1 407 x\r\nContent-Length: 2\r\n\r\nno'],
    ['sends chunks with trailers', 'HTTP/1.1 407 x\r\nProxy-Authenticate: Basic\r\nTransfer-Encoding: chunked\r\n\r\n3;a=b\r\nabc\r\n0\r\nX: y\r\n\r\n'],
  ])('logs in with Basic when the proxy %s', async (_name, denial) => {
    const { port, requests } = await serve([denial, denial, 'HTTP/1.1 200 OK\r\n\r\n', 'hello'])
    expect(await setup(port, [{ username: 'joe', password: 'x' }]).echo()).toBe('hello')
    expect(requests.map(r => /authorization: (.*)\r/i.exec(r)?.[1])).toEqual([undefined, undefined, 'Basic am9lOng=', undefined])
  })
  it('does not send an unconfirmed password from every connection when the proxy hangs up', async () => {
    let sent = 0
    const server = net.createServer(s => s.on('error', () => undefined).on('data', d => { if (/authorization/i.test(d.toString())) { sent++; s.destroy() } else s.write('HTTP/1.1 407 x\r\nProxy-Authenticate: Basic\r\nContent-Length: 0\r\n\r\n') }))
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    closers.push(() => server.close())
    const { echo } = setup((server.address() as AddressInfo).port, [login])
    const results = await Promise.allSettled([echo(), echo(), echo(), echo()])
    expect(results.map(r => r.status === 'rejected' && r.reason.code)).toEqual(Array(4).fill('proxy-failure'))
    expect(sent).toBe(1)
  })
  it('ends with an error when the proxy hangs up or talks nonsense', async () => {
    for (const answers of [[], ['HTTP/1.1 407 x!'], ['SSH-2.0-x\r\n\r\n'], ['x'.repeat(70_000)]]) await expect(setup((await serve(answers)).port, [login]).echo()).rejects.toMatchObject({ code: 'proxy-failure' })
  })
})
