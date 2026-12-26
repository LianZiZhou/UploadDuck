import { readFileSync } from 'node:fs'

/**
 * Validates requests against Google's own description of the JSON API (`fixtures/discovery.json`, reduced to the resources
 * used here): path, method, query parameters, body properties and `fields` selectors.
 */
interface Schema { type?: string; format?: string; $ref?: string; enum?: string[]; items?: Schema; properties?: Record<string, Schema>; additionalProperties?: Schema }
interface Parameter { location: string; type: string; format?: string; required?: boolean; enum?: string[]; repeated?: boolean }
interface Method { httpMethod: string; path: string; request?: string; response?: string; parameters: Record<string, Parameter> }
interface Description { parameters: string[]; methods: Record<string, Method>; schemas: Record<string, Schema> }

const api = JSON.parse(readFileSync(new URL('./fixtures/discovery.json', import.meta.url), 'utf8')) as Description

/** The request is not possible according to the reference. */
export class Violation extends Error {}

export interface Call { id: string; params: Record<string, string>; query: Record<string, string>; body: any; fields: Selector | undefined }
export type Selector = Map<string, Selector | undefined>

function matchPath(template: string, path: string): Record<string, string> | undefined {
  const expected = template.split('/'), actual = path.split('/')
  if (expected.length !== actual.length) return undefined
  const params: Record<string, string> = {}
  for (const [i, e] of expected.entries()) {
    const name = /^\{(\w+)\}$/.exec(e)?.[1]
    if (name) { if (!actual[i]) return undefined; params[name] = decodeURIComponent(actual[i]!) } else if (e !== actual[i]) return undefined
  }
  return params
}

function checkValue(value: unknown, schema: Schema, where: string): void {
  if (value === null) return
  if (schema.$ref) return checkValue(value, api.schemas[schema.$ref]!, where)
  const wrong = (): never => { throw new Violation(`${where} is no ${schema.format ?? schema.type}: ${JSON.stringify(value)}`) }
  switch (schema.type) {
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) return wrong()
      for (const [k, v] of Object.entries(value as object)) {
        const property = schema.properties?.[k] ?? schema.additionalProperties
        if (!property) throw new Violation(`${where} has no property ${k}`)
        checkValue(v, property, `${where}.${k}`)
      }
      return
    }
    case 'array':
      if (!Array.isArray(value)) return wrong()
      return value.forEach((v, i) => checkValue(v, schema.items!, `${where}[${i}]`))
    case 'boolean': return typeof value === 'boolean' ? undefined : wrong()
    case 'integer': case 'number': return typeof value === 'number' ? undefined : wrong()
    case 'string':
      if (typeof value !== 'string') return wrong()
      if (schema.format === 'date-time' && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(value)) return wrong()
      if (/^u?int64$/.test(schema.format ?? '') && !/^-?\d+$/.test(value)) return wrong()
      return
  }
}

export function checkBody(name: string, value: unknown): void { checkValue(value, api.schemas[name]!, name) }

function checkParameter(name: string, value: string, p: Parameter): void {
  const valid = p.enum ? p.enum.includes(value) : p.type === 'boolean' ? /^(true|false)$/.test(value) : p.type === 'integer' || /int/.test(p.format ?? '') ? /^\d+$/.test(value) : value !== ''
  if (!valid) throw new Violation(`Invalid value for ${name}: ${value}`)
}

/** Partial response syntax: `a,b/c,d(e,f)`. */
function parseSelector(text: string, schema: Schema): Selector {
  let at = 0
  const list = (s: Schema): Selector => {
    const out: Selector = new Map()
    do {
      const name = /^[A-Za-z0-9_]+/.exec(text.slice(at))?.[0]
      if (!name) throw new Violation(`Invalid fields selector ${text}`)
      at += name.length
      let inner = s.$ref ? api.schemas[s.$ref]! : s
      if (inner.type === 'array') { inner = inner.items!; if (inner.$ref) inner = api.schemas[inner.$ref]! }
      const property = inner.properties?.[name]
      if (!property) throw new Violation(`Invalid field selection ${name}`)
      if (text[at] === '/') {
        at++
        const end = /^[A-Za-z0-9_/]+/.exec(text.slice(at))![0]
        out.set(name, parseSelector(end, property))
        at += end.length
      } else if (text[at] === '(') { at++; out.set(name, list(property)); if (text[at++] !== ')') throw new Violation(`Invalid fields selector ${text}`) } else out.set(name, undefined)
    } while (text[at] === ',' && at++ >= 0)
    return out
  }
  const result = list(schema)
  if (at !== text.length) throw new Violation(`Invalid fields selector ${text}`)
  return result
}

/** Drops everything that was not selected. */
export function select(value: any, selector: Selector | undefined): any {
  if (!selector || value === undefined || value === null) return value
  if (Array.isArray(value)) return value.map(v => select(v, selector))
  return Object.fromEntries([...selector].filter(([k]) => value[k] !== undefined).map(([k, s]) => [k, select(value[k], s)]))
}

/** `path` is the part after `/storage/v1/`, still encoded. */
export function parseCall(httpMethod: string, path: string, query: Record<string, string>, body: any): Call {
  for (const [id, m] of Object.entries(api.methods)) {
    if (m.httpMethod !== httpMethod) continue
    const params = matchPath(m.path, path)
    if (!params) continue
    for (const [name, value] of Object.entries(query)) {
      if (api.parameters.includes(name)) continue
      const p = m.parameters[name]
      if (p?.location !== 'query') throw new Violation(`${id} has no parameter ${name}`)
      checkParameter(name, value, p)
    }
    for (const [name, p] of Object.entries(m.parameters)) if (p.required && p.location === 'query' && query[name] === undefined) throw new Violation(`${id} requires the parameter ${name}`)
    if (body !== undefined) {
      if (!m.request) throw new Violation(`${id} takes no body`)
      checkBody(m.request, body)
    }
    return { id, params, query, body, fields: query.fields && query.alt !== 'media' ? parseSelector(query.fields, api.schemas[m.response!]!) : undefined }
  }
  throw new Violation(`No method ${httpMethod} ${path}`)
}
