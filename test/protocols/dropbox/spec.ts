import { readFileSync } from 'node:fs'

interface Definition { extends?: string; fields: Record<string, string>; subtypes?: Record<string, string> }
export interface Route { arg: string; result: string; error: string; host?: 'content'; scope?: string }
interface Spec { routes: Record<string, Route>; aliases: Record<string, string>; structs: Record<string, Definition>; unions: Record<string, Definition> }

/** Reduced copy of the API specification published by Dropbox, see `source` in the file. */
export const spec = JSON.parse(readFileSync(new URL('./spec.json', import.meta.url), 'utf8')) as Spec

function fieldsOf(kind: 'structs' | 'unions', name: string): Record<string, string> {
  const d = spec[kind][name]!
  return { ...(d.extends && fieldsOf(kind, d.extends)), ...d.fields }
}
function subtypesOf(name: string): Record<string, string> | undefined { return spec.structs[name]?.subtypes }

function resolve(type: string): string {
  const alias = spec.aliases[type.replace(/\?$/, '')]
  return alias ? resolve(type.endsWith('?') && !alias.endsWith('?') ? alias + '?' : alias) : type
}

function constraint(type: string, name: string): string | undefined {
  return new RegExp(`${name}=("(?:[^"\\\\]|\\\\.)*"|-?[\\d.]+)`).exec(type)?.[1]
}
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Checks a value against a type of the specification. Returns the first problem. Unknown fields count as problems. */
export function check(declared: string, value: unknown, at = 'value'): string | undefined {
  const type = resolve(declared.replace(/ = .*$/, ''))
  if (type.endsWith('?')) return value === null || value === undefined ? undefined : check(type.slice(0, -1), value, at)
  const base = /^[\w.]+/.exec(type)![0]
  const min = Number(constraint(type, 'min_value') ?? constraint(type, 'min_length') ?? constraint(type, 'min_items') ?? -Infinity)
  const max = Number(constraint(type, 'max_value') ?? constraint(type, 'max_length') ?? constraint(type, 'max_items') ?? Infinity)
  const range = (n: number) => n < min || n > max ? `${at}: ${n} is out of range` : undefined
  switch (base) {
    case 'Void': return value === null || value === undefined ? undefined : `${at}: expected null`
    case 'Boolean': return typeof value === 'boolean' ? undefined : `${at}: expected boolean`
    case 'UInt32': case 'UInt64': case 'Int32': case 'Int64':
      return !Number.isSafeInteger(value) || (base.startsWith('U') && (value as number) < 0) ? `${at}: expected integer` : range(value as number)
    case 'Timestamp':
      return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) && !Number.isNaN(Date.parse(value)) ? undefined : `${at}: '${String(value)}' does not match the format of timestamps`
    case 'String': {
      if (typeof value !== 'string') return `${at}: expected string`
      const pattern = constraint(type, 'pattern')
      if (pattern && !new RegExp(`^(?:${JSON.parse(pattern) as string})$`).test(value)) return `${at}: '${value}' did not match pattern`
      return range([...value].length)
    }
    case 'List': {
      if (!Array.isArray(value)) return `${at}: expected list`
      const item = /^List\(([\w.]+)/.exec(type)![1]!
      return range(value.length) ?? value.map((v, i) => check(item, v, `${at}[${i}]`)).find(p => p !== undefined)
    }
  }
  return spec.unions[base] ? checkUnion(base, value, at) : checkStruct(base, value, at)
}

function checkFields(fields: Record<string, string>, value: Record<string, unknown>, at: string): string | undefined {
  for (const key of Object.keys(value)) if (!Object.hasOwn(fields, key)) return `${at}: unknown field '${key}'`
  for (const [key, type] of Object.entries(fields)) {
    const optional = type.includes(' = ') || resolve(type).endsWith('?')
    if (value[key] === undefined) { if (optional) continue; return `${at}: missing required field '${key}'` }
    const problem = check(type, value[key], `${at}.${key}`)
    if (problem) return problem
  }
  return undefined
}

function checkStruct(name: string, value: unknown, at: string): string | undefined {
  if (!spec.structs[name]) throw new Error(`Type ${name} is not part of the specification`)
  if (!isObject(value)) return `${at}: expected object`
  const subtypes = subtypesOf(name)
  if (!subtypes) return checkFields(fieldsOf('structs', name), value, at)
  const { '.tag': tag, ...rest } = value
  const subtype = typeof tag === 'string' ? subtypes[tag] : undefined
  return subtype ? checkFields(fieldsOf('structs', subtype), rest, at) : `${at}: unknown subtype '${String(tag)}'`
}

function checkUnion(name: string, value: unknown, at: string): string | undefined {
  const fields = fieldsOf('unions', name)
  // Members without a value may be abbreviated to their name.
  const short = typeof value === 'string'
  if (!short && !isObject(value)) return `${at}: expected union`
  const { '.tag': tag, ...rest } = short ? { '.tag': value } : value as Record<string, unknown>
  if (typeof tag !== 'string' || !Object.hasOwn(fields, tag)) return `${at}: unknown tag '${String(tag)}'`
  const type = resolve(fields[tag]!)
  if (type === 'Void') return checkFields({}, rest, at)
  if (short) return `${at}: the tag '${tag}' needs a value`
  // Structures are merged into the object of the tag unless they have subtypes or are optional.
  if (spec.structs[type] && !subtypesOf(type)) return checkFields(fieldsOf('structs', type), rest, at)
  return checkFields({ [tag]: type }, rest, at)
}
