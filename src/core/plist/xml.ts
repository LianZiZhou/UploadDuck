import { XMLValidator } from 'fast-xml-parser'
import { BackendError } from '../errors.ts'
import { escapeXml, parseXml } from '../net/xml.ts'
import type { XmlNode } from '../net/xml.ts'
import type { PlistDict, PlistValue } from './index.ts'

/** The detail may quote the file, which can be large and belongs neither into a message nor into the log. */
const invalid = (detail: string) => new BackendError('invalid-argument', `Invalid property list: ${detail.length > 100 ? detail.slice(0, 100) + '…' : detail}`)

export function parseXmlPlist(text: string): PlistValue {
  const source = text.replace(/^\uFEFF/, '')
  // The parser itself accepts truncated documents.
  const valid = XMLValidator.validate(source)
  if (valid !== true) throw invalid(valid.err.msg)
  const root = parseXml(source)
  const top = root.name === 'plist' ? root.children[0] : root
  if (!top) throw invalid('empty document')
  return convert(top)
}

function convert(node: XmlNode): PlistValue {
  switch (node.name) {
    case 'string': return node.text
    case 'true': return true
    case 'false': return false
    case 'integer': return toInteger(node.text.trim())
    case 'real': return toReal(node.text.trim())
    case 'date': {
      const date = new Date(node.text.trim())
      if (Number.isNaN(date.getTime())) throw invalid(`date ${node.text}`)
      return date
    }
    case 'data': return new Uint8Array(Buffer.from(node.text, 'base64'))
    case 'array': return node.children.map(convert)
    case 'dict': {
      const entries: [string, PlistValue][] = []
      for (let i = 0; i < node.children.length; i += 2) {
        const key = node.children[i]!
        const value = node.children[i + 1]
        if (key.name !== 'key' || !value) throw invalid('dictionary without matching keys and values')
        entries.push([key.text, convert(value)])
      }
      return Object.fromEntries(entries)
    }
    default: throw invalid(`unknown element ${node.name}`)
  }
}

function toInteger(text: string): number | bigint {
  const match = /^([+-]?)(\d+|0x[0-9a-f]+)$/i.exec(text)
  if (!match) throw invalid(`integer ${text}`)
  const value = match[1] === '-' ? -BigInt(match[2]!) : BigInt(match[2]!)
  return Number.isSafeInteger(Number(value)) ? Number(value) : value
}

function toReal(text: string): number {
  const special = /^([+-]?)(?:inf|infinity)$/i.exec(text)
  if (special) return special[1] === '-' ? -Infinity : Infinity
  if (/^nan$/i.test(text)) return NaN
  const value = Number(text)
  if (text === '' || Number.isNaN(value)) throw invalid(`real ${text}`)
  return value
}

/** Writes an XML property list. */
export function buildPlist(value: PlistValue): string {
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    + `<plist version="1.0">\n${write(value, '')}</plist>\n`
}

// Characters that XML 1.0 cannot represent are dropped; a carriage return would be normalised to a line feed.
const escape = (text: string) => escapeXml(text.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/\r/g, '&#13;')

function write(value: PlistValue, indent: string): string {
  if (typeof value === 'string') return `${indent}<string>${escape(value)}</string>\n`
  if (typeof value === 'boolean') return `${indent}<${value}/>\n`
  if (typeof value === 'bigint' || Number.isInteger(value)) return `${indent}<integer>${BigInt(value as number)}</integer>\n`
  if (typeof value === 'number') return `${indent}<real>${Number.isNaN(value) ? 'nan' : value === Infinity ? '+infinity' : value === -Infinity ? '-infinity' : value}</real>\n`
  if (value instanceof Date) return `${indent}<date>${value.toISOString().replace(/\.\d+Z$/, 'Z')}</date>\n`
  if (value instanceof Uint8Array) {
    const lines = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64').match(/.{1,68}/g) ?? []
    return `${indent}<data>\n${lines.map(line => `${indent}${line}\n`).join('')}${indent}</data>\n`
  }
  const inner = indent + '\t'
  if (Array.isArray(value)) return value.length ? `${indent}<array>\n${value.map(v => write(v, inner)).join('')}${indent}</array>\n` : `${indent}<array/>\n`
  const entries = Object.entries(value as PlistDict)
  if (!entries.length) return `${indent}<dict/>\n`
  return `${indent}<dict>\n${entries.map(([k, v]) => `${inner}<key>${escape(k)}</key>\n${write(v, inner)}`).join('')}${indent}</dict>\n`
}
