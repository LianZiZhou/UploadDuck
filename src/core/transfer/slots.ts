import { BackendError } from '../errors.ts'

/** Counting semaphore whose limit can change. Waiters are served in order. */
export class Slots {
  #limit: number
  #used = 0
  #waiting: { start: () => void }[] = []

  constructor(limit: number) { this.#limit = limit }

  /** The next caller has to wait. */
  get full(): boolean { return this.#used >= this.#limit }
  get limit(): number { return this.#limit }
  set limit(value: number) { this.#limit = value; this.#serve() }

  async use<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    await this.#acquire(signal)
    try { return await fn() } finally { this.#used--; this.#serve() }
  }

  async #acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new BackendError('canceled')
    if (this.#used < this.#limit && !this.#waiting.length) { this.#used++; return }
    await new Promise<void>((resolve, reject) => {
      const waiter = { start: () => { signal.removeEventListener('abort', onAbort); resolve() } }
      const onAbort = () => { this.#waiting.splice(this.#waiting.indexOf(waiter), 1); reject(new BackendError('canceled')) }
      signal.addEventListener('abort', onAbort, { once: true })
      this.#waiting.push(waiter)
    })
  }

  #serve(): void {
    while (this.#waiting.length && this.#used < this.#limit) { this.#used++; this.#waiting.shift()!.start() }
  }
}
