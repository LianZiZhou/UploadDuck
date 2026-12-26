import { closeSync, mkdirSync, openSync, readSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * First-in first-out queue of plain data that keeps only its two ends in memory and the middle in a temporary file, so
 * that listing can run far ahead of the transfers. Blocks are written synchronously: one takes about a millisecond.
 */
export class Spool<T> {
  readonly #path: string
  readonly #blockSize: number
  #head: (T | undefined)[] = []
  #next = 0
  #tail: T[] = []
  #blocks: { offset: number; bytes: number }[] = []
  #fd: number | undefined
  #end = 0
  #length = 0

  constructor(path: string, blockSize = 2048) { this.#path = path; this.#blockSize = blockSize }

  get length(): number { return this.#length }

  push(item: T): void {
    this.#tail.push(item)
    this.#length++
    if (this.#tail.length >= this.#blockSize) this.#write()
  }

  shift(): T | undefined {
    if (this.#next >= this.#head.length) {
      this.#next = 0
      const block = this.#blocks.shift()
      if (block) this.#head = this.#read(block)
      else { this.#head = this.#tail; this.#tail = [] }
      if (!this.#blocks.length) this.#end = 0
    }
    if (this.#next >= this.#head.length) return undefined
    const item = this.#head[this.#next]
    this.#head[this.#next++] = undefined
    this.#length--
    return item
  }

  /** Drops the contents and deletes the file. */
  close(): void {
    this.#head = []; this.#tail = []; this.#blocks = []; this.#next = this.#length = this.#end = 0
    if (this.#fd === undefined) return
    closeSync(this.#fd)
    this.#fd = undefined
    rmSync(this.#path, { force: true })
  }

  #write(): void {
    if (this.#fd === undefined) { mkdirSync(dirname(this.#path), { recursive: true }); this.#fd = openSync(this.#path, 'w+', 0o600) }
    const data = Buffer.from(JSON.stringify(this.#tail))
    for (let done = 0; done < data.length;) done += writeSync(this.#fd, data, done, data.length - done, this.#end + done)
    this.#blocks.push({ offset: this.#end, bytes: data.length })
    this.#end += data.length
    this.#tail = []
  }

  #read({ offset, bytes }: { offset: number; bytes: number }): T[] {
    const data = Buffer.allocUnsafe(bytes)
    for (let done = 0; done < bytes;) {
      const n = readSync(this.#fd!, data, done, bytes - done, offset + done)
      if (!n) throw new Error('Unexpected end of the transfer list')
      done += n
    }
    return JSON.parse(data.toString()) as T[]
  }
}
