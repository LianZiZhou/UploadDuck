import iconv from 'iconv-lite'
import { BackendError } from '../../core/errors.ts'
import { basename, dirname, encodePath } from '../../core/util/paths.ts'

/** Percent-encodes a decoded absolute path. Collections get a trailing slash, which nginx insists on. */
export function encodeHref(path: string, collection: boolean): string {
  // Everything that handles URLs resolves these segments, encoded or not, so the request would reach another folder.
  if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) throw new BackendError('invalid-filename', 'The names "." and ".." cannot be used', { path })
  try {
    const encoded = encodePath(path)
    return collection && !encoded.endsWith('/') ? encoded + '/' : encoded
  } catch (e) {
    throw new BackendError('invalid-filename', 'The name contains characters that cannot be sent to the server', { path, cause: e })
  }
}

export interface Href {
  /** Decoded, normalised absolute path on the server, without a trailing slash (root is `/`). */
  path: string
  /** Form sent by the server without a trailing slash, fit for a request. */
  raw: string
  /** The reference ended with a slash. */
  slash: boolean
  /** False when encoding `path` does not address the resource, so that `raw` has to be used. */
  exact: boolean
}

/** Reads a DAV `href`: absolute URL, absolute path or relative to `base`; encoded, partly encoded or not at all. */
export function parseHref(href: string, base: URL): Href {
  // Not `new URL()`: servers send unescaped `#`, `?` and `%` in names.
  let text = href.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
  if (!text.startsWith('/')) text = text === '' && href.trim() !== '' ? '/' : base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1) + text
  const raw: string[] = []
  for (const part of text.split('/')) {
    const plain = part.replace(/%2e/gi, '.')
    if (plain === '' || plain === '.') continue
    if (plain === '..') raw.pop()
    else raw.push(part)
  }
  let exact = true
  const names = raw.map(part => {
    const name = decodeSegment(part)
    if (name.exact) return name.text
    exact = false
    return name.text
  })
  // Delimiters that the server forgot to escape would end the path of a request.
  const sendable = raw.map(part => part.replace(/[?#\\]|%(?![0-9a-f]{2})/gi, c => encodeURIComponent(c)))
  return { path: '/' + names.join('/'), raw: '/' + sendable.join('/'), slash: text.endsWith('/'), exact }
}

function decodeSegment(part: string): { text: string; exact: boolean } {
  let text: string
  let exact = true
  try {
    text = decodeURIComponent(part)
  } catch {
    // Stray percent signs, or names in a legacy character set.
    const bytes: number[] = []
    for (const [piece] of part.matchAll(/%[0-9a-f]{2}|[^%]+|%/gi)) {
      if (/^%[0-9a-f]{2}$/i.test(piece)) bytes.push(parseInt(piece.slice(1), 16))
      else bytes.push(...Buffer.from(piece))
    }
    const data = Uint8Array.from(bytes)
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    } catch {
      // Not `TextDecoder`: some Node versions decode 0x80-0x9f wrongly.
      text = iconv.decode(Buffer.from(data), 'win1252')
      exact = false
    }
  }
  // An encoded slash must not change the meaning of the path.
  if (text.includes('/')) return { text: part, exact: false }
  return { text, exact }
}

const fold = (path: string): string => path.normalize('NFC').toLowerCase()

/**
 * Whether some server may take two different paths for the same item: case, Unicode form, and the dots and spaces at the end
 * of a name that Windows drops.
 */
export function alike(a: string, b: string): boolean {
  const plain = (path: string) => fold(path).split('/').map(name => name.replace(/[. ]+$/, '')).join('/')
  return plain(a) === plain(b)
}

/** Member of a listing. `name` is undefined for the listed folder itself. */
export interface Member<T> { entry: T; name?: string }

/**
 * Tells the listed folder from its children in a depth 1 answer. Reverse proxies make servers report another prefix than the
 * requested one, and some servers leave out the folder, so the first unexpected entry is held back until the next one
 * shows what it was.
 */
export class MemberMatcher<T extends { path: string }> {
  readonly #requested: string
  readonly #isFolder: (entry: T) => boolean
  /** Folder that contains the children, as reported by the server. */
  #parent: string | undefined
  #held: T | undefined

  constructor(requested: string, isFolder: (entry: T) => boolean) { this.#requested = fold(requested); this.#isFolder = isFolder }

  push(entry: T): Member<T>[] {
    if (this.#parent !== undefined) return this.#match(entry)
    const path = fold(entry.path), first = this.#held
    if (path === this.#requested) return this.#settle(path, entry)
    if (!first) { this.#held = entry; return [] }
    const held = fold(first.path)
    const candidates = [...(this.#isFolder(first) ? [held] : []), this.#requested, dirname(held)]
    return this.#settle(candidates.find(c => dirname(path) === c) ?? candidates[0]!, entry)
  }

  /** Call after the last entry. */
  end(): Member<T>[] {
    const only = this.#held
    if (!only) return []
    const path = fold(only.path), parent = dirname(path)
    const isListed = parent !== this.#requested && (this.#isFolder(only) || basename(path) === basename(this.#requested))
    return this.#settle(isListed ? path : parent)
  }

  #settle(parent: string, entry?: T): Member<T>[] {
    const held = this.#held
    this.#held = undefined
    this.#parent = parent
    return [held, entry].flatMap(e => e ? this.#match(e) : [])
  }
  #match(entry: T): Member<T>[] {
    const path = fold(entry.path)
    if (path === this.#parent) return [{ entry }]
    return dirname(path) === this.#parent ? [{ entry, name: basename(entry.path) }] : []
  }
}
