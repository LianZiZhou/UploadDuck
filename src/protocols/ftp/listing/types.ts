import type { ItemAttributes, ItemType } from '../../../core/contracts/index.ts'
import type { Zone } from './time.ts'

export interface ListEntry {
  name: string
  type: ItemType
  attributes: ItemAttributes
  linkTarget?: string
}

export interface ParseContext {
  zone: Zone
  /** Epoch ms. */
  now: number
  /** Name of the listed folder. */
  folder: string
}

/** Returns the entry, null for a line that belongs to the format but describes no file, and undefined for anything else. */
export type LineParser = (line: string) => ListEntry | null | undefined

/** Drops undefined attributes. */
export function attributes(values: { [K in keyof ItemAttributes]: ItemAttributes[K] | undefined }): ItemAttributes {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as ItemAttributes
}
