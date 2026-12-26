import type { XmlNode } from '../net/xml.ts'
import type { Dictionary } from './tree.ts'

/** Attributes and text elements become fields, other elements nested dictionaries, or lists when they repeat. */
export function xmlTree(node: XmlNode): Dictionary {
  const out: Dictionary = { ...node.attrs }
  for (const child of node.children) {
    const leaf = child.children.length === 0 && Object.keys(child.attrs).length === 0
    const value = leaf ? child.text.trim() : xmlTree(child)
    const previous = out[child.name]
    if (previous === undefined) out[child.name] = value
    else if (Array.isArray(previous)) previous.push(value)
    else out[child.name] = [previous, value]
  }
  return out
}
