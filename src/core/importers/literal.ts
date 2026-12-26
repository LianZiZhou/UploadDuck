import { BackendError } from '../errors.ts'

export type Literal = null | boolean | number | string | Literal[] | { [key: string]: Literal }

const ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', 0: '\0' }
const WORDS: Record<string, Literal> = { true: true, false: false, null: null, undefined: null }

/**
 * Reads JSON and the JavaScript literals some applications write instead: names without quotes, single quotes, trailing
 * commas, comments and a leading assignment. Nothing is evaluated, and errors never quote the text since it may hold passwords.
 */
export function parseLiteral(text: string): Literal {
  const token = /\s+|\/\/[^\n]*|\/\*[^]*?\*\//y
  let at = /^\ufeff?\s*(?:(?:var|let|const)\s+)?[\w$.]+\s*=(?!=)/.exec(text)?.[0].length ?? (text.startsWith('\ufeff') ? 1 : 0)
  const fail = (): never => { throw new BackendError('interoperability', `Unexpected content at character ${at}`) }
  const skip = (): string => {
    for (;;) { token.lastIndex = at; const m = token.exec(text); if (!m) return text[at] ?? ''; at += m[0].length }
  }
  const match = (expression: RegExp): string => {
    expression.lastIndex = at
    const m = expression.exec(text)
    if (!m) return fail()
    at += m[0].length
    return m[0]
  }
  const string = (): string => {
    const raw = match(text[at] === '"' ? /"(?:[^"\\]|\\[^])*"/y : /'(?:[^'\\]|\\[^])*'/y).slice(1, -1)
    return raw.replace(/\\(?:u([0-9a-f]{4})|x([0-9a-f]{2})|([^]))/gi, (_, u?: string, x?: string, c?: string) =>
      c === undefined ? String.fromCharCode(parseInt((u ?? x)!, 16)) : ESCAPES[c] ?? (c === '\n' ? '' : c))
  }
  const list = (close: string, item: () => void): void => {
    at++
    while (skip() !== close) {
      item()
      const next = skip()
      if (next === ',') at++
      else if (next !== close) fail()
    }
    at++
  }
  const value = (depth: number): Literal => {
    if (depth > 100) fail()
    const c = skip()
    if (c === '"' || c === "'") return string()
    if (c === '[') { const out: Literal[] = []; list(']', () => out.push(value(depth + 1))); return out }
    if (c === '{') {
      const out: Record<string, Literal> = Object.create(null) as Record<string, Literal>
      list('}', () => {
        const name = skip() === '"' || text[at] === "'" ? string() : match(/[\w$]+/y)
        if (skip() !== ':') fail()
        at++
        out[name] = value(depth + 1)
      })
      return out
    }
    const word = match(/-?[\w$.+-]+/y)
    if (Object.hasOwn(WORDS, word)) return WORDS[word]!
    const number = Number(word)
    return Number.isNaN(number) ? fail() : number
  }
  const c = skip()
  // `uneval` wraps its result in parentheses.
  const wrapped = c === '('
  if (wrapped) at++
  const result = value(0)
  if (wrapped && skip() === ')') at++
  if (skip() === ';') at++
  if (skip() !== '') fail()
  return result
}
