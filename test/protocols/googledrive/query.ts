import { Violation } from './schema.ts'

/** What a search query can refer to. */
export interface Searchable { name: string; text: string; mimeType: string; trashed: boolean; sharedWithMe: boolean; parents: string[] }
export interface Query { test(file: Searchable): boolean; parents: string[]; fullText: boolean }

const OPERATORS: Record<string, string[]> = { name: ['contains', '=', '!='], fullText: ['contains'], mimeType: ['contains', '=', '!='], trashed: ['=', '!='], sharedWithMe: ['=', '!='] }
/** `contains` finds the beginnings of words in names. An underscore does not separate words. */
const startsWord = (text: string, needle: string): boolean => {
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) if (i === 0 || !/[\p{L}\p{N}_]/u.test(text[i - 1]!) || !/^[\p{L}\p{N}_]/u.test(needle)) return true
  return false
}
const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)

/** Parser for the documented query language; everything else is refused. */
export function parseQuery(q: string): Query {
  const tokens: { kind: 'string' | 'word' | 'symbol'; value: string }[] = []
  for (let rest = q; (rest = rest.trimStart());) {
    const string = /^'((?:[^'\\]|\\['\\])*)'/.exec(rest)
    const other = /^(?:([A-Za-z][\w.]*)|(!=|=|\(|\)))/.exec(rest)
    if (string) tokens.push({ kind: 'string', value: string[1]!.replace(/\\(.)/g, '$1') })
    else if (other) tokens.push(other[1] ? { kind: 'word', value: other[1] } : { kind: 'symbol', value: other[2]! })
    else throw invalid(q)
    rest = rest.slice((string ?? other)![0].length)
  }
  const parents: string[] = []
  let fullText = false
  let i = 0
  const next = () => { const t = tokens[i++]; if (!t) throw invalid(q); return t }
  const is = (value: string) => tokens[i]?.kind !== 'string' && tokens[i]?.value === value
  type Test = (f: Searchable) => boolean
  const either = (): Test => { let left = both(); while (is('or')) { i++; const l = left, r = both(); left = f => l(f) || r(f) } return left }
  const both = (): Test => { let left = unary(); while (is('and')) { i++; const l = left, r = unary(); left = f => l(f) && r(f) } return left }
  const unary = (): Test => {
    if (is('not')) { i++; const inner = unary(); return f => !inner(f) }
    if (is('(')) { i++; const inner = either(); if (!is(')')) throw invalid(q); i++; return inner }
    return term()
  }
  const term = (): Test => {
    const left = next()
    if (left.kind === 'string') {
      if (next().value !== 'in' || next().value !== 'parents') throw invalid(q)
      parents.push(left.value)
      return f => f.parents.includes(left.value)
    }
    const operator = next().value
    if (!OPERATORS[left.value]?.includes(operator)) throw invalid(q)
    const right = next()
    const negate = operator === '!='
    if (left.value === 'trashed' || left.value === 'sharedWithMe') {
      if (right.kind !== 'word' || !/^(true|false)$/.test(right.value)) throw invalid(q)
      const field = left.value
      return f => (f[field] === (right.value === 'true')) !== negate
    }
    if (right.kind !== 'string') throw invalid(q)
    const wanted = right.value.toLowerCase()
    if (left.value === 'fullText') {
      fullText = true
      const phrase = /^"(.*)"$/.exec(wanted)?.[1]
      if (phrase !== undefined) return f => ` ${words(`${f.name} ${f.text}`).join(' ')} `.includes(` ${words(phrase).join(' ')} `)
      return f => { const known = new Set(words(`${f.name} ${f.text}`)); return words(wanted).every(word => known.has(word)) }
    }
    const field = left.value as 'name' | 'mimeType'
    if (operator === 'contains') return f => startsWord(f[field].toLowerCase(), wanted)
    // Comparisons ignore case.
    return f => (f[field].toLowerCase() === wanted) !== negate
  }
  const test = either()
  if (i !== tokens.length) throw invalid(q)
  return { test, parents, fullText }
}
function invalid(q: string): Violation { return new Violation(400, 'invalid', `Invalid Value: ${q}`) }
