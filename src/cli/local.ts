import { statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, parse, resolve, sep } from 'node:path'
import type { ProfileRegistry } from '../core/contracts/index.ts'
import { BackendError } from '../core/errors.ts'
import { UsageError } from './arguments.ts'
import { hasWildcard, nameMatcher } from './glob.ts'
import { isWindowsPath, schemeOf } from './targets.ts'

const windows = process.platform === 'win32'

export interface LocalPath {
  path: string
  /** Ends with a separator, or is `.` or `..`: the contents of the folder are meant. */
  folder: boolean
}

/** Replaces `~`, which only some shells do. */
export function parseLocal(input: string, profiles: ProfileRegistry): LocalPath {
  const scheme = schemeOf(input)
  if (scheme && !isWindowsPath(input) && profiles.forScheme(scheme).length && !statSync(input, { throwIfNoEntry: false })) throw new UsageError(`${scheme}: URLs cannot be used here, a local path is expected. The remote file comes first`)
  // The shell turns a quoted "C:\\my folder\\" into C:\\my folder".
  const path = (windows ? input.replace(/"$/, '\\') : input).replace(/^~(?=$|[\\/])/, homedir())
  if (!path) throw new UsageError('A local path is empty')
  return { path, folder: (windows ? /[\\/]$|(^|[\\/])\.{1,2}$/ : /\/$|(^|\/)\.{1,2}$/).test(path) }
}

export interface LocalItem extends LocalPath { isFolder: boolean }

/** Finds the files to upload. Shells on Windows leave wildcards to the program. */
export async function expandLocal(paths: LocalPath[]): Promise<LocalItem[]> {
  const items: LocalItem[] = []
  for (const { path, folder } of paths) {
    const found = statSync(path, { throwIfNoEntry: false })
    if (found) { items.push({ path, folder, isFolder: found.isDirectory() }); continue }
    const matches = hasWildcard(path) ? await matchLocal(path) : []
    if (!matches.length) throw new BackendError('local-not-found', 'The file does not exist', { path })
    // A matching folder is uploaded under its own name, also when the pattern ends with a slash.
    for (const match of matches) { const isFolder = statSync(match, { throwIfNoEntry: false })?.isDirectory() === true; if (isFolder || !folder) items.push({ path: match, folder: false, isFolder }) }
  }
  return items
}

async function matchLocal(pattern: string): Promise<string[]> {
  const { root } = parse(pattern)
  const segments = pattern.slice(root.length).split(windows ? /[\\/]+/ : /\/+/).filter(Boolean)
  let found = [root || '.']
  for (const segment of segments) {
    const next: string[] = []
    const matches = nameMatcher(segment, !windows && process.platform !== 'darwin')
    for (const folder of found) {
      if (!hasWildcard(segment)) { next.push(join(folder, segment)); continue }
      for (const name of (await readdir(folder).catch(() => [])).sort()) if (matches(name)) next.push(join(folder, name))
    }
    found = next
  }
  return found.filter(path => statSync(path, { throwIfNoEntry: false }))
}

/** Name of a local file or folder. */
export function localName(path: string): string { return resolve(path).split(sep).pop()!.normalize(process.platform === 'darwin' ? 'NFC' : undefined) }
