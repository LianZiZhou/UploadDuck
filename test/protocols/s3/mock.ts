import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach } from 'vitest'
import type { PathRef } from '../../../src/core/contracts/index.ts'
import { connect, createSession } from './peer.ts'
import type { ConnectOptions } from './peer.ts'

export interface Seen { method: string; host: string; path: string; query: URLSearchParams; headers: http.IncomingHttpHeaders; body: Buffer }
export interface Answer { status?: number; headers?: Record<string, string>; body?: string | Buffer; /** Close the connection after the body. */ cut?: boolean; /** Milliseconds before the answer. */ delay?: number }
/** Answers one request; undefined continues with the next handler. */
export type Handler = (r: Seen) => Answer | undefined

export const xml = (body: string) => '<?xml version="1.0" encoding="UTF-8"?>\n' + body
export const fail = (status: number, code: string, extra = '', headers: Record<string, string> = {}): Answer => ({ status, headers, body: xml(`<Error><Code>${code}</Code><Message>${code} message</Message>${extra}</Error>`) })
export const volume = (path: string): PathRef => ({ path, type: 'volume' })
export const MIB = 1024 * 1024

export const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c() })

/** Behaviour of Amazon and of compatible stores that moto does not show. */
export async function mock(...handlers: Handler[]) {
  const seen: Seen[] = []
  const running = new Set<http.ServerResponse>()
  const answer = async (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => {
    running.add(res)
    res.once('close', () => running.delete(res))
    const url = new URL(req.url!, 'http://x')
    const r: Seen = { method: req.method!, host: req.headers.host!, path: url.pathname, query: url.searchParams, headers: req.headers, body }
    seen.push(r)
    for (const handler of handlers) {
      const a = handler(r)
      if (!a) continue
      if (a.delay) await new Promise(r => setTimeout(r, a.delay))
      const content = Buffer.from(a.body as string ?? '')
      res.writeHead(a.status ?? 200, { 'content-length': String(a.cut ? content.length + 10 : content.length), ...a.headers })
      if (a.cut) { res.write(content); setTimeout(() => res.destroy(), 50) } else res.end(r.method === 'HEAD' ? undefined : content)
      return
    }
    res.writeHead(501).end(xml(`<Error><Code>NotImplemented</Code><Message>${r.method} ${req.url}</Message></Error>`))
  }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => { chunks.push(c) }).on('end', () => { void answer(req, res, Buffer.concat(chunks)) }).on('error', () => { /* the client gave up */ })
  })
  // Like Amazon: decide on the headers and ask for the body only when the request is acceptable.
  server.on('checkContinue', (req, res) => {
    const url = new URL(req.url!, 'http://x')
    const early = handlers.map(h => h({ method: 'EARLY', host: req.headers.host!, path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.alloc(0) })).find(Boolean)
    if (early) { seen.push({ method: 'EARLY', host: req.headers.host!, path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.alloc(0) }); res.writeHead(early.status!, early.headers); res.end(early.body); return }
    res.writeContinue()
    server.emit('request', req, res)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  cleanup.push(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address() as AddressInfo
  return { seen, port, /** Requests without a complete answer. */ open: () => running.size, /** Ends idle connections. */ drop: async () => { server.closeIdleConnections(); await new Promise(r => setTimeout(r, 50)) }, connect: async (o: ConnectOptions = {}) => { const s = await connect(port, o); cleanup.push(() => s.close()); seen.length = 0; return s }, session: (o: ConnectOptions = {}) => createSession(port, o) }
}

export const buckets: Handler = r => r.method === 'GET' && r.path === '/' && r.host.startsWith('s3.') && !r.query.has('location') ? { body: xml('<ListAllMyBucketsResult><Buckets><Bucket><Name>one</Name><CreationDate>2020-01-02T03:04:05.000Z</CreationDate></Bucket></Buckets></ListAllMyBucketsResult>') } : undefined
export const region = (name: string): Handler => r => r.method === 'HEAD' && r.path === '/' ? { headers: { 'x-amz-bucket-region': name } } : undefined
export const plainBuckets: Handler = r => r.method === 'GET' && r.path === '/' ? { body: xml('<ListAllMyBucketsResult><Buckets/></ListAllMyBucketsResult>') } : undefined
