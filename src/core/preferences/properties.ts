const ESCAPES: Record<string, string> = { t: '\t', n: '\n', r: '\r', f: '\f' }

function unescape(text: string): string {
  return text.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g, (_, hex: string | undefined, c: string) => hex ? String.fromCharCode(parseInt(hex, 16)) : ESCAPES[c] ?? c)
}

/** Java property file: `key=value`, `key: value`, `#` and `!` comments, backslash escapes and line continuations. */
export function parseProperties(text: string): Record<string, string> {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)
  const entries: [string, string][] = []
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.trimStart()
    if (!line || line.startsWith('#') || line.startsWith('!')) continue
    while (/(?:^|[^\\])(?:\\\\)*\\$/.test(line)) line = line.slice(0, -1) + (lines[++i] ?? '').trimStart()
    const match = /^((?:\\[\s\S]|[^\\=:\s])*)(?:\s*[=:]\s*|\s+|$)([\s\S]*)$/.exec(line)
    if (match?.[1]) entries.push([unescape(match[1]), unescape(match[2]!)])
  }
  return Object.fromEntries(entries)
}
