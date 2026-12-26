import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ImportEnvironment } from './environment.ts'
import type { ImportedSite } from './site.ts'
import { BackendError } from '../errors.ts'
import { parseXml, type XmlNode } from '../net/xml.ts'
import { decodeText } from './text.ts'

export interface ImporterDefinition {
  id: string
  name: string
  /** Configuration of the installed application; file, folder or registry key. */
  locate(env: ImportEnvironment): Promise<string | undefined>
  read(path: string, env: ImportEnvironment): Promise<ImportedSite[]>
  /** Connection profiles that belong to the bookmarks. */
  profiles?(path: string): Promise<string[]>
}

export function below(base: string | undefined, ...parts: string[]): string | undefined {
  return base === undefined ? undefined : join(base, ...parts)
}

export async function firstExisting(...paths: (string | undefined)[]): Promise<string | undefined> {
  for (const path of paths) if (path !== undefined && await stat(path).then(() => true, () => false)) return path
  return undefined
}

const SIZE_LIMIT = 64 * 1024 * 1024
export async function readData(path: string): Promise<Uint8Array> {
  if ((await stat(path)).size > SIZE_LIMIT) throw new BackendError('interoperability', 'The file is too large for a configuration file')
  return await readFile(path)
}
export async function readText(path: string): Promise<string> { return decodeText(await readData(path)) }

export function parseXmlFile(text: string): XmlNode {
  try { return parseXml(text) } catch { throw new BackendError('interoperability', 'The file is not valid XML') }
}

export interface FoundFile { path: string; /** Names of the folders between the start and the file. */ folders: string[] }
/** Files with a matching name down to `depth` folders; a path to a single file is returned as it is. */
export async function filesBelow(path: string, pattern: RegExp, folders: string[] = [], depth = 16): Promise<FoundFile[]> {
  if (folders.length === 0 && (await stat(path)).isFile()) return [{ path, folders }]
  const found: FoundFile[] = []
  const entries = await readdir(path, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
    if (entry.isDirectory()) { if (folders.length < depth) found.push(...await filesBelow(join(path, entry.name), pattern, [...folders, entry.name], depth)) }
    else if (pattern.test(entry.name)) found.push({ path: join(path, entry.name), folders })
  }
  return found
}

/** Reads a folder of files. One damaged file does not hide the others, but a folder without any readable file is an error. */
export async function readEach(files: FoundFile[], read: (file: FoundFile) => Promise<ImportedSite[]>): Promise<ImportedSite[]> {
  const sites: ImportedSite[] = []
  const errors: unknown[] = []
  for (const file of files) try { sites.push(...await read(file)) } catch (e) { errors.push(e) }
  if (errors.length > 0 && errors.length === files.length) throw errors[0]
  return sites
}
