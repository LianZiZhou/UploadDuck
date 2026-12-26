import type { Logger, OptionReader, SessionContext } from '../contracts/context.ts'
import type { Host, ProtocolDescriptor } from '../contracts/host.ts'
import type { PreferenceStore, SessionFactory, SessionPool } from '../contracts/services.ts'
import type { Session } from '../contracts/session.ts'
import { BackendError, isCanceled, toBackendError } from '../errors.ts'
import { sleep } from '../util/async.ts'

export interface SessionPoolOptions {
  host: Host
  descriptor: ProtocolDescriptor
  factory: SessionFactory
  /** Upper bound of parallel connections. */
  size: number
  /** A `PreferenceStore`, or the options already resolved for the host. */
  preferences: OptionReader
  log: Logger
  /** Passed to `factory` for every session. */
  context?: Partial<SessionContext>
}

interface Entry { session: Session; users: number; lastUsed: number; /** Last sign of life. */ verified: number; checking?: Promise<boolean> }
interface Waiter { resolve(entry: Entry): void; reject(e: BackendError): void }

const PING_TIMEOUT = 10_000
/** After a refused extra connection the pool makes do with the ones it has for this long. */
const LIMIT_DURATION = 60_000

/**
 * Connections are opened when they are needed. Until the first login has succeeded only one connection is opened at a time, so
 * that the user sees one prompt and the others use its answer. One connection stays open and is kept alive; more are closed when idle.
 * Calls of `use` must not be nested: with exclusive sessions the inner one may wait for the outer one forever.
 */
export function createSessionPool(o: SessionPoolOptions): SessionPool {
  const { host, descriptor, log } = o
  const size = Math.max(1, Math.floor(o.size))
  const options = 'forHost' in o.preferences ? (o.preferences as PreferenceStore).forHost(host, descriptor) : o.preferences
  const keepalive = options.getNumber('connection.keepalive.seconds', 60) * 1000
  const idleLimit = options.getNumber('connection.pool.idle.seconds', 60) * 1000

  const entries = new Set<Entry>()
  /** Not given out any more, but still in use. */
  const retired = new Set<Entry>()
  const opening = new Set<AbortController>()
  const waiters: Waiter[] = []
  const closing = new AbortController()
  let authenticated = false
  /** One session serves all callers. */
  let shared = false
  let limit = { connections: size, until: 0 }
  let timer: NodeJS.Timeout | undefined

  // ---- connections

  function pick(): Entry | undefined {
    for (const e of entries) if (!e.session.connected) retire(e)
    const list = [...entries]
    return list.filter(e => e.session.concurrent).sort((a, b) => a.users - b.users)[0]
      // The most recently used one, so that the others can idle out.
      ?? list.filter(e => e.users === 0).sort((a, b) => b.lastUsed - a.lastUsed)[0]
  }
  function mayOpen(): boolean {
    const allowed = Date.now() < limit.until ? limit.connections : size
    return opening.size < waiters.length && entries.size + opening.size < allowed && (opening.size === 0 || (authenticated && !shared))
  }
  /** Hands out sessions to waiting callers and opens more when there are not enough. */
  function pump(): void {
    while (waiters.length) {
      const entry = pick()
      if (!entry) break
      entry.users++
      waiters.shift()!.resolve(entry)
    }
    while (mayOpen()) open()
    schedule()
  }
  function open(): void {
    const controller = new AbortController()
    opening.add(controller)
    connect(controller.signal).then(session => {
      if (!opening.delete(controller)) return void session.close()
      authenticated = true
      shared = session.concurrent
      entries.add({ session, users: 0, lastUsed: Date.now(), verified: Date.now() })
    }, (e: unknown) => {
      if (opening.delete(controller)) refused(toBackendError(e))
    }).finally(pump)
  }
  async function connect(signal: AbortSignal): Promise<Session> {
    const session = await o.factory(host, o.context)
    try {
      if (!session.connected) await session.connect(signal)
      return session
    } catch (e) {
      await session.close()
      throw e
    }
  }
  function refused(error: BackendError): void {
    for (const e of entries) if (!e.session.connected) retire(e)
    if (entries.size) {
      // Servers limit the number of connections per user. The waiting callers get one of the open sessions.
      log.info('Cannot open another connection', { host: host.hostname, open: entries.size, error })
      limit = { connections: entries.size, until: Date.now() + LIMIT_DURATION }
      return
    }
    authenticated = false
    for (const w of waiters.splice(0)) w.reject(error)
  }
  /** Takes a session out of service; it is closed as soon as nobody can use it any more. */
  function retire(entry: Entry): void {
    entries.delete(entry)
    if (entry.users > 0 && entry.session.connected) { retired.add(entry); return }
    retired.delete(entry)
    void entry.session.close()
  }

  // ---- leases

  function acquire(signal?: AbortSignal): Promise<Entry> {
    return new Promise((resolve, reject) => {
      if (closing.signal.aborted || signal?.aborted) return reject(new BackendError('canceled'))
      const settle = <T>(fn: (value: T) => void) => (value: T) => { signal?.removeEventListener('abort', onAbort); fn(value) }
      const waiter: Waiter = { resolve: settle(resolve), reject: settle(reject) }
      const onAbort = () => {
        waiters.splice(waiters.indexOf(waiter), 1)
        reject(new BackendError('canceled'))
        if (!waiters.length) cancelOpening()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      waiters.push(waiter)
      pump()
    })
  }
  function cancelOpening(): void { for (const c of [...opening]) { opening.delete(c); c.abort() } }
  function release(entry: Entry): void {
    entry.users--
    entry.lastUsed = Date.now()
    if (!entry.session.connected || (retired.has(entry) && entry.users === 0)) retire(entry)
    pump()
  }
  /** Resolves false and retires the session when it is dead. */
  function check(entry: Entry): Promise<boolean> {
    entry.checking ??= (async () => {
      const timeout = AbortSignal.timeout(PING_TIMEOUT)
      try {
        await Promise.race([entry.session.ping?.(timeout), new Promise((_, reject) => timeout.addEventListener('abort', () => reject(new BackendError('connection-timeout')), { once: true }))])
        entry.verified = Date.now()
        return entry.session.connected
      } catch (e) {
        log.info('Connection is dead', { host: host.hostname, error: e })
        // The session may believe that it is connected.
        entries.delete(entry)
        await entry.session.close()
        return false
      } finally { delete entry.checking }
    })()
    return entry.checking
  }
  async function lease(signal?: AbortSignal): Promise<Entry> {
    for (;;) {
      const entry = await acquire(signal)
      // Usually covered by the keep-alive, but not after the computer has slept.
      if (Date.now() - entry.verified < (keepalive > 0 ? keepalive * 1.5 : 60_000)) return entry
      const checking = check(entry)
      const alive = await untilAborted(checking, signal).catch((e: unknown) => { void checking.then(() => release(entry)); throw e })
      if (alive) return entry
      release(entry)
    }
  }
  async function run<T>(fn: (session: Session) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const entry = await lease(signal)
    try {
      const result = await untilAborted(fn(entry.session), closing.signal)
      entry.verified = Date.now()
      return result
    } catch (e) {
      const { code } = toBackendError(e)
      if (code === 'expired-token') retire(entry)
      else if (code === 'connection-lost' || code === 'connection-timeout') {
        // HTTP sessions survive the loss of one of their sockets.
        if (entry.session.concurrent) entry.verified = 0
        else retire(entry)
      } else if (code === 'canceled' && !entry.session.concurrent) entry.verified = 0 // The protocol may be out of step.
      throw e
    } finally { release(entry) }
  }

  // ---- maintenance

  function schedule(): void {
    const period = Math.min(...[keepalive, idleLimit].filter(ms => ms > 0))
    if (timer || !entries.size || closing.signal.aborted || period === Infinity) return
    timer = setTimeout(() => { timer = undefined; maintain(); schedule() }, period)
    timer.unref()
  }
  function maintain(): void {
    const now = Date.now()
    const idle = [...entries].filter(e => e.users === 0).sort((a, b) => a.lastUsed - b.lastUsed)
    for (const entry of idle) {
      if (!entry.session.connected || (idleLimit > 0 && entries.size > 1 && now - entry.lastUsed >= idleLimit)) retire(entry)
      else if (keepalive > 0 && entry.session.ping && now - entry.verified >= keepalive * 0.9) {
        entry.users++
        const { lastUsed } = entry
        void check(entry).then(() => { release(entry); entry.lastUsed = lastUsed })
      }
    }
  }

  /** The first retry follows at once unless the server is busy; `connection.retry.delay` and `.max` are seconds. */
  function backoff(e: BackendError, attempt: number): number {
    if (e.retryAfter !== undefined) return e.retryAfter
    const base = options.getNumber('connection.retry.delay', 0) * 1000
    const step = attempt + (e.code === 'retriable' ? 1 : 0)
    return Math.min(step === 0 ? base : Math.max(base, 1000) * 2 ** (step - 1), options.getNumber('connection.retry.max', 20) * 1000)
  }

  return {
    host, descriptor, size,
    async use(fn, { signal, retries = options.getNumber('connection.retry', 1) } = {}) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await run(fn, signal)
        } catch (e) {
          if (closing.signal.aborted || signal?.aborted) throw new BackendError('canceled')
          const error = toBackendError(e)
          if (isCanceled(error) || !error.retriable || attempt >= retries) throw error
          log.info('Repeat after failure', { host: host.hostname, attempt: attempt + 1, error })
          await sleep(backoff(error, attempt), signal ? AbortSignal.any([signal, closing.signal]) : closing.signal)
        }
      }
    },
    async close() {
      closing.abort()
      clearTimeout(timer)
      cancelOpening()
      for (const w of waiters.splice(0)) w.reject(new BackendError('canceled'))
      const open = [...entries, ...retired]
      entries.clear()
      retired.clear()
      await Promise.all(open.map(e => e.session.close()))
    },
  }
}

/** Stops waiting on abort; `promise` itself goes on. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BackendError('canceled'))
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
