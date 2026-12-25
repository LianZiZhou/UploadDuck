/** English source text doubles as the key. `{0}` style placeholders. Catalogues live in `src/locales/<tag>.json`. */
let catalogue: Record<string, string> = {}
let current = 'en'

export function setCatalogue(tag: string, messages: Record<string, string>): void { current = tag; catalogue = messages }
export function language(): string { return current }

export function t(text: string, ...args: (string | number)[]): string {
  const template = catalogue[text] ?? text
  return args.length ? template.replace(/\{(\d+)\}/g, (m, i: string) => { const v = args[Number(i)]; return v === undefined ? m : String(v) }) : template
}
