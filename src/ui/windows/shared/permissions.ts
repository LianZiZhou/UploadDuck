/** UNIX mode bits of one or several files. Bits that differ between the files are listed in `mixed`. */
import type { ItemType } from '../../../core/contracts/index.ts'

export interface ModeState { mode: number; mixed: number }

export const SETUID = 0o4000
export const SETGID = 0o2000
export const STICKY = 0o1000

export function mergeModes(modes: number[]): ModeState {
  if (!modes.length) return { mode: 0, mixed: 0 }
  const all = modes.reduce((a, b) => a & b)
  return { mode: all, mixed: modes.reduce((a, b) => a | b) & ~all }
}

export function withBit({ mode, mixed }: ModeState, bit: number, on: boolean): ModeState {
  return { mode: on ? mode | bit : mode & ~bit, mixed: mixed & ~bit }
}

/** `644`, `4755`; digits with differing bits are shown as `-`. */
export function formatOctal(value: number | ModeState): string {
  const { mode, mixed } = typeof value === 'number' ? { mode: value, mixed: 0 } : value
  const digit = (shift: number) => mixed >> shift & 7 ? '-' : String(mode >> shift & 7)
  return ((mode | mixed) & 0o7000 ? digit(9) : '') + digit(6) + digit(3) + digit(0)
}

/** Reverse of `formatOctal`. Undefined for anything but three or four octal digits (or `-`). */
export function parseOctal(text: string): ModeState | undefined {
  if (!/^[0-7-]{3,4}$/.test(text.trim())) return undefined
  return [...text.trim()].reduce<ModeState>((s, c) => ({ mode: s.mode << 3 | (c === '-' ? 0 : Number(c)), mixed: s.mixed << 3 | (c === '-' ? 7 : 0) }), { mode: 0, mixed: 0 })
}

/** `rwxr-xr-x`, with the type character of `ls -l` in front when `type` is given. */
export function formatMode(mode: number, type?: ItemType): string {
  const triple = (shift: number, special: boolean, on: string, off: string) => {
    const bits = mode >> shift & 7
    return (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + (special ? bits & 1 ? on : off : bits & 1 ? 'x' : '-')
  }
  const prefix = type === undefined ? '' : type === 'file' ? '-' : type === 'symlink' ? 'l' : 'd'
  return prefix + triple(6, (mode & SETUID) !== 0, 's', 'S') + triple(3, (mode & SETGID) !== 0, 's', 'S') + triple(0, (mode & STICKY) !== 0, 't', 'T')
}

/** `rwxr-xr-x (755)` */
export function formatPermissions(mode: number | undefined): string {
  return mode === undefined ? '--' : `${formatMode(mode)} (${formatOctal(mode)})`
}
