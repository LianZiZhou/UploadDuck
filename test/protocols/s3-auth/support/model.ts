import { globSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'

/** Mock AWS services that accept only what the service models published with botocore describe. */
interface Shape { type: string; members?: Record<string, { shape: string; location?: string; locationName?: string }>; required?: string[]; member?: { shape: string }; enum?: string[] }
interface Model { operations: Record<string, { http: { method: string; requestUri: string }; input?: { shape: string }; output?: { shape: string } }>; shapes: Record<string, Shape> }

export function loadModel(service: string, version: string): Model {
  const [file] = globSync(`.venv-test/{Lib,lib/python*}/site-packages/botocore/data/${service}/${version}/service-2.json.gz`)
  return JSON.parse(gunzipSync(readFileSync(file!)).toString('utf8')) as Model
}

/** Deviations of `value` from a shape, e.g. `CreateTokenRequest.foo: unknown member`. */
export function check(model: Model, name: string, value: unknown, path = name): string[] {
  const shape = model.shapes[name]!
  const wrong = (what: string) => [`${path}: ${what}`]
  switch (shape.type) {
    case 'structure': {
      if (typeof value !== 'object' || value === null) return wrong('structure expected')
      const v = value as Record<string, unknown>
      const known = Object.entries(shape.members ?? {}).map(([k, m]) => [m.locationName ?? k, k, m.shape] as const)
      return [
        ...Object.keys(v).filter(k => !known.some(([wire]) => wire === k)).map(k => `${path}.${k}: unknown member`),
        ...known.flatMap(([wire, k, s]) => v[wire] === undefined ? (shape.required?.includes(k) ? [`${path}.${wire}: missing`] : []) : check(model, s, v[wire], `${path}.${wire}`)),
      ]
    }
    case 'list': return Array.isArray(value) ? value.flatMap((v, i) => check(model, shape.member!.shape, v, `${path}[${i}]`)) : wrong('list expected')
    case 'string': return typeof value !== 'string' || value === '' ? wrong('string expected') : shape.enum && !shape.enum.includes(value) ? wrong('not in enum') : []
    case 'integer': case 'long': return Number.isInteger(value) ? [] : wrong('integer expected')
    case 'boolean': return typeof value === 'boolean' ? [] : wrong('boolean expected')
    default: return []
  }
}

export interface Call { operation: string; input: Record<string, any>; headers: IncomingMessage['headers']; url: string }
export interface Reply { status?: number; body?: unknown; headers?: Record<string, string> }
export interface MockService { url: string; calls: Call[]; problems: string[]; count(operation: string): number; stop(): Promise<void> }

/** Serves STS. Parameters are checked against the model; the handler returns the content of the result element or an error. */
export async function serveQuery(model: Model, handle: (call: Call) => { result: string } | { status: number; code: string; message: string }): Promise<MockService> {
  const calls: Call[] = []
  const problems: string[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const { Action: operation = '', Version, ...input } = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))
    const op = model.operations[operation]
    if (!op || req.method !== 'POST' || Version !== '2011-06-15') problems.push(`unexpected request ${req.method} ${operation} ${Version}`)
    const members = op?.input ? model.shapes[op.input.shape]! : undefined
    const typed = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, model.shapes[members?.members?.[k]?.shape ?? '']?.type === 'integer' ? Number(v) : v]))
    if (op?.input) problems.push(...check(model, op.input.shape, typed))
    const call = { operation, input, headers: req.headers, url: req.url! }
    calls.push(call)
    const r = handle(call)
    const ns = 'https://sts.amazonaws.com/doc/2011-06-15/'
    if ('result' in r) res.writeHead(200, { 'content-type': 'text/xml' }).end(`<${operation}Response xmlns="${ns}"><${operation}Result>${r.result}</${operation}Result><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></${operation}Response>`)
    else res.writeHead(r.status, { 'content-type': 'text/xml' }).end(`<ErrorResponse xmlns="${ns}"><Error><Type>Sender</Type><Code>${r.code}</Code><Message>${r.message}</Message></Error><RequestId>1</RequestId></ErrorResponse>`)
  })
  return listen(server, calls, problems)
}

function listen(server: Server, calls: Call[], problems: string[]): Promise<MockService> {
  return new Promise(done => server.listen(0, '127.0.0.1', () => done({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, problems,
    count: operation => calls.filter(c => c.operation === operation).length,
    stop: () => new Promise(stopped => { server.close(() => stopped()); server.closeAllConnections() }),
  })))
}

/** Serves a REST JSON service. Inputs come from query, headers and body as the model says; outputs are checked too. */
export async function serveJson(models: Model[], handle: (call: Call) => Reply | Promise<Reply>): Promise<MockService> {
  const calls: Call[] = []
  const problems: string[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const url = new URL(req.url!, 'http://localhost')
    let found: { model: Model; name: string; input: Record<string, any>; output?: string } | undefined
    for (const model of models) for (const [name, op] of Object.entries(model.operations)) {
      if (op.http.method !== req.method || op.http.requestUri !== url.pathname) continue
      const members = Object.entries(model.shapes[op.input!.shape]!.members ?? {})
      const text = Buffer.concat(chunks).toString('utf8')
      const input: Record<string, any> = {}
      const allowed = new Set<string>()
      const payload = members.filter(([, m]) => !m.location)
      const body = text ? JSON.parse(text) as Record<string, unknown> : {}
      // A structure marked as payload is the body itself.
      const wrapped = name === 'CreateOAuth2Token'
      if (wrapped) input.tokenInput = body; else Object.assign(input, body)
      if (payload.length && !String(req.headers['content-type']).startsWith('application/json')) problems.push(`${name}: content type ${req.headers['content-type']}`)
      for (const [k, m] of members) {
        if (m.location === 'querystring') { allowed.add(m.locationName!); const v = url.searchParams.get(m.locationName!); if (v !== null) input[m.locationName!] = model.shapes[m.shape]!.type === 'integer' ? Number(v) : v }
        if (m.location === 'header') { const v = req.headers[m.locationName!]; if (v !== undefined) input[m.locationName!] = v }
      }
      problems.push(...[...url.searchParams.keys()].filter(k => !allowed.has(k)).map(k => `${name}: unknown query parameter ${k}`), ...check(model, op.input!.shape, input))
      found = { model, name, input: wrapped ? body : input, ...(op.output && { output: op.output.shape }) }
    }
    if (!found) { problems.push(`no operation for ${req.method} ${url.pathname}`); res.writeHead(404).end(); return }
    const call = { operation: found.name, input: found.input, headers: req.headers, url: req.url! }
    calls.push(call)
    const { status = 200, body = {}, headers = {} } = await handle(call)
    if (status === 200 && found.output) problems.push(...check(found.model, found.output, found.name === 'CreateOAuth2Token' ? { tokenOutput: body } : body))
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
  })
  return listen(server, calls, problems)
}
