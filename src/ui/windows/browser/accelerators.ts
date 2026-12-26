import { COMMANDS } from '../../../shared/commands.ts'
import type { CommandSpec } from '../../../shared/commands.ts'

export interface KeyChord { ctrl: boolean; shift: boolean; alt: boolean; meta: boolean; key: string }
export interface KeyInput { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; key: string; code?: string }

const NAMES: Record<string, string> = { Return: 'Enter', Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown', Space: ' ', Plus: '+' }
const DISPLAY: Record<string, string> = { Return: 'Enter', Delete: 'Del', Escape: 'Esc' }

/** Parses Electron accelerator syntax. */
export function parseAccelerator(accelerator: string, mac: boolean): KeyChord {
  const parts = accelerator.split('+')
  const key = parts.pop() || '+'
  const has = (...names: string[]) => parts.some(p => names.includes(p))
  return {
    ctrl: has('Ctrl', 'Control') || (!mac && has('CmdOrCtrl')), meta: has('Cmd', 'Command', 'Super') || (mac && has('CmdOrCtrl')),
    shift: has('Shift'), alt: has('Alt', 'Option'), key: NAMES[key] ?? key,
  }
}

export function matches(chord: KeyChord, e: KeyInput): boolean {
  if (chord.ctrl !== e.ctrlKey || chord.alt !== e.altKey || chord.meta !== e.metaKey || chord.shift !== e.shiftKey) return false
  if (chord.key.toLowerCase() === e.key.toLowerCase()) return true
  // Layouts without Latin letters, and digits that need Shift, are matched by the physical key.
  return !!e.code && (/^[A-Z]$/i.test(chord.key) ? e.code === 'Key' + chord.key.toUpperCase() && !/^[a-z]$/i.test(e.key) : /^\d$/.test(chord.key) && e.code === 'Digit' + chord.key)
}

/** Menu text, e.g. `Ctrl+Shift+N`. */
export function shortcutText(spec: CommandSpec, mac: boolean): string | undefined {
  const accelerator = mac ? spec.macKey ?? spec.key : spec.key
  if (!accelerator) return undefined
  return accelerator.split('+').map(p => p === 'CmdOrCtrl' ? (mac ? 'Cmd' : 'Ctrl') : DISPLAY[p] ?? p).join('+')
}

/** Keys that keep their usual meaning while text is being edited. */
const TEXT_COMMANDS = new Set(['edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.selectAll', 'file.delete', 'file.rename', 'go.back', 'go.forward', 'go.up', 'go.inside', 'file.upload', 'file.newDownload', 'file.download'])

/** The command of a key press; `editing` is true while the focus is in a text field. */
export function commandForKey(e: KeyInput, options: { editing: boolean; mac: boolean }): string | undefined {
  for (const spec of COMMANDS) {
    const accelerator = options.mac ? spec.macKey ?? spec.key : spec.key
    if (!accelerator || !matches(parseAccelerator(accelerator, options.mac), e)) continue
    if (options.editing) return TEXT_COMMANDS.has(spec.id) ? undefined : spec.id
    // Undo and redo only exist in text fields; Ctrl+Y disconnects elsewhere.
    if (spec.id === 'edit.undo' || spec.id === 'edit.redo') continue
    return spec.id
  }
  return undefined
}
