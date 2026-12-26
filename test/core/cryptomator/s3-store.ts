import { createHash } from 'node:crypto'
import http from 'node:http'
import { duplexPair } from 'node:stream'
import type { Duplex } from 'node:stream'
import type { Connector } from '../../../src/core/contracts/index.ts'

/**
 * How a request fails. `unsent`: no connection, the server learns nothing. `reset`: the connection breaks before the request
 * is carried out, `unanswered`: afterwards. `cut`: the connection breaks in the middle of the answer. `short`: a document ends
 * too early, without a length that would tell. `busy`: 503 SlowDown, `aborted`: 409 OperationAborted. `late`: the connection
 * breaks, but the server carries the request out later, when others have been answered in between.
 */
export const FAULTS = ['unsent', 'reset', 'unanswered', 'cut', 'busy', 'short', 'aborted', 'late'] as const
export type Fault = (typeof FAULTS)[number]
/** `count` requests from `at` on fail; `Infinity` is a server that does not come back. */
export interface Plan { at: number; count: number; fault: Fault }
/** Requests that are answered before a late one is carried out. */
const DELAY = 5

interface Stored { data: Buffer; headers: Record<string, string>; modified: number }
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const etag = (d: Buffer) => `"${createHash('md5').update(d).digest('hex')}"`

/** An object store that speaks the protocol of S3 over streams in memory, so that thousands of runs need no TCP port. */
export class S3Store {
  /** By bucket and key, `/bucket/key`. */
  objects = new Map<string, Stored>()
  readonly buckets = new Set<string>()
  /** Requests since the last call of `arm`. */
  requests = 0
  log: string[] = []
  #plan: Plan | undefined
  #late: { after: number; run(): void }[] = []
  readonly #server = http.createServer((req, res) => { void this.#answer(req, res) })

  /** Starts to count, after everything that was late has been carried out. */
  arm(plan?: Plan): void { this.#catchUp(Infinity); this.requests = 0; this.log = []; this.#plan = plan }
  #catchUp(now: number): void { const due = this.#late.filter(l => l.after <= now); this.#late = this.#late.filter(l => l.after > now); for (const l of due) l.run() }
  snapshot(): Map<string, Stored> { return new Map(this.objects) }

  /** Every request uses a connection of its own, therefore connections can be counted and refused instead of requests. */
  readonly connector: Connector = {
    connect: async () => {
      const fault = this.#next()
      if (fault === 'unsent') throw Object.assign(new Error('connect EADDRINUSE 127.0.0.1'), { code: 'EADDRINUSE' })
      const [client, server] = duplexPair() as unknown as [Duplex & { setTimeout?: unknown }, Duplex & { fault?: Fault | undefined; peer?: Duplex }]
      for (const side of [client, server]) Object.assign(side, { setTimeout() { return this }, setNoDelay() { return this }, setKeepAlive() { return this }, ref() { return this }, unref() { return this } })
      // The end of a pair does not reach the other side when it is destroyed.
      client.once('close', () => server.destroy())
      server.fault = fault
      server.peer = client
      server.on('error', () => undefined)
      this.#server.emit('connection', server)
      return client as never
    },
    upgrade: async socket => socket as never,
  }
  #next(): Fault | undefined {
    const at = this.requests++, plan = this.#plan
    this.#catchUp(at)
    return plan && at >= plan.at && at < plan.at + plan.count ? plan.fault : undefined
  }

  async #answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const socket = req.socket as unknown as Duplex & { fault?: Fault; peer: Duplex }
    const { fault } = socket
    const reset = () => { socket.peer.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })); socket.destroy() }
    const parts: Buffer[] = []
    try { for await (const c of req) parts.push(c as Buffer) } catch { return }
    this.log.push(`${req.method} ${decodeURIComponent(req.url!)}${req.headers['x-amz-copy-source'] ? ' from ' + decodeURIComponent(String(req.headers['x-amz-copy-source'])) : ''}${fault ? ' <- ' + fault : ''}`)
    if (fault === 'reset') return reset()
    if (fault === 'late') { this.#late.push({ after: this.requests + DELAY, run: () => { this.#handle(req, Buffer.concat(parts)) } }); return reset() }
    const { status, headers = {}, body = '' } = fault === 'busy' ? { status: 503, body: '<Error><Code>SlowDown</Code></Error>' } : fault === 'aborted' ? { status: 409, body: '<Error><Code>OperationAborted</Code></Error>' } : this.#handle(req, Buffer.concat(parts))
    if (fault === 'unanswered') return reset()
    const data = Buffer.from(body as string)
    if (fault === 'short' && headers['content-type'] === 'application/xml' && data.length) {
      res.writeHead(status, { ...headers, connection: 'close' }).end(data.subarray(0, data.length >> 1))
      return
    }
    const all = { 'content-length': String(data.length), 'x-amz-request-id': '1', connection: 'close', ...headers }
    res.writeHead(status, all)
    if ((fault === 'cut' || fault === 'short') && data.length && req.method !== 'HEAD') { res.write(data.subarray(0, data.length >> 1)); setImmediate(() => setImmediate(reset)); return }
    if (fault === 'cut' || fault === 'short') return reset()
    res.end(req.method === 'HEAD' ? undefined : data)
  }

  #handle(req: http.IncomingMessage, body: Buffer): { status: number; headers?: Record<string, string>; body?: string | Buffer } {
    const url = new URL(req.url!, 'http://store'), path = decodeURIComponent(url.pathname), q = url.searchParams
    const xml = (text: string, headers = {}) => ({ status: 200, headers: { 'content-type': 'application/xml', ...headers }, body: `<?xml version="1.0" encoding="UTF-8"?>${text}` })
    const error = (status: number, code: string) => ({ status, headers: { 'content-type': 'application/xml' }, body: `<Error><Code>${code}</Code><Message>${code}</Message></Error>` })
    const [, bucket = '', ...rest] = path.split('/'), key = rest.join('/'), id = `/${bucket}/${key}`
    if (!bucket) return xml(`<ListAllMyBucketsResult><Buckets>${[...this.buckets].map(b => `<Bucket><Name>${b}</Name></Bucket>`).join('')}</Buckets></ListAllMyBucketsResult>`)
    if (!this.buckets.has(bucket)) return error(404, 'NoSuchBucket')
    if (!key) {
      if (req.method === 'HEAD') return { status: 200, headers: { 'x-amz-bucket-region': 'us-east-1' } }
      if (req.method === 'POST' && q.has('delete')) {
        const keys = [...body.toString().matchAll(/<Key>([^<]*)<\/Key>/g)].map(m => m[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#x?[0-9a-f]+;/gi, '').replace(/&amp;/g, '&'))
        for (const k of keys) this.objects.delete(`/${bucket}/${k}`)
        return xml(`<DeleteResult>${keys.map(k => `<Deleted><Key>${escape(k)}</Key></Deleted>`).join('')}</DeleteResult>`)
      }
      if (req.method !== 'GET' || [...q.keys()].some(k => ['location', 'versioning', 'versions', 'uploads', 'acl', 'policy'].includes(k))) return q.has('location') ? xml('<LocationConstraint/>') : error(501, 'NotImplemented')
      return xml(this.#list(bucket, q))
    }
    const now = this.objects.get(id)
    if (req.method === 'PUT') {
      const from = req.headers['x-amz-copy-source']
      if (from !== undefined) {
        const source = this.objects.get(decodeURIComponent(String(from).split('?')[0]!).replace(/^\/?/, '/'))
        if (!source) return error(404, 'NoSuchKey')
        this.objects.set(id, { ...source, modified: Date.now() })
        return xml(`<CopyObjectResult><ETag>${etag(source.data)}</ETag></CopyObjectResult>`)
      }
      if (q.size && ![...q.keys()].every(k => k === 'x-id')) return error(501, 'NotImplemented')
      const data = String(req.headers['content-encoding'] ?? '').includes('aws-chunked') || String(req.headers['x-amz-content-sha256']).startsWith('STREAMING') ? dechunk(body) : body
      this.objects.set(id, { data, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k === 'content-type' || k.startsWith('x-amz-meta-')).map(([k, v]) => [k, String(v)])), modified: Date.now() })
      return { status: 200, headers: { etag: etag(data) } }
    }
    if (req.method === 'DELETE') { this.objects.delete(id); return { status: 204 } }
    if (!now) return error(404, 'NoSuchKey')
    if (req.method !== 'GET' && req.method !== 'HEAD') return error(501, 'NotImplemented')
    const headers: Record<string, string> = { ...now.headers, etag: etag(now.data), 'last-modified': new Date(now.modified).toUTCString() }
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''))
    if (req.method === 'HEAD') return { status: 200, headers: { ...headers, 'content-length': String(now.data.length) } }
    if (!range) return { status: 200, headers, body: now.data }
    const first = Number(range[1]), last = Math.min(range[2] ? Number(range[2]) : Infinity, now.data.length - 1)
    if (first >= now.data.length) return error(416, 'InvalidRange')
    return { status: 206, headers: { ...headers, 'content-range': `bytes ${first}-${last}/${now.data.length}` }, body: now.data.subarray(first, last + 1) }
  }

  #list(bucket: string, q: URLSearchParams): string {
    const prefix = q.get('prefix') ?? '', delimiter = q.get('delimiter'), max = Number(q.get('max-keys') ?? 1000), after = q.get('continuation-token') ?? '', start = `/${bucket}/`
    const keys = [...this.objects.keys()].filter(k => k.startsWith(start)).map(k => k.slice(start.length)).filter(k => k.startsWith(prefix)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    const out: string[] = [], groups = new Set<string>()
    let count = 0, last = '', truncated = false
    for (const k of keys) {
      const cut = delimiter ? k.indexOf(delimiter, prefix.length) : -1, group = cut < 0 ? undefined : k.slice(0, cut + 1)
      if ((group ?? k) <= after || (group !== undefined && groups.has(group))) continue
      if (count === max) { truncated = true; break }
      count++
      last = group ?? k
      if (group !== undefined) { groups.add(group); out.push(`<CommonPrefixes><Prefix>${encodeURIComponent(group)}</Prefix></CommonPrefixes>`); continue }
      const o = this.objects.get(start + k)!
      out.push(`<Contents><Key>${encodeURIComponent(k)}</Key><LastModified>${new Date(o.modified).toISOString()}</LastModified><ETag>${escape(etag(o.data))}</ETag><Size>${o.data.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`)
    }
    return `<ListBucketResult><Name>${bucket}</Name><EncodingType>url</EncodingType><KeyCount>${count}</KeyCount><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${escape(last)}</NextContinuationToken>` : ''}${out.join('')}</ListBucketResult>`
  }
}

/** Body of a signed upload in chunks: `<hex size>;chunk-signature=...\r\n<data>\r\n`, trailers at the end. */
function dechunk(body: Buffer): Buffer {
  const parts: Buffer[] = []
  for (let at = 0; at < body.length;) {
    const end = body.indexOf('\r\n', at), size = Number.parseInt(body.toString('latin1', at, end), 16)
    if (!size) break
    parts.push(body.subarray(end + 2, end + 2 + size))
    at = end + 2 + size + 2
  }
  return Buffer.concat(parts)
}
