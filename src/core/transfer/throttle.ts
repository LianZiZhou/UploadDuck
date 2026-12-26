/** Pieces per second in which a limited transfer moves its data. */
const PIECES = 8

/** Limits of one transfer: either one for all its data, or those of the preferences for each direction. */
export class Bandwidth {
  readonly #all = new Throttle()
  readonly #own = { down: new Throttle(), up: new Throttle() }
  #single = false

  get down(): Throttle { return this.#single ? this.#all : this.#own.down }
  get up(): Throttle { return this.#single ? this.#all : this.#own.up }

  set(limit: number | undefined, defaults: { down: number; up: number }): void {
    this.#single = limit !== undefined
    // Callers may still wait at the limit that no longer applies; undefined lets them pass.
    this.#all.setRate(limit)
    this.#own.down.setRate(this.#single ? undefined : defaults.down)
    this.#own.up.setRate(this.#single ? undefined : defaults.up)
  }

  close(): void { for (const t of [this.#all, this.#own.down, this.#own.up]) t.close() }
}

/** Token bucket shared by all connections of a transfer. The limit can change while callers wait. */
export class Throttle {
  #rate = Infinity
  /** Negative while the bytes that already passed are not paid off. */
  #tokens = 0
  #updated = performance.now()
  #waiting: { bytes: number; resolve: () => void }[] = []
  #timer: NodeJS.Timeout | undefined

  constructor(rate?: number) { this.setRate(rate) }

  /** Bytes per second; undefined, zero or negative is unlimited. */
  get rate(): number { return this.#rate }
  setRate(rate: number | undefined): void {
    this.#refill()
    this.#rate = rate !== undefined && rate > 0 ? rate : Infinity
    // A debt from a faster limit would stall the slower one.
    this.#tokens = this.#rate === Infinity ? 0 : Math.max(-this.piece, Math.min(this.#tokens, this.piece))
    this.#grant()
  }

  /** Largest number of bytes to pass at once, so that slow transfers move evenly. */
  get piece(): number { return this.#rate === Infinity ? Infinity : Math.max(1, Math.ceil(this.#rate / PIECES)) }

  /** Undefined when `bytes` may pass at once, otherwise resolves when it is their turn. */
  take(bytes: number): Promise<void> | undefined {
    if (this.#rate === Infinity) return undefined
    this.#refill()
    if (!this.#waiting.length && this.#tokens > 0) { this.#tokens -= bytes; return undefined }
    return new Promise(resolve => { this.#waiting.push({ bytes, resolve }); this.#schedule() })
  }

  /** Lets everybody pass. */
  close(): void { this.setRate(undefined) }

  #refill(): void {
    const now = performance.now()
    if (this.#rate !== Infinity) this.#tokens = Math.min(this.piece, this.#tokens + (now - this.#updated) / 1000 * this.#rate)
    this.#updated = now
  }

  #grant(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#refill()
    while (this.#waiting.length && (this.#tokens > 0 || this.#rate === Infinity)) {
      const { bytes, resolve } = this.#waiting.shift()!
      if (this.#rate !== Infinity) this.#tokens -= bytes
      resolve()
    }
    this.#schedule()
  }

  #schedule(): void {
    if (!this.#waiting.length || this.#timer) return
    this.#timer = setTimeout(() => this.#grant(), Math.max(1, Math.ceil((1 - this.#tokens) / this.#rate * 1000)))
  }
}
