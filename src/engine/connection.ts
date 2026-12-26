import { AsyncLocalStorage } from 'node:async_hooks'
import { rm } from 'node:fs/promises'
import type { Prompts } from '../core/auth/prompts.ts'
import type {
  Credentials, Host, OptionReader, PathRef, ProtocolDescriptor, SessionFactory, SessionPool, TranscriptListener,
} from '../core/contracts/index.ts'
import type { OpenEdit } from '../core/editor/index.ts'
import { createVaultService } from '../core/cryptomator/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { hostToUrl } from '../core/host/index.ts'
import type { ScopedSessionFactory } from '../core/session/factory.ts'
import { createSessionPool } from '../core/session/pool.ts'
import { createCustomOriginCdn } from '../protocols/cdn/index.ts'
import type { CdnProvider } from '../protocols/cdn/index.ts'
import type { BrowserId } from '../shared/api.ts'
import { vaultRequest } from './activities.ts'
import type { Task } from './activities.ts'
import { ListingCache } from './cache.ts'
import { readOnly, withSystemTrash } from './capabilities.ts'
import type { EngineContext } from './context.ts'
import type { Remote } from './tree.ts'
import { noticing, VaultAccess, whileOpen } from './vaults.ts'

export interface ConnectionOptions {
  host: Host
  descriptor: ProtocolDescriptor
  browser?: BrowserId
  transcript: TranscriptListener
  credentials?: Credentials
  /** An FTP connection was switched to TLS. */
  onSecured: (host: Host) => void
  /** Whether transfers on this connection need the vault to stay locked. */
  vaultHeld: (connection: Connection, vault: string) => boolean
}

/** Of the login or operation that is running. Its questions are withdrawn when it is cancelled. */
const operation = new AsyncLocalStorage<AbortSignal>()

/** Set for work that the user has not asked for. */
const unattended = new AsyncLocalStorage<boolean>()
/** Runs something in the background that must not bother anybody: questions of connections it opens are declined at once. */
export function quietly<T>(run: () => Promise<T>): Promise<T> { return unattended.run(true, run) }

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
  /** Files open in an editor. They keep the login and the vaults, but no open connection. */
  readonly edits = new Set<OpenEdit>()
  #uploads = 0
  /** Downloaded previews by file and state, with their folder and the vaults they are from. */
  readonly previews = new Map<string, { folder: string; path: string; vaults: string[] }>()

  constructor(context: EngineContext, o: ConnectionOptions) {
    this.#context = context
    // A copy, because logins add to it what they found out.
    this.#host = structuredClone(o.host)
    this.descriptor = o.descriptor
    this.secure = o.descriptor.secure
    this.options = context.preferences.forHost(o.host, o.descriptor)
    this.vaults = new VaultAccess({
      service: createVaultService({ preferences: { ...this.options, set: context.preferences.set }, log: context.log }), secrets: context.credentials, options: this.options, log: context.log,
      account: path => hostToUrl(this.#host, o.descriptor, path), held: path => o.vaultHeld(this, path), volumesAtRoot: o.descriptor.volumesAtRoot === true,
    })
    const prompts = context.prompts.for(o.browser, this.#open.signal)
    this.prompts = { ask: async (question, signal) => {
      if (unattended.getStore()) throw new BackendError('canceled')
      return prompts.ask(question, signal ?? operation.getStore())
    } }
    this.#sessions = context.sessions.scoped({ prompts: this.prompts, transcript: o.transcript, ...(o.credentials && { initial: { host: o.host, credentials: o.credentials } }) })
    this.#factory = async (host, overrides) => {
      const { trash } = context.platform, plain = await this.#sessions(host, overrides)
      const session = trash && host.protocol === 'file' ? withSystemTrash(plain, path => trash(path)) : plain
      const connect = plain.connect.bind(plain)
      plain.connect = async signal => {
        try { await (signal ? operation.run(signal, () => connect(signal)) : connect()); this.#refused = undefined; this.secure = plain.encrypted ?? o.descriptor.secure } catch (e) {
          const err = toBackendError(e)
          // Without the user, nobody was refused.
          if (NEEDS_USER.has(err.code) && !unattended.getStore()) this.#refused = err
          throw err
        }
        if (host.protocol === 'ftp' && this.secure) o.onSecured(host)
      }
      return this.vaults.service.wrap(host.readOnly ? readOnly(session) : session)
    }
  }

  get host(): Host { return this.#host }

  /** The connections used for browsing: one, or one that runs everything in parallel. */
  get pool(): SessionPool {
    if (this.#open.signal.aborted) throw new BackendError('canceled')
    return this.#pool ??= this.createPool(1)
  }

  /** Further connections with the same login. */
  createPool(size: number, transcript?: TranscriptListener): SessionPool {
    const { preferences, log } = this.#context
    const pool = createSessionPool({ host: this.#host, descriptor: this.descriptor, factory: this.#factory, size, preferences, log, ...(transcript && { context: { transcript } }) })
    return { ...pool, use: (fn, o) => {
      const check = vaultRequest.getStore()?.check
      return pool.use(async plain => {
        check?.()
        const noted = noticing(plain, this.vaults), session = check ? whileOpen(noted, check) : noted
        return o?.signal ? operation.run(o.signal, () => fn(session)) : fn(session)
      }, o)
    } }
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
      use: async (fn, o) => this.pool.use(session => { task.running(); return fn(session) }, { ...o, signal: task.signal }),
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
  async release(holder: unknown): Promise<void> { this.#holders.delete(holder); await this.#settle() }
  /** For uploads from an editor. */
  async upload<T>(run: (pool: SessionPool) => Promise<T>): Promise<T> {
    this.#uploads++
    try { return await run(this.pool) } finally { this.#uploads--; await this.#settle() }
  }
  async #settle(): Promise<void> {
    if (this.#open.signal.aborted || this.#holders.size || this.#uploads) return
    if (!this.edits.size) return this.close()
    // The next upload logs in again, with the same credentials.
    const pool = this.#pool
    this.#pool = undefined
    await pool?.close()
  }
  get inUse(): boolean { return this.#holders.size + this.edits.size > 0 }

  /** Decrypted files must not outlive the time their vault is open. */
  async removePreviews(closed: string[]): Promise<void> {
    for (const [key, { folder, vaults }] of [...this.previews]) {
      if (!vaults.some(v => closed.includes(v))) continue
      this.previews.delete(key)
      await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
    }
  }

  async close(): Promise<void> {
    this.#holders.clear()
    this.edits.clear()
    this.#open.abort()
    const pool = this.#pool
    this.#pool = undefined
    await pool?.close()
    await this.#cdn?.then(c => c.close(), () => undefined)
    this.vaults.service.lockAll()
    await this.removePreviews([...this.previews.values()].flatMap(p => p.vaults))
  }
}
