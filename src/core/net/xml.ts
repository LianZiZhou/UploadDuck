import { XMLBuilder, XMLParser } from 'fast-xml-parser'
import { BackendError } from '../errors.ts'

/** Namespace-agnostic element tree. `name` is the local name, `ns` the resolved namespace URI. */
export interface XmlNode {
  name: string
  ns: string
  attrs: Record<string, string>
  children: XmlNode[]
  /** Concatenated direct text content, entities decoded. */
  text: string
}

const parser = new XMLParser({
  preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', parseTagValue: false, parseAttributeValue: false,
  trimValues: false, ignoreDeclaration: true, ignorePiTags: true, cdataPropName: '#cdata',
  // Decoded below: the parser caps the number of entities per document, which breaks large listings.
  processEntities: false,
})

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
function decode(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex: string, dec: string, name: string) => {
    if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : all
    const code = hex ? parseInt(hex, 16) : Number(dec)
    return code <= 0x10ffff ? String.fromCodePoint(code) : all
  })
}

type Raw = Record<string, unknown>

function convert(raw: Raw, scope: Record<string, string>): XmlNode | undefined {
  const tag = Object.keys(raw).find(k => k !== ':@')
  if (!tag || tag.startsWith('#')) return undefined
  const attrs: Record<string, string> = {}
  const ns = { ...scope }
  for (const [k, v] of Object.entries((raw[':@'] ?? {}) as Record<string, unknown>)) {
    if (k === 'xmlns') ns[''] = String(v)
    else if (k.startsWith('xmlns:')) ns[k.slice(6)] = String(v)
    else attrs[k] = decode(String(v))
  }
  const i = tag.indexOf(':')
  const prefix = i < 0 ? '' : tag.slice(0, i)
  const node: XmlNode = { name: tag.slice(i + 1), ns: Object.hasOwn(ns, prefix) ? ns[prefix]! : '', attrs, children: [], text: '' }
  for (const child of (raw[tag] ?? []) as Raw[]) {
    if ('#text' in child) node.text += decode(String(child['#text']))
    else if ('#cdata' in child) node.text += (child['#cdata'] as Raw[]).map(c => String(c['#text'] ?? '')).join('')
    else { const c = convert(child, ns); if (c) node.children.push(c) }
  }
  return node
}

/** The parser accepts missing end tags, but half a listing must not pass for a complete one. */
function isClosed(root: XmlNode, text: string): boolean {
  let end = text.trimEnd()
  while (end.endsWith('-->')) end = end.slice(0, end.lastIndexOf('<!--')).trimEnd()
  const tag = end.slice(end.lastIndexOf('<'))
  if (tag.endsWith('/>')) return !root.children.length && !root.text
  return tag.startsWith('</') && tag.slice(2, -1).trimEnd().replace(/^.*:/, '') === root.name
}

/** Parses a document and returns its root element. Rejects malformed input with `interoperability`. */
export function parseXml(xml: string | Uint8Array): XmlNode {
  try {
    const text = typeof xml === 'string' ? xml : Buffer.from(xml).toString('utf8')
    for (const r of parser.parse(text) as Raw[]) {
      const node = convert(r, { xml: 'http://www.w3.org/XML/1998/namespace' })
      if (node && !isClosed(node, text)) throw new Error('Unexpected end of the document')
      if (node) return node
    }
  } catch (e) { throw new BackendError('interoperability', 'Invalid XML in server response', { cause: e }) }
  throw new BackendError('interoperability', 'Empty XML document in server response')
}

export function child(node: XmlNode | undefined, name: string): XmlNode | undefined { return node?.children.find(c => c.name === name) }
export function childrenOf(node: XmlNode | undefined, name: string): XmlNode[] { return node?.children.filter(c => c.name === name) ?? [] }
/** Text of a nested element, e.g. `textOf(root, 'Owner', 'ID')`. */
export function textOf(node: XmlNode | undefined, ...names: string[]): string | undefined {
  let n = node
  for (const name of names) n = child(n, name)
  return n?.text
}

const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: '@', suppressEmptyNode: true, format: false })
/** Builds a document from an object; attributes use an `@` prefix, text `#text`. */
export function buildXml(root: Record<string, unknown>): string {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' + builder.build(root)
}

export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!)
}
