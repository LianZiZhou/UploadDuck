import type { Host, PreferenceStore, Session, SessionPool, TransferSnapshot } from '../contracts/index.ts'
import { BackendError } from '../errors.ts'
import type { TransferDeps } from './model.ts'
import { Slots } from './slots.ts'

/** Same for bookmarks that lead to the same account on the same server. */
export function serverKey(h: Host): string {
  return JSON.stringify([h.protocol, h.vendor, h.hostname.toLowerCase(), h.port, h.username, !!h.anonymous, h.identityFile, h.clientCertificate, h.region, h.role, h.encoding, h.ftpConnectMode, h.timezone, h.kerberosRealm, h.custom])
}

/** Rejects soon after an abort, even when `promise` does not react to it. */
export function abandonable<T>(promise: Promise<T>, signal: AbortSignal, grace = 0): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    const onAbort = () => { timer = setTimeout(() => reject(new BackendError('canceled')), grace) }
    const settle = <A>(done: (value: A) => void) => (value: A) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); done(value) }
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true })
    promise.then(settle(resolve), settle(reject))
  })
}

/** Time for a session to clean up after an abort, in milliseconds. The pool closes those that take longer. */
const GRACE = 700

interface Shared { pool: Promise<SessionPool>; slots: Slots; users: number }

/** Connections of one transfer to one server. */
export interface Connection {
  readonly key: string
  readonly pool: SessionPool
  /** How many operations may run at once. */
  readonly size: number
  use<T>(signal: AbortSignal, fn: (session: Session) => Promise<T>): Promise<T>
  release(): Promise<void>
}

/** Shares pools between transfers, which also limits the connections per server. */
export class Connections {
  readonly #deps: Pick<TransferDeps, 'pool' | 'preferences'>
  readonly #open = new Map<string, Shared>()

  constructor(deps: Pick<TransferDeps, 'pool' | 'preferences'>) { this.#deps = deps }

  async acquire(host: Host, transfer: TransferSnapshot, signal: AbortSignal): Promise<Connection> {
    const mode = host.transferMode ?? this.#deps.preferences.getString('queue.transfer.type', 'multiple')
    const server = serverKey(host)
    const key = `${mode} ${server}`
    let shared = this.#open.get(key)
    if (!shared) this.#open.set(key, shared = { pool: this.#deps.pool(host, transfer), slots: new Slots(1), users: 0 })
    const entry = shared
    entry.users++
    const release = async () => {
      if (--entry.users) return
      if (this.#open.get(key) === entry) this.#open.delete(key)
      await entry.pool.then(pool => pool.close(), () => undefined)
    }
    try {
      const pool = await abandonable(entry.pool, signal)
      const size = mode === 'multiple' ? Math.max(1, Math.min(pool.size, limit(this.#deps.preferences))) : 1
      entry.slots.limit = size
      let released = false
      return {
        key: server, pool, size,
        use: (signal, fn) => entry.slots.use(signal, () => abandonable(pool.use(fn, { signal, retries: 0 }), signal, GRACE)),
        release: async () => { if (!released) { released = true; await release() } },
      }
    } catch (e) { await release(); throw e }
  }
}

function limit(preferences: PreferenceStore): number { return preferences.getNumber('queue.connections.limit', 5) }
