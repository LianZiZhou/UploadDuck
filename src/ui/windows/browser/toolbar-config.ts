import { command, COMMANDS } from '../../../shared/commands.ts'
import { DEFAULTS } from '../../../shared/defaults.ts'
import { t } from '../../../shared/i18n.ts'

/** Entries of the toolbar that are not plain commands. */
export const SPECIAL: { id: string; label: string; icon?: string }[] = [
  { id: 'separator', label: 'Separator' },
  { id: 'space', label: 'Space' },
  { id: 'quick.connect', label: 'Quick Connect', icon: 'server' },
  { id: 'action', label: 'Action', icon: 'action' },
]
const repeatable = (id: string) => id === 'separator' || id === 'space'
const valid = new Set([...SPECIAL.map(x => x.id), ...COMMANDS.filter(c => c.icon).map(c => c.id)])

/** Every entry offered in the customise dialog, in menu order. */
export const PALETTE: string[] = [...SPECIAL.map(x => x.id), ...COMMANDS.filter(c => c.icon).map(c => c.id)]
export const DEFAULT_TOOLBAR: string[] = parseToolbar(DEFAULTS['browser.toolbar']!)

/** Translated label without mnemonic (`&New`, `Neu(&N)`) and dots. */
export function toolbarLabel(id: string): string {
  const special = SPECIAL.find(x => x.id === id)
  return special ? t(special.label) : t(command(id).label).replace(/\s*\(&.\)|&(?=.)|(\.\.\.|\u2026)$/g, '')
}

/** Unknown entries (from a newer version) are skipped, repeated ones are used once. */
export function parseToolbar(value: string): string[] {
  const out: string[] = []
  for (const id of value.split(',').map(x => x.trim())) if (valid.has(id) && (repeatable(id) || !out.includes(id))) out.push(id)
  return out
}
export function available(current: readonly string[]): string[] { return PALETTE.filter(id => repeatable(id) || !current.includes(id)) }
export function insert(current: readonly string[], id: string, at = current.length): string[] {
  if (!valid.has(id) || (!repeatable(id) && current.includes(id))) return [...current]
  return [...current.slice(0, at), id, ...current.slice(at)]
}
export function move(current: readonly string[], from: number, to: number): string[] {
  const id = current[from]
  if (id === undefined || to < 0 || to >= current.length) return [...current]
  const rest = current.filter((_, i) => i !== from)
  return [...rest.slice(0, to), id, ...rest.slice(to)]
}
