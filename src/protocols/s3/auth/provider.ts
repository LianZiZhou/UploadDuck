import { createHash } from 'node:crypto'
import { BackendError, isCanceled, toBackendError } from '../../../core/errors.ts'
import type { ConsoleSignIn } from './console.ts'
import type { AwsCredentials, AwsCredentialsProvider } from './types.ts'

/** Refresh this long before expiry, at most a quarter of the lifetime. */
const WINDOW = 5 * 60_000
/** Pause after a failed early refresh while the old credentials still work. */
const RETRY_PAUSE = 60_000

export interface Loaded { credentials: AwsCredentials; region?: string }
/** Survives refreshes: console sign-ins keep a refresh token in memory. */
export interface LoadState { signIns: Map<string, ConsoleSignIn> }
export type Load = (signal: AbortSignal, state: LoadState) => Promise<Loaded>

interface Pending { promise: Promise<AwsCredentials>; abort: AbortController; waiting: number }

/** Credentials of one login. Concurrent callers share one attempt, which is aborted only when all of them gave up. */
class SharedCredentials {
  readonly #state: LoadState = { signIns: new Map() }
  #current?: AwsCredentials
  #refreshAt = Infinity
  #pending?: Pending
  region?: string

  async get(load: Load, signal?: AbortSignal): Promise<AwsCredentials> {
    if (signal?.aborted) throw new BackendError('canceled')
    if (this.#current && Date.now() < this.#refreshAt) return this.#current
    const previous = this.#current && Date.now() < (this.#current.expiresAt ?? Infinity) ? this.#current : undefined
    try { return await this.#join(load, signal) } catch (e) {
      if (!previous || signal?.aborted) throw e
      // Early refresh failed. A dismissed prompt is not repeated until the credentials have really expired.
      this.#refreshAt = isCanceled(e) ? previous.expiresAt! : Math.min(previous.expiresAt!, Date.now() + RETRY_PAUSE)
      return previous
    }
  }

  /** Does nothing when `used` has been replaced meanwhile by a parallel request. */
  invalidate(used?: AwsCredentials): void {
    if (!used || (used.accessKeyId === this.#current?.accessKeyId && used.sessionToken === this.#current.sessionToken)) this.#current = undefined
  }

  #join(load: Load, signal?: AbortSignal): Promise<AwsCredentials> {
    const pending = this.#pending ??= this.#start(load)
    pending.waiting++
    return new Promise((resolve, reject) => {
      const leave = () => { signal?.removeEventListener('abort', onAbort); pending.waiting-- }
      const onAbort = () => { leave(); if (pending.waiting === 0) pending.abort.abort(); reject(new BackendError('canceled')) }
      signal?.addEventListener('abort', onAbort, { once: true })
      pending.promise.then(
        c => { if (!signal?.aborted) { leave(); resolve(c) } },
        e => { if (!signal?.aborted) { leave(); reject(toBackendError(e)) } })
    })
  }

  #start(load: Load): Pending {
    const abort = new AbortController()
    const promise = load(abort.signal, this.#state).then(({ credentials, region }) => {
      const now = Date.now()
      const { expiresAt } = credentials
      this.#current = credentials
      this.region = region
      // Expired on arrival means that a clock is wrong: use them until the server rejects them, instead of asking for others before every request.
      this.#refreshAt = expiresAt === undefined || expiresAt <= now ? Infinity : expiresAt - Math.min(WINDOW, (expiresAt - now) / 4)
      return credentials
    })
    const pending: Pending = { abort, promise, waiting: 0 }
    const done = () => { if (this.#pending === pending) this.#pending = undefined }
    promise.then(done, done)
    // A caller arriving after an abort must not join the dying attempt.
    abort.signal.addEventListener('abort', done, { once: true })
    return pending
  }
}

const logins = new Map<string, SharedCredentials>()
const LOGINS_LIMIT = 50

function put(identity: unknown, login: SharedCredentials): void {
  const key = keyOf(identity)
  logins.delete(key)
  logins.set(key, login)
  if (logins.size > LOGINS_LIMIT) logins.delete(logins.keys().next().value!)
}
const keyOf = (identity: unknown): string => createHash('sha256').update(JSON.stringify(identity)).digest('base64')

/**
 * Provider whose credentials are shared by all sessions of this process with the same `identity`, so that parallel
 * connections of a bookmark cause one prompt and one refresh. `identity` is evaluated again after loading because
 * answers of the user (role, account) become part of the bookmark.
 */
export function sharedProvider(identity: () => unknown, load: Load): AwsCredentialsProvider {
  const login = logins.get(keyOf(identity())) ?? new SharedCredentials()
  put(identity(), login)
  const loadAndShare: Load = async (signal, state) => {
    const loaded = await load(signal, state)
    put(identity(), login)
    return loaded
  }
  return {
    get region() { return login.region },
    get: signal => login.get(loadAndShare, signal),
    invalidate: used => login.invalidate(used),
  }
}

/** Forgets all obtained credentials. */
export function clearSharedProviders(): void { logins.clear() }

/** An access key, or temporary credentials that cannot be renewed. */
export function staticProvider(credentials: AwsCredentials): AwsCredentialsProvider {
  let rejected = false
  return {
    get: async () => {
      if (rejected) throw new BackendError('login-failure', 'The session token has expired.')
      return credentials
    },
    invalidate: () => { rejected = credentials.sessionToken !== undefined },
  }
}
