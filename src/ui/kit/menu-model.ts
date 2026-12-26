import { parseLabel } from './dom.ts'
import type { MenuItem } from './types.ts'

/** Drops leading, trailing and doubled separators, which appear when callers filter commands. */
export function tidy(items: MenuItem[]): MenuItem[] {
  return items.filter((item, i) => !item.separator || (items.slice(0, i).some(x => !x.separator) && items.slice(i + 1).some(x => !x.separator) && !items[i - 1]!.separator))
}

/** Next item in direction `dir`, wrapping around. Disabled items can be highlighted, as in Win32. */
export function step(items: MenuItem[], from: number, dir: 1 | -1): number {
  const n = items.length
  for (let i = 1, at = from < 0 && dir < 0 ? 0 : from; i <= n; i++) {
    at = (at + dir + n) % n
    if (!items[at]!.separator) return at
  }
  return -1
}

/** Finds the item for a pressed letter: mnemonics first, then first letters of items without one. */
export function byLetter(items: MenuItem[], letter: string, from: number): { index: number; unique: boolean } | undefined {
  const labels = items.map(i => i.separator ? undefined : parseLabel(i.label ?? ''))
  let hits = labels.flatMap((l, i) => l?.key === letter ? [i] : [])
  if (!hits.length) hits = labels.flatMap((l, i) => l && !l.key && l.text[0]?.toLowerCase() === letter ? [i] : [])
  if (!hits.length) return
  return { index: hits.find(i => i > from) ?? hits[0]!, unique: hits.length === 1 }
}
