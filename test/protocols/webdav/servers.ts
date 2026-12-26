import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Host } from '../../../src/core/contracts/index.ts'
import { descriptors } from '../../../src/protocols/webdav/descriptor.ts'
import { WebDavSession } from '../../../src/protocols/webdav/session.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'

export const python = resolve(process.platform === 'win32' ? '.venv-test/Scripts/python.exe' : '.venv-test/bin/python')
export const hasPython = existsSync(python)
if (!hasPython) console.warn('Skipping WebDAV tests against wsgidav: .venv-test is missing')

// The login must not use the ticket of whoever runs the tests.
process.env.KRB5CCNAME = resolve('.tmp/webdav/no-ticket')

export const temporary = async (): Promise<string> => {
  const base = resolve('.tmp/webdav')
  await mkdir(base, { recursive: true })
  return mkdtemp(join(base, 'run-'))
}

export interface TestServer { port: number; root: string; stop(): Promise<void> }

/** Runs wsgidav on a free port with an empty folder. */
export async function startWsgidav(auth: 'anonymous' | 'basic' | 'digest', ...flags: string[]): Promise<TestServer> {
  const directory = await temporary()
  const root = join(directory, 'root')
  const child = spawn(python, [fileURLToPath(new URL('wsgidav_server.py', import.meta.url)), root, auth, ...flags], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  const exited = new Promise<void>(done => child.once('exit', () => done()))
  const port = await new Promise<number>((done, fail) => {
    createInterface({ input: child.stdout }).once('line', line => done(Number(line)))
    child.once('exit', code => fail(new Error(`wsgidav exited with ${code}`)))
  })
  return { port, root, async stop() { child.stdin.end(); await exited; await rm(directory, { recursive: true, force: true }) } }
}

export interface MockRequest { method: string; url: string; headers: http.IncomingHttpHeaders; body: string; socket: IncomingMessage['socket'] }
export interface MockServer { port: number; requests: MockRequest[]; server: http.Server; stop(): Promise<void> }

/** Runs `handler` with the complete request; everything is recorded. */
export async function startMock(handler: (request: MockRequest, response: ServerResponse) => unknown, create: (l: RequestListener) => http.Server = http.createServer): Promise<MockServer> {
  const requests: MockRequest[] = []
  const server = create(async (req, res) => {
    const chunks: Buffer[] = []
    try { for await (const chunk of req) chunks.push(chunk as Buffer) } catch { return }
    const request = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString(), socket: req.socket }
    requests.push(request)
    await handler(request, res)
    if (!res.writableEnded) res.end()
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return { port: (server.address() as AddressInfo).port, requests, server, stop: () => new Promise(done => { server.closeAllConnections(); server.close(() => done()) }) }
}

/** Reused connections: parallel test runs would otherwise use up the local ports of the machine. */
const upstreams = new http.Agent({ keepAlive: true })

/** Passes a request on to another server. `change` adapts the headers of the answer. */
export function forward(target: number, req: IncomingMessage, res: ServerResponse, change: (h: http.IncomingHttpHeaders) => http.OutgoingHttpHeaders = h => h): void {
  const { expect: _, ...headers } = req.headers
  const upstream = http.request({ host: '127.0.0.1', port: target, method: req.method, path: req.url, headers, agent: upstreams }, answer => {
    const { connection: __, ...rest } = answer.headers
    res.writeHead(answer.statusCode!, change(rest))
    answer.pipe(res)
  })
  upstream.on('error', () => res.destroy())
  res.on('close', () => { if (!res.writableFinished) upstream.destroy() })
  req.pipe(upstream)
}

/** Runs `handler` on requests whose body has not been read; the handler decides about `100 Continue`. */
export async function startFront(handler: (req: IncomingMessage, res: ServerResponse) => unknown): Promise<{ port: number; stop(): Promise<void> }> {
  const server = http.createServer((req, res) => void handler(req, res))
  server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => void handler(req, res))
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return { port: (server.address() as AddressInfo).port, stop: () => new Promise(done => { server.closeAllConnections(); server.close(() => done()) }) }
}

export interface MockEntry { href: string; props?: string; folder?: boolean; status?: string }
/** A `response` element of a multistatus document. */
export function entry({ href, props = '', folder, status }: MockEntry): string {
  if (status) return `<D:response><D:href>${href}</D:href><D:status>HTTP/1.1 ${status}</D:status></D:response>`
  return `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:resourcetype>${folder ? '<D:collection/>' : ''}</D:resourcetype>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
}
export function multistatus(response: ServerResponse, entries: (MockEntry | string)[], headers: http.OutgoingHttpHeaders = {}): void {
  response.writeHead(207, { 'content-type': 'application/xml; charset=utf-8', ...headers })
  response.end(`<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${entries.map(e => typeof e === 'string' ? e : entry(e)).join('\n')}</D:multistatus>`)
}

export const [dav, davs] = descriptors as [typeof descriptors[0], typeof descriptors[0]]

export function createSession(port: number, options: TestContextOptions & { host?: Partial<Host>; secure?: boolean } = {}): { session: WebDavSession; context: TestContext } {
  const { host, secure, ...rest } = options
  const descriptor = secure ? davs : dav
  const context = createTestContext(rest)
  return { session: new WebDavSession(testHost(descriptor, { port, ...host }), descriptor, context), context }
}
export async function openSession(port: number, options: Parameters<typeof createSession>[1] = {}): Promise<{ session: WebDavSession; context: TestContext }> {
  const made = createSession(port, options)
  await made.session.connect()
  return made
}
