import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { WindowKind } from '../shared/api.ts'
import type { Rect } from './bounds.ts'

export interface WindowState extends Rect { maximized?: boolean }
export interface WindowStateStore {
  get(kind: WindowKind): WindowState | undefined
  set(kind: WindowKind, state: WindowState): void
  flush(): Promise<void>
}

const DELAY = 500

/** Remembers the last position of every kind of window in one JSON file. Damaged entries are ignored. */
export function createWindowStateStore(file: string): WindowStateStore {
  const states = read(file)
  let timer: NodeJS.Timeout | undefined
  let writing = Promise.resolve()
  const write = () => {
    clearTimeout(timer)
    timer = undefined
    const text = JSON.stringify(Object.fromEntries(states), undefined, 2)
    writing = writing.then(async () => {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(`${file}.tmp`, text)
      await rename(`${file}.tmp`, file)
      // A lost window position is not worth an error message.
    }).catch(() => {})
  }
  return {
    get: kind => states.get(kind),
    set(kind, state) { states.set(kind, state); timer ??= setTimeout(write, DELAY) },
    async flush() { if (timer) write(); await writing },
  }
}

function read(file: string): Map<string, WindowState> {
  let data: unknown
  try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { return new Map() }
  return new Map(Object.entries(data ?? {}).filter((e): e is [string, WindowState] => {
    const s = e[1] as WindowState | null
    return !!s && [s.x, s.y, s.width, s.height].every(Number.isInteger)
  }))
}
