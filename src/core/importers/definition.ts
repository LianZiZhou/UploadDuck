import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { ImportEnvironment } from './environment.ts'
import type { ImportedSite, Skip } from './site.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { parseXml, type XmlNode } from '../net/xml.ts'
import { readSmallFile } from '../preferences/files.ts'
import { decodeText } from './text.ts'

export interface ImporterDefinition {
  id: string
  name: string
  /** Configuration of the installed application; file, folder or registry key. */
  locate(env: ImportEnvironment): Promise<string | undefined>
  read(path: string, env: ImportEnvironment, skip: Skip): Promise<ImportedSite[]>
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

export async function readText(path: string): Promise<string> { return decodeText(await readSmallFile(path)) }

export function parseXmlFile(text: string): XmlNode {
  try { return parseXml(text) } catch { throw new BackendError('interoperability', 'The file is not valid XML') }
}

export interface FoundFile { path: string; /** Names of the folders between the start and the file. */ folders: string[] }
/** Files with a matching name down to `depth` folders; a path to a single file is returned as it is. */
export async function filesBelow(path: string, pattern: RegExp, skip?: Skip, folders: string[] = [], depth = 16): Promise<FoundFile[]> {
  if (folders.length === 0 && (await stat(path)).isFile()) return [{ path, folders }]
  const found: FoundFile[] = []
  const entries = await readdir(path, { withFileTypes: true }).catch(e => {
    if (folders.length === 0) throw e
    skip?.(folders.join('/'), toBackendError(e).message)
    return []
  })
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
    if (entry.isDirectory()) { if (folders.length < depth) found.push(...await filesBelow(join(path, entry.name), pattern, skip, [...folders, entry.name], depth)) }
    else if (pattern.test(entry.name)) found.push({ path: join(path, entry.name), folders })
  }
  return found
}

/** Reads a folder of files. One damaged file does not hide the others, but a folder without any readable file is an error. */
export async function readEach(files: FoundFile[], skip: Skip, read: (file: FoundFile) => Promise<ImportedSite[]>): Promise<ImportedSite[]> {
  const sites: ImportedSite[] = []
  const failed: [FoundFile, unknown][] = []
  for (const file of files) try { sites.push(...await read(file)) } catch (e) { failed.push([file, e]) }
  if (failed.length > 0 && failed.length === files.length) throw failed[0]![1]
  for (const [file, e] of failed) skip([...file.folders, basename(file.path)].join('/'), toBackendError(e).message)
  return sites
}
