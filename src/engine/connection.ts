import type { Prompts } from '../core/auth/prompts.ts'
import type {
  Credentials, Host, OptionReader, PathRef, ProtocolDescriptor, SessionFactory, SessionPool, TranscriptListener,
} from '../core/contracts/index.ts'
import { createVaultService } from '../core/cryptomator/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { hostToUrl } from '../core/host/index.ts'
import type { ScopedSessionFactory } from '../core/session/factory.ts'
import { createSessionPool } from '../core/session/pool.ts'
import { createCustomOriginCdn } from '../protocols/cdn/index.ts'
import type { CdnProvider } from '../protocols/cdn/index.ts'
import type { BrowserId } from '../shared/api.ts'
import type { Task } from './activities.ts'
import { ListingCache } from './cache.ts'
import { readOnly } from './capabilities.ts'
import type { EngineContext } from './context.ts'
import type { Remote } from './tree.ts'
import { VaultAccess } from './vaults.ts'

export interface ConnectionOptions {
  host: Host
  descriptor: ProtocolDescriptor
  browser?: BrowserId
  transcript: TranscriptListener
  credentials?: Credentials
  /** Whether transfers on this connection need the vault to stay locked. */
  vaultHeld: (connection: Connection, vault: string) => boolean
}

/** Failures of a login that will not go away by trying again. */
const NEEDS_USER = new Set(['login-failure', 'login-canceled', 'host-key-rejected', 'certificate-rejected'])

/**
 * Everything that belongs to one login at a server: passwords in memory, unlocked vaults and pools. Browser windows,
 * transfers and open editors share it and keep it alive.
 */
export class Connection {
  readonly descriptor: ProtocolDescriptor
  readonly cache = new ListingCache()
  readonly vaults: VaultAccess
  readonly options: OptionReader
  /** Questions of this connection; withdrawn when it is closed. */
  readonly prompts: Prompts
  /** Operations may run in parallel; known after the first login. */
  concurrent = false
  /** The transport is encrypted. Some protocols negotiate that. */
  secure: boolean
  #host: Host
  readonly #context: EngineContext
  readonly #sessions: ScopedSessionFactory
  readonly #factory: SessionFactory
  readonly #holders = new Set<unknown>()
  readonly #open = new AbortController()
  #pool: SessionPool | undefined
  #refused: BackendError | undefined
  #cdn: Promise<CdnProvider> | undefined

  constructor(context: EngineContext, o: ConnectionOptions) {
    this.#context = context
    // A copy, because logins add to it what they found out.
    this.#host = structuredClone(o.host)
    this.descriptor = o.descriptor
    this.secure = o.descriptor.secure
    this.options = context.preferences.forHost(o.host, o.descriptor)
    this.vaults = new VaultAccess({
      service: createVaultService({ preferences: this.options, log: context.log }), secrets: context.credentials, options: this.options, log: context.log,
      account: path => hostToUrl(this.#host, o.descriptor, path), held: path => o.vaultHeld(this, path),
    })
    this.prompts = context.prompts.for(o.browser, this.#open.signal)
    this.#sessions = context.sessions.scoped({ prompts: this.prompts, transcript: o.transcript, ...(o.credentials && { initial: { host: o.host, credentials: o.credentials } }) })
    this.#factory = async (host, overrides) => {
      const session = await this.#sessions(host, overrides)
      const connect = session.connect.bind(session)
      session.connect = async signal => {
        try { await connect(signal); this.#refused = undefined; this.secure = session.encrypted ?? o.descriptor.secure } catch (e) {
          const err = toBackendError(e)
          if (NEEDS_USER.has(err.code)) this.#refused = err
          throw err
        }
      }
      return this.vaults.service.wrap(host.readOnly ? readOnly(session) : session)
    }
  }

  get host(): Host { return this.#host }

  /** The connections used for browsing: one, or one that runs everything in parallel. */
  get pool(): SessionPool { return this.#pool ??= this.createPool(1) }

  /** Further connections with the same login. */
  createPool(size: number, transcript?: TranscriptListener): SessionPool {
    const { preferences, log } = this.#context
    return createSessionPool({ host: this.#host, descriptor: this.descriptor, factory: this.#factory, size, preferences, log, ...(transcript && { context: { transcript } }) })
  }

  /** Opens new connections with changed settings. */
  async reconnect(host: Host): Promise<void> {
    this.#host = host
    const pool = this.#pool
    this.#pool = undefined
    this.cache.clear()
    await pool?.close()
  }

  /** Access for one task. */
  remote(task: Task): Remote {
    return {
      signal: task.signal, parallel: this.concurrent ? Math.max(1, this.options.getNumber('queue.connections.limit', 5)) : 1, temp: this.#context.paths.temp,
      status: text => task.status(text),
      use: (fn, o) => this.pool.use(session => { task.running(); return fn(session) }, { ...o, signal: task.signal }),
    }
  }

  /** Whether `e` means that nobody will get in again without the user. */
  isRefused(e: unknown): boolean { return this.#refused !== undefined && toBackendError(e).code === this.#refused.code }

  /** CloudFront in front of this server. */
  cdn(): Promise<CdnProvider> {
    this.#cdn ??= this.#sessions.context(this.#host, this.descriptor).then(context => createCustomOriginCdn({ host: this.#host, descriptor: this.descriptor, context }))
    return this.#cdn
  }
  /** Links of a distribution that has been read before. */
  async cdnUrls(file: PathRef) { return this.#cdn ? (await this.#cdn).urls(file) : [] }

  retain(holder: unknown): void { this.#holders.add(holder) }
  /** Closes everything when nobody needs the connection anymore. */
  async release(holder: unknown): Promise<void> {
    if (this.#holders.delete(holder) && !this.#holders.size) await this.close()
  }
  get inUse(): boolean { return this.#holders.size > 0 }

  async close(): Promise<void> {
    this.#holders.clear()
    this.#open.abort()
    const pool = this.#pool
    this.#pool = undefined
    await pool?.close()
    await this.#cdn?.then(c => c.close(), () => undefined)
    this.vaults.service.lockAll()
  }
}
