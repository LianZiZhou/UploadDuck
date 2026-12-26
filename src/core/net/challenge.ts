/** One authentication challenge of a `WWW-Authenticate` header. */
export interface Challenge {
  /** Lower case, e.g. `basic`, `digest`, `ntlm`. */
  scheme: string
  /** Base64 data following the scheme (NTLM, Negotiate). */
  token?: string
  params: Record<string, string>
}

const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+"
const PARAM = new RegExp(`(${TOKEN})\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s,"]+))`, 'y')
const SCHEME = new RegExp(`(${TOKEN})(?=[\\s,]|$)`, 'y')
const TOKEN68 = /\s+([A-Za-z0-9._~+/-]+=*)(?=\s*(?:,|$))/y

/** Parses header values that hold one or several comma-separated challenges each. */
export function parseChallenges(values: string[]): Challenge[] {
  const challenges: Challenge[] = []
  for (const value of values) {
    let at = 0
    const match = (re: RegExp): RegExpExecArray | null => { re.lastIndex = at; const m = re.exec(value); if (m) at = re.lastIndex; return m }
    let current: Challenge | undefined
    while (at < value.length) {
      if (/[\s,]/.test(value[at]!)) { at++; continue }
      const param = current && match(PARAM)
      if (param) { current!.params[param[1]!.toLowerCase()] = param[2]?.replace(/\\(.)/g, '$1') ?? param[3]!; continue }
      const scheme = match(SCHEME)
      if (!scheme) { at++; continue }
      current = { scheme: scheme[1]!.toLowerCase(), params: {} }
      const token = match(TOKEN68)
      if (token) current.token = token[1]!
      challenges.push(current)
    }
  }
  return challenges
}

/** Values of a header that may occur several times; Node joins them, which is ambiguous for challenges. */
export function headerValues(rawHeaders: string[], name: string): string[] {
  return rawHeaders.filter((_, i) => i % 2 === 1 && rawHeaders[i - 1]!.toLowerCase() === name)
}
