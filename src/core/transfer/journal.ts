import { hash } from 'node:crypto'
import { appendFile, readFile, rm, truncate } from 'node:fs/promises'
import type { Logger } from '../contracts/index.ts'
import { isMissing } from './errors.ts'

const RECORD = 8
const digest = (key: string): Buffer => hash('sha256', key, 'buffer').subarray(0, RECORD)

/** Set of strings that stores 8 byte digests in one typed array: 100 000 entries take 2 MB. */
export class DigestSet {
  #slots = new Uint32Array(2 * 32)
  #size = 0

  get size(): number { return this.#size }
  /** False when the key was present. */
  add(key: string): boolean { return this.addDigest(digest(key)) }
  has(key: string): boolean { return this.#size > 0 && this.#find(...halves(digest(key))) < 0 }

  addDigest(value: Buffer): boolean {
    const [a, b] = halves(value)
    const slot = this.#find(a, b)
    if (slot < 0) return false
    this.#slots[slot] = a; this.#slots[slot + 1] = b
    if (++this.#size * 4 > this.#slots.length) this.#grow()
    return true
  }

  /** Index of the free slot for the value, or -1 when it is present. */
  #find(a: number, b: number): number {
    const slots = this.#slots
    for (let i = (b * 2) % slots.length; ; i = (i + 2) % slots.length) {
      if (slots[i] === a && slots[i + 1] === b) return -1
      if (slots[i] === 0 && slots[i + 1] === 0) return i
    }
  }

  #grow(): void {
    const old = this.#slots
    this.#slots = new Uint32Array(old.length * 2)
    for (let i = 0; i < old.length; i += 2) {
      if (!old[i] && !old[i + 1]) continue
      const slot = this.#find(old[i]!, old[i + 1]!)
      this.#slots[slot] = old[i]!; this.#slots[slot + 1] = old[i + 1]!
    }
  }
}

/** Two zeros mark a free slot. */
function halves(value: Buffer): [number, number] { return [value.readUInt32LE(0) || 1, value.readUInt32LE(4)] }

/** Remembers which files of a transfer are complete, so that a restart continues exactly where it stopped. */
export class Journal {
  readonly #path: string
  readonly #log: Logger
  readonly #known = new DigestSet()
  #buffer: Buffer[] = []
  #timer: NodeJS.Timeout | undefined
  #writing: Promise<void> = Promise.resolve()

  constructor(path: string, log: Logger) { this.#path = path; this.#log = log }

  /** Reads the entries of the previous run, or discards them. */
  async open(keep: boolean): Promise<void> {
    if (!keep) return rm(this.#path, { force: true })
    try {
      const data = await readFile(this.#path)
      for (let i = 0; i + RECORD <= data.length; i += RECORD) this.#known.addDigest(data.subarray(i, i + RECORD))
      // The end of the program may have cut the last entry off, which would shift all that follow.
      if (data.length % RECORD) await truncate(this.#path, data.length - data.length % RECORD)
    } catch (e) { if (!isMissing(e)) this.#log.warn('Cannot read the transfer journal', { path: this.#path, error: String(e) }) }
  }

  /** Whether a previous run has finished `key`. */
  has(key: string): boolean { return this.#known.has(key) }

  add(key: string): void {
    this.#buffer.push(digest(key))
    if (this.#buffer.length >= 1024) void this.flush()
    else this.#timer ??= setTimeout(() => void this.flush(), 500)
  }

  /** Like `add`, but resolves when a crash can no longer lose the entry. */
  async begin(key: string): Promise<void> {
    if (this.has(key)) return
    this.add(key)
    // Workers that begin at the same time share one write.
    await Promise.resolve()
    await this.flush()
  }

  flush(): Promise<void> {
    clearTimeout(this.#timer)
    this.#timer = undefined
    if (!this.#buffer.length) return this.#writing
    const data = Buffer.concat(this.#buffer)
    this.#buffer = []
    return this.#writing = this.#writing.then(() => appendFile(this.#path, data, { flush: true }))
      .catch(e => this.#log.warn('Cannot write the transfer journal', { path: this.#path, error: String(e) }))
  }
}
