import type { Stats } from 'node:fs'
import { lstat, opendir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from '../contracts/index.ts'
import { sleep } from '../util/async.ts'
import { isMissing, localError } from './errors.ts'
import type { Facts } from './model.ts'

export interface LocalEntry { name: string; path: string; link: boolean; facts: Facts }

function factsOfStats(s: Stats): Facts {
  return { folder: s.isDirectory(), modified: Math.floor(s.mtimeMs), ...(s.birthtimeMs > 0 && { created: Math.floor(s.birthtimeMs) }), ...(s.isFile() && { size: s.size }), mode: s.mode & 0o7777 }
}

/** Undefined when nothing exists at `path`. */
export async function statLocal(path: string): Promise<Facts | undefined> {
  try { return factsOfStats(await stat(path)) } catch (e) { if (isMissing(e)) return undefined; throw localError(e, path) }
}

/** Like `statLocal`, but does not follow a link: a broken one exists too. */
export async function lstatLocal(path: string): Promise<(Facts & { link: boolean }) | undefined> {
  try { const s = await lstat(path); return { ...factsOfStats(s), link: s.isSymbolicLink() } } catch (e) { if (isMissing(e)) return undefined; throw localError(e, path) }
}

/** Files, folders and links of a folder in batches. Sockets, pipes and devices are left out. */
export async function* listLocal(directory: string): AsyncGenerator<LocalEntry[]> {
  const read = async (name: string): Promise<LocalEntry | undefined> => {
    const path = join(directory, name)
    try {
      const s = await lstat(path)
      return s.isFile() || s.isDirectory() || s.isSymbolicLink() ? { name, path, link: s.isSymbolicLink(), facts: factsOfStats(s) } : undefined
    } catch (e) { if (isMissing(e)) return undefined; throw e }
  }
  try {
    let batch: string[] = []
    const load = async () => (await Promise.all(batch.map(read))).filter(e => e !== undefined)
    for await (const entry of await opendir(directory, { bufferSize: 256 })) {
      batch.push(entry.name)
      if (batch.length === 128) { yield await load(); batch = [] }
    }
    if (batch.length) yield await load()
  } catch (e) { throw localError(e, directory) }
}

/** Virus scanners and indexers open new files for a moment, which makes renaming fail on Windows. */
export async function renameLocal(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { return await rename(from, to) } catch (e) {
      const busy = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(String((e as NodeJS.ErrnoException).code))
      if (!busy || attempt === 6) throw localError(e, to)
      await sleep(20 * 2 ** attempt)
    }
  }
}

/** Small state file that is replaced atomically. Saves that arrive during a write are combined. */
export class JsonFile<T> {
  readonly path: string
  readonly #log: Logger
  #next: (() => T) | undefined
  #writing: Promise<void> | undefined

  constructor(path: string, log: Logger) { this.path = path; this.#log = log }

  async read(): Promise<T | undefined> {
    try { return JSON.parse(await readFile(this.path, 'utf8')) as T } catch (e) {
      if (!isMissing(e)) this.#log.warn('Cannot read state file', { path: this.path, error: String(e) })
      return undefined
    }
  }

  /** `value` is called when the file is written. Never rejects. */
  save(value: () => T): Promise<void> {
    this.#next = value
    return this.#writing ??= this.#write()
  }

  async remove(): Promise<void> {
    this.#next = undefined
    await this.#writing
    await rm(this.path, { force: true }).catch(e => this.#log.warn('Cannot delete state file', { path: this.path, error: String(e) }))
  }

  async #write(): Promise<void> {
    // Lets the caller store the promise first.
    await Promise.resolve()
    while (this.#next) {
      const value = this.#next
      this.#next = undefined
      try {
        await writeFile(this.path + '.tmp', JSON.stringify(value()), { mode: 0o600, flush: true })
        await renameLocal(this.path + '.tmp', this.path)
      } catch (e) { this.#log.warn('Cannot write state file', { path: this.path, error: String(e) }) }
    }
    this.#writing = undefined
  }
}
