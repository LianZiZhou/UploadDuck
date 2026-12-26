import type { XmlNode } from '../../core/net/xml.ts'
import { child, childrenOf, escapeXml } from '../../core/net/xml.ts'

/**
 * Editing of AWS configuration documents. An update has to send the complete configuration back, so elements this
 * program does not know are kept instead of building the document from a model.
 */
export function element(name: string, ...content: (string | XmlNode)[]): XmlNode {
  return { name, ns: '', attrs: {}, text: content.filter(c => typeof c === 'string').join(''), children: content.filter(c => typeof c !== 'string') }
}

export function setText(parent: XmlNode, name: string, value: string): void {
  const node = child(parent, name)
  if (node) node.text = value
  else parent.children.push(element(name, value))
}

/** AWS lists: `<Quantity>` and, unless empty, `<Items>`. */
export function list(name: string, items: XmlNode[]): XmlNode {
  return element(name, element('Quantity', String(items.length)), ...(items.length ? [element('Items', ...items)] : []))
}
export function items(parent: XmlNode | undefined, name: string, item: string): XmlNode[] { return childrenOf(child(child(parent, name), 'Items'), item) }

export function replace(parent: XmlNode, node: XmlNode): void {
  const i = parent.children.findIndex(c => c.name === node.name)
  if (i < 0) parent.children.push(node)
  else parent.children[i] = node
}
export function remove(parent: XmlNode, name: string): void { parent.children = parent.children.filter(c => c.name !== name) }

export function serialize(root: XmlNode, namespace: string): string {
  const write = (n: XmlNode, attributes = ''): string => {
    const content = n.children.length ? n.children.map(c => write(c)).join('') : escapeXml(n.text)
    return content ? `<${n.name}${attributes}>${content}</${n.name}>` : `<${n.name}${attributes}/>`
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n${write(root, ` xmlns="${namespace}"`)}`
}
