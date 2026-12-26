import { BackendError } from '../../core/errors.ts'
import { child, childrenOf, escapeXml, parseXml } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'

/** Value of the CTERA Portal API. `$class` names the schema class of an object, as in the portal's JSON notation. */
export type PortalValue = string | number | boolean | undefined | PortalValue[] | { [attribute: string]: PortalValue }

/** Writes the `obj`/`att`/`list`/`val` notation of request bodies. */
export function encodeValue(value: PortalValue): string {
  if (value === undefined) return ''
  if (Array.isArray(value)) return `<list>${value.map(encodeValue).join('')}</list>`
  if (typeof value !== 'object') return `<val>${escapeXml(String(value))}</val>`
  const { $class: name, ...attributes } = value
  const members = Object.entries(attributes).map(([id, v]) => `<att id="${escapeXml(id)}">${encodeValue(v)}</att>`)
  return `<obj${name === undefined ? '' : ` class="${escapeXml(String(name))}"`}>${members.join('')}</obj>`
}

function fromNode(node: XmlNode | undefined): PortalValue {
  if (!node) return undefined
  if (node.name === 'val') return node.text
  if (node.name === 'list') return node.children.map(fromNode)
  if (node.name !== 'obj') throw new BackendError('interoperability', `Unexpected element ${node.name} in the answer of the portal`)
  const object: { [attribute: string]: PortalValue } = { ...(node.attrs.class !== undefined && { $class: node.attrs.class }) }
  for (const att of childrenOf(node, 'att')) object[att.attrs.id ?? ''] = fromNode(child(att, 'val') ?? child(att, 'obj') ?? child(att, 'list'))
  return object
}

/** Reads an answer. Depending on version and method the portal sends XML or JSON; XML values arrive as text. */
export function decodeValue(text: string): PortalValue {
  const start = text.trimStart()
  if (start === '') return undefined
  if (start.startsWith('<')) return fromNode(parseXml(start))
  try {
    return JSON.parse(start, (_key, v: unknown) => v === null ? undefined : v) as PortalValue
  } catch (e) {
    throw new BackendError('interoperability', 'The portal sent an answer that cannot be read', { cause: e })
  }
}

/** Text of an attribute; undefined when it is missing or empty. */
export function textAt(value: PortalValue, attribute: string): string | undefined {
  if (value === undefined || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value[attribute]
  return v === undefined || typeof v === 'object' ? undefined : String(v) || undefined
}
