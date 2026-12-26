import { BackendError, isCanceled, toBackendError } from '../errors.ts'

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new BackendError('canceled')
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BackendError('canceled'))
    const onAbort = () => { clearTimeout(timer); reject(new BackendError('canceled')) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Runs `fn` over `items` with bounded parallelism; the first failure aborts the rest. Order of results is kept. */
export async function mapLimit<T, R>(items: Iterable<T>, limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const list = [...items]
  const results = new Array<R>(list.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < list.length) {
      const i = next++
      try { results[i] = await fn(list[i]!, i) } catch (e) { failed = true; throw e }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker))
  return results
}

/** Serialises async sections. */
export class Mutex {
  #tail: Promise<unknown> = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(fn, fn)
    this.#tail = next.catch(() => undefined)
    return next
  }
}

export interface RetryOptions { retries: number; delay?: number; maxDelay?: number; signal?: AbortSignal; onRetry?: (e: BackendError, attempt: number) => void }

/** Repeats retriable failures with exponential backoff, honouring `retryAfter`. */
export async function retry<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt)
    } catch (e) {
      const err = toBackendError(e)
      if (isCanceled(err) || !err.retriable || attempt >= options.retries) throw err
      options.onRetry?.(err, attempt + 1)
      const backoff = Math.min((options.delay ?? 1000) * 2 ** attempt, options.maxDelay ?? 30_000)
      await sleep(err.retryAfter ?? backoff, options.signal)
    }
  }
}

/**
 * Runs a request that must not simply be sent again, such as a rename or a conditional write. After a failure that leaves
 * open whether the server executed it, `check` looks for the outcome; `run` is only repeated when there is none.
 * `check` has to be sure that what it finds is the result of this request and not something that was there before.
 */
export function runOnce<T>(run: () => Promise<T>, check: () => Promise<T | undefined>, options: RetryOptions): Promise<T> {
  let uncertain = false
  return retry(async () => {
    try { return await run() } catch (e) {
      const err = toBackendError(e)
      uncertain ||= err.retriable
      if (isCanceled(err) || !uncertain) throw err
      const outcome = await check().catch(() => undefined)
      throwIfAborted(options.signal)
      if (outcome === undefined) throw err
      return outcome
    }
  }, options)
}
