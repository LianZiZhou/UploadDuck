const BUCKET = 250
const BUCKETS = 24

/** Moving average over the last six seconds. */
export class SpeedMeter {
  readonly #buckets = new Float64Array(BUCKETS)
  #current = 0
  #started: number | undefined

  add(bytes: number, now = performance.now()): void {
    this.#started ??= now
    this.#advance(now)
    this.#buckets[this.#current % BUCKETS]! += bytes
  }

  /** Bytes per second. */
  rate(now = performance.now()): number {
    if (this.#started === undefined) return 0
    this.#advance(now)
    const window = Math.min(now - this.#started, (BUCKETS - 1) * BUCKET + now % BUCKET)
    const sum = this.#buckets.reduce((a, b) => a + b, 0)
    // Right after the start a few buffered chunks would look like an enormous speed.
    return sum / Math.max(window, 2 * BUCKET) * 1000
  }

  #advance(now: number): void {
    const bucket = Math.floor(now / BUCKET)
    if (!this.#current) this.#current = bucket
    for (let steps = Math.min(bucket - this.#current, BUCKETS); steps > 0; steps--) this.#buckets[(bucket - steps + 1) % BUCKETS] = 0
    this.#current = Math.max(this.#current, bucket)
  }
}

/** Counters of one run. `size` grows while folders are listed and is final once `listed` is set. */
export class Progress {
  transferred = 0
  size = 0
  listed = false
  /** Differences that a synchronisation leaves as they are. */
  unresolved = 0
  /** Skipped because source and target are the same file. */
  identical = 0
  readonly files = { done: 0, failed: 0, skipped: 0, total: 0 }
  readonly meter = new SpeedMeter()
  readonly #active = new Set<FileProgress>()

  /** Name of the file that started last. */
  get current(): string | undefined {
    let name: string | undefined
    for (const file of this.#active) name = file.name
    return name
  }

  /** Seconds. */
  remaining(speed: number): number | undefined {
    return this.listed && speed > 0 ? Math.ceil(Math.max(0, this.size - this.transferred) / speed) : undefined
  }

  /** A file that has to be transferred. */
  found(size = 0): void { this.files.total++; this.size += size }
  skipped(): void { this.files.total++; this.files.skipped++ }
  failed(): void { this.files.total++; this.files.failed++ }
  /** Completed by a previous run. */
  done(size = 0): void { this.files.total++; this.files.done++; this.size += size; this.transferred += size }

  begin(name: string, size = 0): FileProgress {
    const file = new FileProgress(this, name, size, () => this.#active.delete(file))
    this.#active.add(file)
    return file
  }
}

/** Progress of one file that was announced with `found`. */
export class FileProgress {
  readonly name: string
  readonly #total: Progress
  readonly #size: number
  readonly #release: () => void
  #bytes = 0

  constructor(total: Progress, name: string, size: number, release: () => void) { this.#total = total; this.name = name; this.#size = size; this.#release = release }

  get bytes(): number { return this.#bytes }
  /** Bytes that went over the network. */
  add(bytes: number): void { this.#bytes += bytes; this.#total.transferred += bytes; this.#total.meter.add(bytes) }
  /** Corrects the position without affecting the speed: data of a previous run, or data that has to be sent again. */
  move(bytes: number): void { this.#bytes += bytes; this.#total.transferred += bytes }
  reset(position = 0): void { this.move(position - this.#bytes) }

  done(): void {
    // The listing may have been wrong or without a size.
    this.#total.size += this.#bytes - this.#size
    this.#total.files.done++
    this.#release()
  }
  skipped(): void { this.reset(); this.#total.size -= this.#size; this.#total.files.skipped++; this.#release() }
  failed(): void { this.#total.files.failed++; this.#release() }
  /** Stopped before the end. */
  release(): void { this.#release() }
}
