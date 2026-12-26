import { readFileSync } from 'node:fs'

interface Schema { $ref?: string; type?: string; format?: string; enum?: unknown[]; required?: string[]; properties?: Record<string, Schema>; items?: Schema; minimum?: number; maximum?: number; maxLength?: number; additionalProperties?: unknown }
export interface Operation { parameters: { in: string; name: string; required?: boolean; schema: Schema }[]; body?: Record<string, Schema>; responses: Record<string, Schema | null> }
const document = JSON.parse(readFileSync(new URL('./openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, Operation>>; schemas: Record<string, Schema> }

const routes = Object.entries(document.paths).map(([path, operations]) => ({
  path, operations, literals: path.split('/').filter(s => !s.startsWith('{')).length,
  pattern: new RegExp('^' + path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)') + '$'),
})).sort((a, b) => b.literals - a.literals)

/** Finds the operation of the vendor's API description for a request below `/api`. */
export function findOperation(method: string, path: string): { route: string; operation: Operation; parameters: Record<string, string> } | undefined {
  for (const { pattern, operations, path: route } of routes) {
    const match = pattern.exec(path)
    const operation = operations[method.toLowerCase()]
    if (match && operation) return { route, operation, parameters: Object.fromEntries(Object.entries(match.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)])) }
  }
  return undefined
}

/** Differences between a value and its schema. Unknown members are errors. */
export function validate(value: unknown, schema: Schema, at = '$'): string[] {
  if (schema.$ref) return validate(value, document.schemas[schema.$ref]!, at)
  // The generator of the document writes the choices for the items of an array to the array.
  if (schema.enum && schema.type === 'array') return validate(value, { type: 'array', items: { ...schema.items, enum: schema.enum } }, at)
  if (schema.enum && !schema.enum.includes(value)) return [`${at}: ${JSON.stringify(value)} is not one of ${schema.enum}`]
  switch (schema.type) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${at}: not an object`]
      const errors = (schema.required ?? []).filter(k => (value as Record<string, unknown>)[k] === undefined).map(k => `${at}.${k}: missing`)
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue
        const member = schema.properties?.[k]
        errors.push(...(member ? validate(v, member, `${at}.${k}`) : [`${at}.${k}: unknown`]))
      }
      return errors
    }
    case 'array': return Array.isArray(value) ? value.flatMap((v, i) => validate(v, schema.items!, `${at}[${i}]`)) : [`${at}: not an array`]
    case 'integer':
      if (!Number.isSafeInteger(value)) return [`${at}: ${JSON.stringify(value)} is not an integer`]
      return (value as number) < (schema.minimum ?? -Infinity) || (value as number) > (schema.maximum ?? Infinity) ? [`${at}: ${value} is out of range`] : []
    case 'boolean': return typeof value === 'boolean' ? [] : [`${at}: not a boolean`]
    case 'string':
      if (typeof value !== 'string') return [`${at}: not a string`]
      if (schema.format === 'date-time' && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/.test(value)) return [`${at}: ${value} is not a date`]
      return value.length > (schema.maxLength ?? Infinity) ? [`${at}: too long`] : []
    default: return []
  }
}
