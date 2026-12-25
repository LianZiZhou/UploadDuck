/** Case-insensitive file name filter supporting `*` and `?`. Without wildcards it matches substrings. */
export function globToRegExp(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return /[*?]/.test(pattern) ? new RegExp('^' + source + '$', 'iu') : new RegExp(source, 'iu')
}
