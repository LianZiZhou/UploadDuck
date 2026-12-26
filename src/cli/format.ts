import type { RemoteItem } from '../core/contracts/index.ts'
import { isFolder } from '../core/util/paths.ts'

/** Control characters, and characters that change the direction of text, could make a terminal show something else. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g

/** A name chosen by a server, safe to show in a terminal. */
export function printable(text: string): string {
  return text.replace(UNPRINTABLE, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}
/** For other programs, which read one name per line: a name with a line break could pass for two files. */
export function oneLine(text: string): string { return text.replace(/[\r\n]/g, printable) }
/** Like `printable` for messages, which may have several lines. */
export function printableLines(text: string): string {
  return text.split(/\r?\n/).map(printable).join('\n')
}

export function formatSize(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = bytes, unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return unit === 0 ? `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}` : `${value.toFixed(1)} ${units[unit]}`
}

export function formatDuration(seconds: number): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const s = Math.round(seconds)
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`
}

/** Local time, sortable. */
export function formatDate(time: number): string {
  const d = new Date(time)
  if (Number.isNaN(d.getTime())) return '-'
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

/** `drwxr-xr-x`; servers without permissions show `d---------`. */
export function formatMode(item: RemoteItem): string {
  const mode = item.attributes.mode ?? 0
  const triple = (shift: number, special: number, set: string, unset: string) => {
    const bits = mode >> shift, x = Boolean(bits & 1)
    return (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + (mode & special ? x ? set : unset : x ? 'x' : '-')
  }
  return (item.type === 'symlink' ? 'l' : isFolder(item) ? 'd' : '-') + triple(6, 0o4000, 's', 'S') + triple(3, 0o2000, 's', 'S') + triple(0, 0o1000, 't', 'T')
}

export function formatLong(item: RemoteItem, name: (text: string) => string): string {
  const { size, modified } = item.attributes
  const link = item.type === 'symlink' && item.linkTarget !== undefined ? ` -> ${name(item.linkTarget)}` : ''
  return [
    formatMode(item), (size === undefined || isFolder(item) ? '-' : String(size)).padStart(14), (modified === undefined ? '-' : formatDate(modified)).padEnd(19), name(item.name) + link,
  ].join(' ')
}

const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uff60]|\p{Emoji_Presentation}/u
const JOINED = /\p{Mark}|\u200d/u

/** Shortens a line to `columns` terminal cells. A longer one would wrap and could not be replaced. */
export function fit(text: string, columns: number): string {
  let used = 0, out = ''
  for (const c of text) {
    used += JOINED.test(c) ? 0 : WIDE.test(c) ? 2 : 1
    if (used > columns) return out.slice(0, -1) + '…'
    out += c
  }
  return out
}
