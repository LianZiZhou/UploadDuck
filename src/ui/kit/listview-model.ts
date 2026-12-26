import { isValidElement } from 'react'
import type { ReactNode } from 'react'

/** Row index by key; the map is built on first use because most renders need no lookup. */
export function createIndex<R>(rows: readonly R[], rowKey: (row: R) => string): (key: string | undefined) => number {
  let map: Map<string, number> | undefined
  return key => {
    if (key === undefined) return -1
    map ??= new Map(rows.map((r, i) => [rowKey(r), i]))
    return map.get(key) ?? -1
  }
}

/** For every row a bit set of the levels whose tree line continues below it. Levels beyond 30 draw no line. */
export function treeLines<R>(rows: readonly R[], level: (row: R) => number): Int32Array {
  const lines = new Int32Array(rows.length)
  let open = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const bit = 1 << Math.min(level(rows[i]!), 30)
    lines[i] = open & (bit | (bit - 1))
    open = (open & (bit - 1)) | bit
  }
  return lines
}

/** Visible text of rendered cell content, for type-ahead, autosize and accessibility. */
export function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'bigint') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (!isValidElement<{ children?: ReactNode; label?: unknown }>(node)) return ''
  return nodeText(node.props.children) || (typeof node.props.label === 'string' ? node.props.label : '')
}

/** Approximate width in Latin characters; East Asian characters count double. */
export const textWeight = (s: string): number => { let n = 0; for (const c of s) n += c.codePointAt(0)! >= 0x2e80 ? 2 : 1; return n }

/** Length of the part that an inline rename selects: the name without its extension. */
export function baseNameLength(name: string): number {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return name.length
  const compound = /\.tar\.[a-z0-9]{1,4}$/i.exec(name)
  return compound && compound.index > 0 ? compound.index : dot
}

/** Row that type-ahead moves to. Repeating one letter walks through the matches, more letters refine the match. */
export function typeAhead(count: number, text: (index: number) => string, typed: string, from: number): number {
  const same = [...typed].every(c => c === typed[0])
  const search = (needle: string, start: number) => {
    for (let k = 0; k < count; k++) {
      const i = (start + k) % count
      if (text(i).slice(0, needle.length).toLowerCase() === needle) return i
    }
    return -1
  }
  const start = Math.max(0, from)
  if (typed.length === 1) return search(typed, start + (from < 0 ? 0 : 1))
  const exact = search(typed, start)
  return exact < 0 && same ? search(typed[0]!, start + 1) : exact
}

/** First row at or after `index` that is not being moved; undefined = append. */
export function insertBefore<R>(rows: readonly R[], rowKey: (row: R) => string, index: number, moved: ReadonlySet<string>): string | undefined {
  for (let i = index; i < rows.length; i++) { const key = rowKey(rows[i]!); if (!moved.has(key)) return key }
}

export function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const k of a) if (!b.has(k)) return false
  return true
}
