import { setImmediate } from 'node:timers/promises'
import type { Logger } from '../core/contracts/index.ts'
import { toBackendError } from '../core/errors.ts'
import { sleep } from '../core/util/async.ts'

/**
 * Keeps track of everything that is being saved, so that the end of the application does not cut it off. Windows save while they
 * are closed by that end, and logins store passwords and keys that the user has just entered or accepted; nobody waits for them.
 */
export class Storing {
  readonly #running = new Set<Promise<void>>()
  readonly #log: Logger
  #ending = false

  constructor(log: Logger) { this.#log = log }

  run<T>(work: Promise<T>): Promise<T> {
    const ended = work.then(() => undefined, (e: unknown) => {
      // Otherwise the caller reports it.
      if (this.#ending) this.#log.error('A change could not be saved', { reason: toBackendError(e).message })
    }).finally(() => this.#running.delete(ended))
    this.#running.add(ended)
    return work
  }

  /** The same service, with an eye on the methods that store something. */
  watch<T extends object>(service: T, methods: (keyof T)[]): T {
    return new Proxy(service, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target) as unknown
        if (typeof value !== 'function') return value
        const call = (...args: unknown[]): unknown => (value as (...a: unknown[]) => unknown).apply(target, args)
        return methods.includes(key as keyof T) ? (...args: unknown[]) => this.run(call(...args) as Promise<unknown>) : call
      },
    })
  }

  /** Waits until nothing is being stored, but not longer than this: the application has to end even when a disk or key store does not answer. */
  async finish(ms: number): Promise<boolean> {
    this.#ending = true
    return within(ms, (async () => {
      // The next step of the same change begins right after the last one.
      do { await Promise.all(this.#running); await setImmediate() } while (this.#running.size)
    })())
  }
}

/** Whether `work` has ended in this time. */
export async function within(ms: number, work: Promise<unknown>): Promise<boolean> {
  const done = new AbortController()
  try { return await Promise.race([work.then(() => true), sleep(ms, done.signal).then(() => false)]) } finally { done.abort() }
}
