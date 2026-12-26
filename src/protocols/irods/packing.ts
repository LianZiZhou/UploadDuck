import { BackendError } from '../../core/errors.ts'

/**
 * iRODS "XML" is not XML: there are no attributes, declarations or numeric references, control characters appear
 * verbatim and white space in values is significant. A general XML parser would corrupt such file names.
 */
export type Field = readonly [name: string, value: string | number | readonly Field[]]

export interface Element { name: string; text: string; children: Element[] }

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }

/**
 * Apostrophes stay as they are. Servers before 4.2.9 read `&apos;` as a backtick, and all versions accept a bare
 * apostrophe.
 */
function escape(value: string): string {
  // The server would only see what is in front of it, for a path that is another item.
  if (value.includes('\0')) throw new BackendError('invalid-filename', 'Names must not contain the character NUL')
  return value.replace(/[&<>"]/g, c => ESCAPES[c]!)
}

function unescape(value: string, legacyQuotes: boolean): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => {
    switch (name) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      default: return legacyQuotes ? '`' : "'"
    }
  })
}

export function pack(name: string, fields: readonly Field[]): string {
  const body = fields.map(([n, v]) => typeof v === 'object' ? pack(n, v) : `<${n}>${typeof v === 'number' ? v : escape(v)}</${n}>`)
  return `<${name}>${body.join('')}</${name}>`
}

/** `KeyValPair_PI`: all keywords first, then all values. */
export function keyValues(pairs: Record<string, string | undefined>): Field {
  const entries = Object.entries(pairs).filter((e): e is [string, string] => e[1] !== undefined)
  return ['KeyValPair_PI', [
    ['ssLen', entries.length],
    ...entries.map(([k]): Field => ['keyWord', k]),
    ...entries.map(([, v]): Field => ['svalue', v]),
  ]]
}

export function unpack(message: string, legacyQuotes = false): Element {
  const root: Element = { name: '', text: '', children: [] }
  const stack = [root]
  const tag = /<(\/?)([A-Za-z_]\w*)(\/?)>/g
  let from = 0
  for (let m = tag.exec(message); m; m = tag.exec(message)) {
    const top = stack.at(-1)!
    if (m[1]) {
      if (stack.length === 1 || top.name !== m[2]) throw malformed()
      if (!top.children.length) top.text = unescape(message.slice(from, m.index), legacyQuotes)
      stack.pop()
    } else {
      const element: Element = { name: m[2]!, text: '', children: [] }
      top.children.push(element)
      if (!m[3]) stack.push(element)
    }
    from = tag.lastIndex
  }
  const first = root.children[0]
  if (stack.length !== 1 || !first) throw malformed()
  return first
}

function malformed(): BackendError { return new BackendError('interoperability', 'The server sent a malformed message') }

export function childOf(e: Element | undefined, name: string): Element | undefined { return e?.children.find(c => c.name === name) }
export function textOf(e: Element | undefined, name: string): string { return childOf(e, name)?.text ?? '' }
export function numberOf(e: Element | undefined, name: string): number { return Number(textOf(e, name)) || 0 }

/** JSON documents travel base64 encoded in a `BinBytesBuf_PI`. */
export function packJson(value: unknown): string {
  const data = Buffer.from(JSON.stringify(value))
  return pack('BinBytesBuf_PI', [['buflen', data.length], ['buf', data.toString('base64')]])
}

export function unpackJson(e: Element | undefined): Record<string, unknown> {
  const text = e?.name === 'BinBytesBuf_PI' ? Buffer.from(textOf(e, 'buf'), 'base64').toString('utf8')
    : e?.name === 'BytesBuf_PI' ? textOf(e, 'buf') : textOf(e, 'myStr')
  try {
    // Servers count the terminating NUL of the C string.
    const value: unknown = JSON.parse(text.replace(/\0+$/, ''))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* reported below */ }
  throw malformed()
}
