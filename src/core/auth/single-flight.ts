import { BackendError } from '../errors.ts'

export type SingleFlight = <T>(key: string, signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>, owner?: object) => Promise<T>

/**
 * Callers with the same key share one running task. A caller that aborts leaves at once; the task itself is aborted when
 * nobody waits for it any more. `owner` is the window that shows the questions of `run`: when it is closed, callers from other
 * windows start over with their own task.
 */
export function createSingleFlight(): SingleFlight {
  const running = new Map<string, { promise: Promise<unknown>; controller: AbortController; waiting: number; owner: object | undefined }>()
  const share: SingleFlight = <T>(key: string, signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>, owner?: object): Promise<T> => {
    if (signal?.aborted) return Promise.reject(new BackendError('canceled'))
    let flight = running.get(key)
    if (!flight) {
      const controller = new AbortController()
      const promise = Promise.resolve().then(() => run(controller.signal)).finally(() => { if (running.get(key) === flight) running.delete(key) })
      // Every caller may have left before a failure arrives.
      promise.catch(() => undefined)
      flight = { promise, controller, waiting: 0, owner }
      running.set(key, flight)
    }
    const joined = flight
    joined.waiting++
    return new Promise<T>((resolve, reject) => {
      const leave = () => { signal?.removeEventListener('abort', onAbort); joined.waiting-- }
      const onAbort = () => {
        leave()
        if (joined.waiting === 0) { if (running.get(key) === joined) running.delete(key); joined.controller.abort() }
        reject(new BackendError('canceled'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      ;(joined.promise as Promise<T>).then(value => { leave(); resolve(value) }, (e: unknown) => {
        leave()
        if (owner !== joined.owner && e instanceof BackendError && e.code === 'canceled') resolve(share(key, signal, run, owner)); else reject(e as Error)
      })
    })
  }
  return share
}
