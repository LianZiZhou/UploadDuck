import iconv from 'iconv-lite'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { child, childrenOf, escapeXml, parseXml, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { parseHref } from './href.ts'
import type { Href } from './href.ts'

/** Property name: namespace URI and local name. */
export interface PropertyName { ns: string; name: string }
export interface PropertyValue extends PropertyName { value: string }

export const DAV_NS = 'DAV:'
export const dav = (name: string): PropertyName => ({ ns: DAV_NS, name })

/** One `response` element of a multistatus document. */
export interface DavResource extends Href {
  /** The reference exactly as sent. */
  href: string
  /** Status of the whole resource, reported for failed members of MOVE, COPY and DELETE. */
  status?: number
  /** Properties reported with a successful status. */
  properties: XmlNode[]
  /** Properties reported with an error status, e.g. 404 for unknown ones. */
  failed: (PropertyName & { status: number })[]
  /** `responsedescription` or the DAV error condition, when present. */
  description?: string
}

const matches = (node: XmlNode, p: PropertyName): boolean => node.name === p.name && (node.ns === p.ns || (node.ns === '' && p.ns === DAV_NS))

export function property(resource: DavResource, name: PropertyName): XmlNode | undefined {
  return resource.properties.find(n => matches(n, name))
}
/** Trimmed text of a property; undefined when it is missing or empty. */
export function propertyText(resource: DavResource, name: PropertyName): string | undefined {
  return property(resource, name)?.text.trim() || undefined
}
export function propertyNumber(resource: DavResource, name: PropertyName): number | undefined {
  const n = Number(propertyText(resource, name) ?? NaN)
  return Number.isFinite(n) ? n : undefined
}
/** Reads RFC 1123 and ISO 8601 dates. */
export function propertyDate(resource: DavResource, name: PropertyName): number | undefined {
  const t = Date.parse(propertyText(resource, name) ?? '')
  return Number.isFinite(t) ? t : undefined
}
export function isCollection(resource: DavResource): boolean {
  const type = property(resource, dav('resourcetype'))
  if (type) return child(type, 'collection') !== undefined
  // Old IIS versions report this instead; without any information the trailing slash decides.
  const flag = propertyText(resource, dav('iscollection'))
  return flag === undefined ? resource.slash : flag === '1' || flag.toLowerCase() === 'true'
}

function propertyElements(names: PropertyName[], content: (index: number) => string | undefined): string {
  return names.map(({ ns, name }, i) => {
    const text = content(i)
    const tag = ns === DAV_NS ? `D:${name}` : `x:${name} xmlns:x="${escapeXml(ns)}"`
    return text === undefined ? `<${tag}/>` : `<${tag}>${escapeXml(text)}</${ns === DAV_NS ? 'D' : 'x'}:${name}>`
  }).join('')
}

const HEAD = '<?xml version="1.0" encoding="utf-8"?>\n'
/** Characters of one `response` element; far more than all properties of an item need. */
const MAX_ELEMENT = 8 * 1024 * 1024
/** Items of answers that are not handled as a stream. */
const MAX_COLLECTED = 100_000

/** Body of a PROPFIND; undefined asks for all properties. */
export function propfindBody(names?: PropertyName[]): string {
  return `${HEAD}<D:propfind xmlns:D="DAV:">${names ? `<D:prop>${propertyElements(names, () => undefined)}</D:prop>` : '<D:allprop/>'}</D:propfind>`
}

export function proppatchBody(set: PropertyValue[], remove: PropertyName[]): string {
  const update = (kind: string, names: PropertyName[], content: (i: number) => string | undefined) =>
    names.length ? `<D:${kind}><D:prop>${propertyElements(names, content)}</D:prop></D:${kind}>` : ''
  return `${HEAD}<D:propertyupdate xmlns:D="DAV:">${update('set', set, i => set[i]!.value)}${update('remove', remove, () => undefined)}</D:propertyupdate>`
}

/** `HTTP/1.1 404 Not Found` -> 404. */
function statusCode(line: string | undefined): number | undefined {
  const m = /^\s*(?:HTTP\/[\d.]+\s+)?(\d{3})\b/i.exec(line ?? '')
  return m ? Number(m[1]) : undefined
}

export function toResource(response: XmlNode, base: URL): DavResource {
  const href = textOf(response, 'href') ?? ''
  const resource: DavResource = { ...parseHref(href, base), href, properties: [], failed: [] }
  for (const propstat of childrenOf(response, 'propstat')) {
    const status = statusCode(textOf(propstat, 'status')) ?? 200
    for (const prop of childrenOf(propstat, 'prop')) {
      // 425 Too Early: oCIS reports files that are still being processed this way.
      if ((status >= 200 && status < 300) || status === 425) resource.properties.push(...prop.children)
      else resource.failed.push(...prop.children.map(({ ns, name }) => ({ ns, name, status })))
    }
  }
  const status = statusCode(textOf(response, 'status'))
  if (status !== undefined) resource.status = status
  const description = textOf(response, 'responsedescription')?.trim() || child(response, 'error')?.children[0]?.name
  if (description) resource.description = description
  return resource
}

/** Cuts a multistatus document into `response` elements while it arrives, so that huge folders show up progressively. */
export class MultistatusReader {
  #buffer = ''
  #position = 0
  #depth = 0
  /** Start of the first child of the root that has not been returned yet. */
  #start = -1
  #open = ''
  #close = ''
  #done = false

  /** Returns the elements completed by `text`. */
  push(text: string): XmlNode[] {
    if (this.#done) return []
    this.#buffer += text
    let end = -1
    for (;;) {
      const at = this.#buffer.indexOf('<', this.#position)
      const next = at < 0 ? -1 : this.#endOfMarkup(at)
      if (next < 0) { this.#position = at < 0 ? this.#buffer.length : at; break }
      this.#position = next
      const tag = this.#buffer.slice(at, next)
      if (tag[1] === '!' || tag[1] === '?') continue
      if (tag[1] === '/') this.#depth--
      else if (this.#depth === 0) {
        const name = /^<([^\s/>]+)/.exec(tag)?.[1] ?? ''
        if (!/^(?:.*:)?multistatus$/i.test(name)) throw notDav()
        this.#close = `</${name}>`
        if (tag.endsWith('/>')) { this.#done = true; return [] }
        this.#open = tag
        this.#depth = 1
        continue
      } else {
        if (this.#depth === 1 && this.#start < 0) this.#start = at
        if (!tag.endsWith('/>')) this.#depth++
      }
      if (this.#depth === 1) end = next
      if (this.#depth === 0) { this.#done = true; break }
    }
    let nodes: XmlNode[] = []
    if (end >= 0 && this.#start >= 0) {
      nodes = parseXml(this.#open + this.#buffer.slice(this.#start, end) + this.#close).children.filter(n => n.name === 'response')
      this.#buffer = this.#buffer.slice(end)
      this.#position -= end
      this.#start = this.#depth > 1 ? this.#buffer.indexOf('<') : -1
    }
    if (this.#buffer.length > MAX_ELEMENT) throw new BackendError('interoperability', 'The server sent an item with too many properties')
    return nodes
  }

  /** Fails when the document stopped half way. */
  end(): void {
    if (this.#done) return
    if (!this.#open) throw notDav()
    throw new BackendError('interoperability', 'The server sent an incomplete folder listing')
  }

  /** Position after the tag, comment, CDATA section or declaration that starts at `at`, or -1 when it is incomplete. */
  #endOfMarkup(at: number): number {
    const text = this.#buffer
    for (const [open, close] of [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']] as const) {
      if (text.startsWith(open, at)) { const i = text.indexOf(close, at + open.length); return i < 0 ? -1 : i + close.length }
      if (text.length - at < open.length && open.startsWith(text.slice(at))) return -1
    }
    let quote = ''
    for (let i = at + 1; i < text.length; i++) {
      const c = text[i]!
      if (quote) { if (c === quote) quote = '' }
      else if (c === '"' || c === "'") quote = c
      else if (c === '>') return i + 1
    }
    return -1
  }
}

const notDav = (): BackendError => new BackendError('interoperability', 'The server did not answer with a WebDAV document. Check the path of the bookmark.')

function charset(response: HttpResponse, first: Uint8Array): string {
  const declared = /charset\s*=\s*"?([\w.:-]+)/i.exec(response.header('content-type') ?? '')?.[1]
  if (declared) return declared
  if (first[0] === 0xff && first[1] === 0xfe) return 'utf-16le'
  if (first[0] === 0xfe && first[1] === 0xff) return 'utf-16be'
  return /^\s*<\?xml[^>]*?encoding\s*=\s*["']([\w.:-]+)/i.exec(Buffer.from(first.subarray(0, 200)).toString('latin1'))?.[1] ?? 'utf-8'
}

/** Streams the resources of a multistatus response. Closes the connection when the consumer stops early. */
export async function* readMultistatus(response: HttpResponse, signal?: AbortSignal): AsyncGenerator<DavResource[]> {
  const reader = new MultistatusReader()
  let decoder: ReturnType<typeof iconv.getDecoder> | undefined
  try {
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      if (!decoder) {
        const name = charset(response, chunk)
        decoder = iconv.getDecoder(iconv.encodingExists(name) ? name : 'utf-8')
      }
      const nodes = reader.push(decoder.write(chunk))
      if (nodes.length) yield nodes.map(n => toResource(n, response.url))
    }
    reader.end()
  } catch (e) {
    throw signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost' })
  } finally {
    if (!response.body.readableEnded) response.body.destroy()
  }
}

/** Collects the items of an answer that is known to be small. */
export async function collect<T>(chunks: AsyncIterable<T[]>): Promise<T[]> {
  const all: T[] = []
  for await (const chunk of chunks) {
    all.push(...chunk)
    if (all.length > MAX_COLLECTED) throw new BackendError('interoperability', 'The server sent more items than expected')
  }
  return all
}
