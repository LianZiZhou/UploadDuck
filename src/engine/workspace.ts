import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { readDuckFile, writeDuckFile } from '../core/bookmarks/index.ts'
import type { Host, Logger } from '../core/contracts/index.ts'
import { toBackendError } from '../core/errors.ts'
import { Mutex } from '../core/util/async.ts'
import type { BrowserId } from '../shared/api.ts'

const DELAY_MS = 500

/** Remembers the servers of all open windows, one `.duck` file each, for the next start. */
export class Workspace {
  readonly #directory: string
  readonly #enabled: () => boolean
  readonly #log: Logger
  readonly #open = new Map<BrowserId, Host>()
  readonly #mutex = new Mutex()
  #previous: Promise<Host[]>
  /** The last sessions wait to be restored and must not be overwritten. */
  #restored = false
  #timer: NodeJS.Timeout | undefined
  #closed = false

  constructor(directory: string, enabled: () => boolean, log: Logger) {
    this.#directory = directory; this.#enabled = enabled; this.#log = log
    this.#previous = this.#load()
  }

  async #load(): Promise<Host[]> {
    const names = (await readdir(this.#directory).catch(() => [])).filter(n => n.endsWith('.duck')).sort()
    const hosts: Host[] = []
    for (const name of names) {
      try { hosts.push(await readDuckFile(join(this.#directory, name))) } catch (e) { this.#log.warn('Cannot restore a window', { file: name, reason: toBackendError(e).message }) }
    }
    return hosts
  }

  /** The sessions of the last run; only the first caller gets them. */
  async restore(): Promise<Host[]> {
    if (this.#restored) return []
    this.#restored = true
    return this.#enabled() ? this.#previous : []
  }

  set(id: BrowserId, host: Host): void { this.#open.set(id, host); this.#schedule() }
  delete(id: BrowserId): void { if (this.#open.delete(id)) this.#schedule() }

  #schedule(): void {
    clearTimeout(this.#timer)
    if (this.#closed) return
    this.#timer = setTimeout(() => { void this.flush() }, DELAY_MS)
  }

  /** Writes the current state now. */
  async flush(): Promise<void> {
    clearTimeout(this.#timer)
    this.#timer = undefined
    if (!this.#restored && !this.#open.size) return
    await this.save(this.#enabled() ? [...this.#open.values()] : []).catch((e: unknown) => this.#log.warn('Cannot save the open windows', { reason: toBackendError(e).message }))
  }

  /** Later changes are not saved: windows that close now were open when the application ended. */
  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    await this.#mutex.run(async () => {})
  }

  async save(hosts: Host[]): Promise<void> {
    await this.#previous
    await this.#mutex.run(async () => {
      await mkdir(this.#directory, { recursive: true })
      const old = (await readdir(this.#directory)).filter(n => n.endsWith('.duck'))
      const run = randomUUID().slice(0, 8)
      for (const [i, host] of hosts.entries()) await writeDuckFile(join(this.#directory, `${String(i + 1).padStart(3, '0')}-${run}.duck`), host)
      for (const name of old) await rm(join(this.#directory, name), { force: true })
    })
  }
}
