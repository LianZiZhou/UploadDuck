/** Stand for `*` and `?` that were written as `%2A` and `%3F` and belong to a name. Unicode reserves these for internal use. */
export const LITERAL_STAR = '\ufdd0'
export const LITERAL_QUESTION = '\ufdd1'

export function unescapeLiterals(text: string): string {
  return text.replaceAll(LITERAL_STAR, '*').replaceAll(LITERAL_QUESTION, '?')
}

export const hasWildcard = (segment: string): boolean => /[*?]/.test(segment)

/** Matches whole names. As in shells, hidden files have to be asked for with a leading dot. */
export function nameMatcher(segment: string, caseSensitive: boolean): (name: string) => boolean {
  const source = segment.normalize('NFC').split(/(\*+|\?)/).map((part, i) => i % 2 === 0 ? unescapeLiterals(part).replace(/[\\^$.*+?()[\]{}|/-]/g, c => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0')) : part === '?' ? '.' : '.*').join('')
  const pattern = new RegExp(`^${source}$`, caseSensitive ? 'su' : 'sui')
  const hidden = segment.startsWith('.')
  return name => (hidden || !name.startsWith('.')) && pattern.test(name.normalize('NFC'))
}
