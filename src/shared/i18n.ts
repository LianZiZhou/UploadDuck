/**
 * English source text doubles as the key. `{0}` style placeholders. Catalogues live in `src/locales/<tag>.json`.
 * Further plural forms have keys like `{0} files|few`.
 */
let catalogue: Record<string, string> = {}
let current = 'en'
/** Catalogue entries for engine messages, which arrive with their values filled in; those with the most fixed text first. */
let patterns: { match: RegExp; order: number[]; template: string }[] = []

export function setCatalogue(tag: string, messages: Record<string, string>): void {
  current = tag
  // Without prototype, so that a text like `constructor` finds nothing.
  catalogue = Object.assign(Object.create(null), messages)
  patterns = Object.keys(messages).filter(isPattern).sort((a, b) => fixed(b).length - fixed(a).length).map(key => ({
    match: new RegExp(`^${key.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\d\}/g, '(.+?)')}$`, 's'),
    order: [...key.matchAll(/\{(\d)\}/g)].map(m => Number(m[1])),
    template: messages[key]!,
  }))
}
export function language(): string { return current }
/** Locale for numbers, dates and sorting. Electron has no data for Galician and would use the language of the system. */
export function formatLocale(): string { return current === 'gl' ? 'es' : current }

const fixed = (key: string): string => key.replace(/\{\d\}/g, '')
/** Two fixed words, or one that names an activity (`Deleting {0}`). Less would also fit the messages of servers. */
function isPattern(key: string): boolean {
  return /\{\d\}/.test(key) && !/\|\w+$/.test(key) && ((fixed(key).match(/\p{L}{2,}/gu)?.length ?? 0) > 1 || /^\w+ing \{0\}$/.test(key))
}

/**
 * In Hebrew, invisible isolates keep the direction of a value to itself. Text with values is therefore for reading only: build
 * file names and commands from the text without values.
 */
function fill(template: string, args: (string | number)[]): string {
  return template.replace(/\{(\d+)\}/g, (m, i: string) => { const v = args[Number(i)]; return v === undefined ? m : current === 'he' ? `\u2068${v}\u2069` : String(v) })
}

export function t(text: string, ...args: (string | number)[]): string {
  const template = catalogue[text]
  if (template !== undefined || args.length) return args.length ? fill(template ?? text, args) : template!
  // Servers can put anything into their messages, and matching takes long for long texts.
  if (text.length > 1000) return text
  if (text.includes('\n')) return text.split('\n').map(line => t(line)).join('\n')
  for (const { match, order, template } of patterns) {
    const found = match.exec(text)
    if (!found) continue
    const values: string[] = []
    // Values are names, except durations (`1 hour`) and whole sentences.
    order.forEach((n, i) => {
      const v = found[i + 1]!
      const items = /^(\d+) items$/.exec(v)
      values[n] = items ? tn(Number(items[1]), '1 item', '{0} items') : /^\d|\S+ \S+ \S+/.test(v) ? catalogue[v] ?? v : v
    })
    return fill(template, values)
  }
  return text
}

/** Counted text: `one` for 1, otherwise `many` in the plural form of the language. `{0}` is the formatted number. */
export function tn(count: number, one: string, many: string): string {
  if (count === 1) return t(one)
  const form = `${many}|${new Intl.PluralRules(current).select(count)}`
  return t(form in catalogue ? form : many, count.toLocaleString(formatLocale()))
}
