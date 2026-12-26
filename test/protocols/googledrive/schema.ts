import { readFileSync } from 'node:fs'

/** Structure of the Drive API v3 as published by Google in its discovery document. */
interface Property { output?: boolean; ref?: string; properties?: Record<string, Property> }
interface Parameter { type: string; required?: boolean; minimum?: number; maximum?: number }
interface Method { method: string; path: string; request?: string; response?: string; query: Record<string, Parameter> }
export const API = JSON.parse(readFileSync(new URL('./api.json', import.meta.url), 'utf8')) as {
  batchPath: string; uploadPaths: Record<string, string>; methods: Record<string, Method>; schemas: Record<string, Record<string, Property>>
}

export class ApiError extends Error {
  readonly status: number
  readonly reason: string
  readonly headers: Record<string, string>
  constructor(status: number, reason: string, message: string, headers: Record<string, string> = {}) { super(message); this.status = status; this.reason = reason; this.headers = headers }
  get body(): string { return JSON.stringify({ error: { code: this.status, message: this.message, errors: [{ domain: 'global', reason: this.reason, message: this.message }] } }) }
}
/** The client has broken a documented rule. Tests fail on these even when the client copes with the reply. */
export class Violation extends ApiError {}

const templates = Object.entries(API.methods).flatMap(([name, m]) => [
  { name, method: m.method, pattern: pattern(m.path), upload: false },
  ...(API.uploadPaths[name] ? [{ name, method: m.method, pattern: pattern(API.uploadPaths[name]), upload: true }] : []),
])
function pattern(path: string): RegExp { return new RegExp('^' + path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)') + '$') }

export function route(method: string, path: string): { name: string; upload: boolean; args: Record<string, string> } {
  for (const t of templates) {
    const m = t.method === method ? t.pattern.exec(path) : null
    if (m) return { name: t.name, upload: t.upload, args: Object.fromEntries(Object.entries(m.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)])) }
  }
  throw new Violation(404, 'notFound', `No such method: ${method} ${path}`)
}

const SYSTEM: Record<string, Parameter> = { fields: { type: 'string' }, alt: { type: 'string' }, prettyPrint: { type: 'boolean' }, quotaUser: { type: 'string' } }
export function checkQuery(name: string, query: URLSearchParams, upload: boolean): void {
  const known = { ...API.methods[name]!.query, ...SYSTEM, ...(upload && { uploadType: { type: 'string' } }) } as Record<string, Parameter>
  const seen = new Set<string>()
  for (const [key, value] of query) {
    const p = known[key]
    if (!p) throw new Violation(400, 'invalidParameter', `${name} has no parameter ${key}`)
    if (seen.has(key)) throw new Violation(400, 'invalidParameter', `Duplicate parameter ${key}`)
    seen.add(key)
    if (p.type === 'boolean' && !/^(true|false)$/.test(value)) throw new Violation(400, 'invalidParameter', `Invalid boolean ${key}`)
    if (p.type === 'integer' && (!/^\d+$/.test(value) || Number(value) < (p.minimum ?? 0) || Number(value) > (p.maximum ?? Infinity))) throw new Violation(400, 'invalidParameter', `Invalid value for ${key}`)
  }
  for (const [key, p] of Object.entries(known)) if (p.required && !seen.has(key)) throw new Violation(400, 'required', `Required parameter: ${key}`)
}

/** Only writable fields may be sent. */
export function checkBody(schema: string, body: Record<string, unknown>, denied: string[] = []): void {
  for (const key of Object.keys(body)) {
    const p = API.schemas[schema]![key]
    if (!p) throw new Violation(400, 'invalid', `${schema} has no field ${key}`)
    if (p.output || denied.includes(key)) throw new Violation(403, 'fieldNotWritable', `The resource body includes fields which are not directly writable: ${key}`)
  }
}

export interface Mask { [field: string]: Mask | true }
/** Partial response syntax: `a,b(c,d),e/f`. */
export function parseMask(text: string, schema: string): Mask {
  let i = 0
  const fail = () => new Violation(400, 'invalidParameter', `Invalid field selection ${text.slice(i, i + 40)}`)
  const list = (properties: Record<string, Property> | undefined): Mask => {
    const mask: Mask = {}
    for (;;) {
      const name = /^[A-Za-z0-9]+/.exec(text.slice(i))?.[0]
      const p = name === undefined ? undefined : properties?.[name]
      if (!name || !p) throw fail()
      i += name.length
      const inner = p.properties ?? (p.ref ? API.schemas[p.ref] : undefined)
      if (text[i] === '(') { i++; mask[name] = list(inner); if (text[i++] !== ')') throw fail() } else if (text[i] === '/') { i++; mask[name] = list(inner) } else mask[name] = true
      if (text[i] !== ',') return mask
      i++
    }
  }
  const mask = list(API.schemas[schema])
  if (i !== text.length) throw fail()
  return mask
}
export function project(value: unknown, mask: Mask | true): unknown {
  if (mask === true || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(v => project(v, mask))
  return Object.fromEntries(Object.entries(value).filter(([k, v]) => k in mask && v !== undefined).map(([k, v]) => [k, project(v, mask[k]!)]))
}
