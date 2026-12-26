import type { PathRef } from '../../../core/contracts/index.ts'

/** Visited folders of one connection. */
export interface History { entries: PathRef[]; index: number }
const LIMIT = 100

export const emptyHistory: History = { entries: [], index: -1 }

export function visit(history: History, directory: PathRef): History {
  if (history.entries[history.index]?.path === directory.path) return history
  const entries = [...history.entries.slice(0, history.index + 1), directory].slice(-LIMIT)
  return { entries, index: entries.length - 1 }
}
/** Negative steps go back. Undefined when there is nothing in that direction. */
export function step(history: History, by: number): { history: History; directory: PathRef } | undefined {
  const index = history.index + by
  const directory = history.entries[index]
  return directory && { history: { entries: history.entries, index }, directory }
}
export const canGo = (history: History, by: number): boolean => history.entries[history.index + by] !== undefined
/** Nearest first, for the drop-down of the back and forward buttons. */
export function backEntries(h: History): PathRef[] { return h.entries.slice(0, Math.max(0, h.index)).reverse() }
export function forwardEntries(h: History): PathRef[] { return h.entries.slice(h.index + 1) }
