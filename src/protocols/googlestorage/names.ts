/**
 * Object names may have empty segments, as in `a//b`, and objects whose name ends with a slash may have content. Paths can
 * express neither, so an empty segment is shown as this symbol. Segments that consist of the symbol get one more of it.
 */
const EMPTY = '∅'
const SYMBOLS = new RegExp(`^${EMPTY}*$`)

export function pathOfKey(key: string): string { return key.split('/').map(s => SYMBOLS.test(s) ? s + EMPTY : s).join('/') }
export function keyOfPath(path: string): string { return path.split('/').map(s => SYMBOLS.test(s) ? s.slice(1) : s).join('/') }
