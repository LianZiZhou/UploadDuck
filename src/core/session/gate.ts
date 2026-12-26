import { BackendError, toBackendError } from '../errors.ts'

/** Failures that would be the same for everybody who waits for the login. */
const FINAL = new Set(['login-failure', 'login-canceled', 'host-key-rejected', 'certificate-rejected'])

export type LoginGate = (account: string, signal: AbortSignal | undefined, connect: () => Promise<void>) => Promise<void>

/**
 * Lets one connection log in first. The others wait for its password: servers lock accounts after a few wrong ones, and every
 * transfer has its own pool. After a success everybody connects at will.
 */
export function createLoginGate(): LoginGate {
  const open = new Set<string>()
  const running = new Map<string, Promise<void>>()
  return async (account, signal, connect) => {
    while (!open.has(account)) {
      const first = running.get(account)
      if (!first) {
        const login = connect()
        // An abandoned login makes way at once, but its caller has to learn whether there is a connection to close.
        const attempt = untilAborted(login, signal).then(() => { open.add(account) }).finally(() => { running.delete(account) })
        attempt.catch(() => undefined)
        running.set(account, attempt)
        return login
      }
      try { await untilAborted(first, signal) } catch (e) {
        const error = toBackendError(e)
        if (signal?.aborted || FINAL.has(error.code)) throw error
      }
    }
    try { await connect() } catch (e) {
      if (toBackendError(e).code === 'login-failure') open.delete(account)
      throw e
    }
  }
}

/** Stops waiting on abort; `promise` itself goes on. */
export function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BackendError('canceled'))
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
