import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Prompts } from '../core/auth/prompts.ts'
import type { Host, SessionPool, TransferPrompter, TransferQueue, TransferRequest, TransferSnapshot } from '../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../core/errors.ts'
import { createTransferQueue } from '../core/transfer/index.ts'
import { sanitizeLocalName } from '../core/transfer/names.ts'
import { basename, dirname, isDescendant, isFolder } from '../core/util/paths.ts'
import type { BrowserId } from '../shared/api.ts'
import type { Browsers } from './browsers.ts'
import type { Connection } from './connection.ts'
import { sameServer } from './context.ts'
import type { EngineContext } from './context.ts'
import { asStored, crossVaults, whileOpen } from './vaults.ts'

/** Remembers in the transfer which vaults its files are in, so that it can be started again later. */
const VAULTS = 'cryptomator.vaults'
/** Vaults are transferred as they are stored, even when they are unlocked. */
const STORED = 'cryptomator.stored'
const PROGRESS_MS = 250
const QUEUED_MS = 1000
const FINAL = new Set<TransferSnapshot['state']>(['complete', 'failed', 'stopped'])

const vaultsOf = (host: Host) => JSON.parse(host.custom?.[VAULTS] ?? '[]') as string[]
const isStored = (host: Host) => host.custom?.[STORED] !== undefined
/** Unlocked vaults that have to do with `paths`. */
const openVaults = (connection: Connection | undefined, paths: string[]) => connection ? [...new Set([...connection.vaults.containing(paths), ...connection.vaults.within(paths)])] : []
const hasOpen = (connection: Connection, vaults: string[]) => vaults.every(v => connection.vaults.service.find(v) !== undefined)
/** The bookmark without the marks of a transfer. */
function unmarked(host: Host): Host {
  const { [VAULTS]: _, [STORED]: __, ...custom } = host.custom ?? {}
  const { custom: ___, ...rest } = host
  return Object.keys(custom).length ? { ...rest, custom } : rest
}

/** Connects the transfer queue with windows, browser connections and the desktop. */
export class Transfers {
  readonly queue: TransferQueue
  readonly #context: EngineContext
  readonly #browsers: Browsers
  readonly #resumable = new Map<string, boolean>()
  /** Windows whose own connection is used for a transfer; its questions belong there. */
  readonly #owners = new Map<string, BrowserId>()
  readonly #states = new Map<string, TransferSnapshot['state']>()
  readonly #snapshots = new Map<string, TransferSnapshot>()
  readonly #timers = new Set<NodeJS.Timeout>()
  /** Connections with a pool for transfers. */
  readonly #connections = new Map<object, Connection>()
  /** End of the current run of a transfer, which withdraws its questions. */
  readonly #runs = new Map<string, AbortController>()
  #progress: NodeJS.Timeout | undefined

  constructor(context: EngineContext, browsers: Browsers) {
    this.#context = context
    this.#browsers = browsers
    browsers.vaultHeld = (connection, vault) => this.#holds(connection, vault)
    const { preferences, paths, log, versioning, hub, platform } = context
    this.queue = createTransferQueue({
      preferences, paths, log, versioning, prompter: this.#prompter(), pool: (host, transfer) => this.#pool(host, transfer),
      resumeSupported: protocol => this.#resumable.get(protocol) ?? false,
      ...(platform.trash && { trash: path => platform.trash!(path) }),
    })
    this.queue.onChange((snapshot, removed) => {
      if (removed !== undefined) {
        this.#endRun(removed)
        this.#states.delete(removed); this.#snapshots.delete(removed); this.#owners.delete(removed)
        hub.emit('transfer.removed', { id: removed })
      } else if (snapshot) {
        hub.emit('transfer.changed', snapshot)
        this.#observe(snapshot)
      }
      this.#showProgress()
    })
  }

  /** Completes a request and starts it. */
  async add(request: TransferRequest, browser?: BrowserId): Promise<TransferSnapshot> {
    const { preferences, paths: { downloads } } = this.#context
    if (!request.roots.length) throw new BackendError('invalid-argument', 'Nothing to transfer')
    const folder = request.host.downloadFolder || preferences.getString('queue.download.folder', '') || downloads
    const paths = request.roots.map(r => r.remote.path), targets = request.roots.flatMap(r => r.target ? [r.target.path] : [])
    const source = this.#view(request.host, paths, browser), target = request.kind === 'copy' ? this.#view(request.targetHost ?? request.host, targets, browser) : undefined
    const stored = await this.#isStored(request, source, target, browser)
    const marked = (host: Host, view: Connection | undefined, wanted: string[]): Host => {
      const plain = unmarked(host), vaults = openVaults(view, wanted)
      const mark: Record<string, string> | undefined = stored && sameServer(host, request.host) ? { [STORED]: 'true' } : vaults.length ? { [VAULTS]: JSON.stringify(vaults) } : undefined
      return mark ? { ...plain, custom: { ...plain.custom, ...mark } } : plain
    }
    const prepared: TransferRequest = {
      ...request,
      // On one server, both ends of a copy have to see the vaults alike.
      host: marked(request.host, source, request.kind === 'copy' && !request.targetHost ? [...paths, ...targets] : paths),
      ...(request.targetHost && { targetHost: marked(request.targetHost, target, targets) }),
      roots: request.roots.map(r => request.kind === 'download' && !r.local ? { ...r, local: join(folder, sanitizeLocalName(basename(r.remote.path) === '/' ? request.host.nickname || request.host.hostname : basename(r.remote.path))) } : r),
    }
    await this.#unlock(prepared)
    const snapshot = await this.queue.add(prepared)
    if (browser !== undefined && this.#mode(prepared.host) === 'browser') this.#owners.set(snapshot.id, browser)
    return snapshot
  }

  async restart(id: string, mode: 'resume' | 'reload'): Promise<void> {
    const snapshot = this.queue.list().find(t => t.id === id)
    if (snapshot) await this.#unlock(snapshot)
    await this.queue.restart(id, mode)
  }

  #mode(host: Host): 'browser' | 'single' | 'multiple' {
    const mode = host.transferMode ?? this.#context.preferences.getString('queue.transfer.type', 'multiple')
    return mode === 'browser' || mode === 'single' ? mode : 'multiple'
  }

  /** Windows at the same server can have unlocked different vaults. What the asking one shows counts, else what any of them has open. */
  #view(host: Host, paths: string[], browser: BrowserId | undefined): Connection | undefined {
    const open = this.#browsers.to(host), own = browser === undefined ? undefined : this.#browsers.find(browser)?.connection
    return open.find(c => c === own) ?? open.find(c => openVaults(c, paths).length) ?? open[0]
  }

  /**
   * Whether a transfer reads vaults as they are stored, even when they are unlocked: the user wants the copy to stay encrypted,
   * or the vault is open in another window only.
   */
  async #isStored(request: TransferRequest, source: Connection | undefined, target: Connection | undefined, browser: BrowserId | undefined): Promise<boolean> {
    if (!source || (request.kind !== 'copy' && request.kind !== 'download')) return false
    const paths = request.roots.map(r => r.remote.path)
    if (!openVaults(source, paths).length) return this.#browsers.to(request.host).some(c => openVaults(c, paths).length > 0)
    if (request.kind === 'download') return false
    const items = request.roots.flatMap(r => r.target ? [{ source: r.remote, target: r.target }] : [])
    const stored = await crossVaults(items, source.vaults, target?.vaults, { prompts: this.#context.prompts.for(browser) })
    if (!items.some(i => stored.has(i) && source.vaults.within([i.source.path]).length)) return false
    if (stored.size !== items.length) throw new BackendError('unsupported', 'Copy whole vaults and files from inside of a vault one after the other')
    return true
  }
  /** Whether an unfinished transfer handles the encrypted files of `vault` on this connection. */
  #holds(connection: Connection, vault: string): boolean {
    const sharing = [...this.#connections.values()].includes(connection)
    return [...this.#snapshots.values()].some(t => !FINAL.has(t.state) && !isStored(t.host) && sameServer(t.host, connection.host) && !vaultsOf(t.host).includes(vault)
      && (sharing || this.#connection(t.host) === connection) && t.roots.some(r => r.remote.path === vault || isDescendant(vault, r.remote.path)))
  }

  /** The connection a transfer with these vaults is going to use, if there is one already. */
  #connection(host: Host): Connection | undefined {
    const open = this.#browsers.to(host)
    return open.find(c => hasOpen(c, vaultsOf(host))) ?? open[0]
  }

  /** Transfers share pools, therefore vaults are opened before a transfer joins connections that already exist. */
  async #unlock(request: TransferRequest): Promise<void> {
    for (const host of [request.host, request.targetHost]) {
      const connection = host && this.#connection(host)
      if (connection) await this.#openVaults(connection, host)
    }
  }
  async #openVaults(connection: Connection, host: Host, signal?: AbortSignal): Promise<void> {
    for (const path of vaultsOf(host)) {
      if (connection.vaults.service.find(path)) continue
      const open = await this.#context.activities.run(undefined, `Unlocking vault ${basename(path)}`, task => connection.vaults.unlock(connection.remote(task), { path, type: 'directory' }, connection.prompts), signal)
      if (!open) throw new BackendError('canceled')
    }
  }

  async #pool(host: Host, transfer: TransferSnapshot): Promise<SessionPool> {
    const { hub, preferences } = this.#context
    if (!this.#resumable.has(host.protocol)) this.#resumable.set(host.protocol, (await this.#context.profiles.module(host.protocol)).resumeUpload)
    const connection = this.#browsers.shared(unmarked(host), c => hasOpen(c, vaultsOf(host)))
    const holder = {}
    connection.retain(holder)
    this.#connections.set(holder, connection)
    const release = () => { this.#connections.delete(holder); return this.#browsers.release(connection, holder) }
    try {
      // A removed transfer has no run anymore; what it has left on the server is being cleaned up.
      await this.#openVaults(connection, host, this.#snapshots.has(transfer.id) ? this.#run(transfer) : undefined)
      const mode = this.#mode(host)
      const vaults = vaultsOf(host)
      const check = () => {
        const closed = vaults.find(v => !connection.vaults.service.find(v))
        if (closed !== undefined) throw new BackendError('vault-failure', `The vault ${basename(closed)} is not open anymore`, { path: closed })
      }
      const guarded = (use: SessionPool['use']): SessionPool['use'] => isStored(host) ? asStored(connection.vaults.service, use) : vaults.length ? (fn, o) => use(s => fn(whileOpen(s, check)), o) : use
      if (mode === 'browser' && this.#browsers.all().some(b => b.connection === connection)) {
        const { pool } = connection
        return { host: pool.host, descriptor: pool.descriptor, size: pool.size, use: guarded((fn, o) => connection.pool.use(fn, o)), close: release }
      }
      const pool = connection.createPool(mode === 'multiple' ? Math.max(1, preferences.getNumber('queue.connections.limit', 5)) : 1, (kind, line) => hub.emit('log', { kind, line }))
      return { host: pool.host, descriptor: pool.descriptor, size: pool.size, use: guarded(pool.use), close: async () => { await pool.close(); await release() } }
    } catch (e) {
      this.#context.log.debug('No connection for a transfer', { id: transfer.id, reason: toBackendError(e).message })
      await release()
      throw e
    }
  }

  #run(transfer: TransferSnapshot): AbortSignal {
    let controller = this.#runs.get(transfer.id)
    if (!controller) this.#runs.set(transfer.id, controller = new AbortController())
    return controller.signal
  }
  #endRun(id: string): void {
    this.#runs.get(id)?.abort()
    this.#runs.delete(id)
  }

  #prompter(): TransferPrompter {
    const ask = <T>(transfer: TransferSnapshot, question: (prompts: Prompts) => Promise<T>, withdrawn: T): Promise<T> =>
      question(this.#context.prompts.for(this.#owners.get(transfer.id), this.#run(transfer))).catch((e: unknown) => { if (isCanceled(e)) return withdrawn; throw e })
    return {
      exists: (transfer, items) => ask(transfer, p => p.ask({ kind: 'exists', transfer, items }), { action: 'cancel', excluded: [] }),
      sync: (transfer, describe) => ask(transfer, p => p.ask({ kind: 'sync', transfer, items: { download: describe('download'), upload: describe('upload'), mirror: describe('mirror') } }), { action: 'cancel', excluded: [] }),
      failed: (transfer, file, error) => ask(transfer, p => p.ask({ kind: 'transfer-error', transfer, file, error: error.toJSON() }), 'cancel'),
    }
  }

  #observe(snapshot: TransferSnapshot): void {
    const before = this.#states.get(snapshot.id)
    this.#states.set(snapshot.id, snapshot.state)
    this.#snapshots.set(snapshot.id, snapshot)
    if (before === snapshot.state) return
    if (FINAL.has(snapshot.state)) this.#endRun(snapshot.id)
    if (snapshot.state === 'queued') {
      const timer = setTimeout(() => {
        this.#timers.delete(timer)
        if (this.#states.get(snapshot.id) === 'queued') this.#context.platform.notify('Transfer queued', snapshot.name, { transferId: snapshot.id })
      }, QUEUED_MS)
      this.#timers.add(timer)
    }
    // Transfers of the last run are reported once with their final state.
    if (FINAL.has(snapshot.state) && before !== undefined && !FINAL.has(before)) this.#finished(snapshot)
  }

  #finished(t: TransferSnapshot): void {
    const { platform, preferences, log } = this.#context
    if (t.kind !== 'download' && t.files.done > 0) {
      const targets = t.kind === 'copy' ? t.roots.flatMap(r => r.target ? [r.target] : []) : t.roots.map(r => r.remote)
      const host = t.kind === 'copy' ? t.targetHost ?? t.host : t.host
      if (t.kind === 'sync') this.#browsers.changed(host, { folders: targets.map(r => r.path), trees: targets.map(r => r.path) })
      else this.#browsers.changed(host, { folders: targets.map(r => dirname(r.path)), trees: targets.filter(isFolder).map(r => r.path), select: targets.map(r => r.path) })
    }
    const o = { transferId: t.id }
    if (t.state === 'complete') {
      platform.notify('Transfer complete', t.name, o)
      if (t.kind === 'download' && preferences.getBoolean('queue.download.complete.open', false)) {
        for (const root of t.roots) if (root.local) platform.openExternal(pathToFileURL(root.local).href).catch((e: unknown) => log.warn('Cannot open a download', { reason: toBackendError(e).message }))
      }
    } else if (t.state === 'failed') {
      const title = t.files.done ? 'Transfer incomplete' : t.kind === 'download' ? 'Download failed' : t.kind === 'upload' ? 'Upload failed' : 'Transfer incomplete'
      platform.notify(title, t.error ? `${t.name}: ${t.error.message}` : t.name, o)
    }
  }

  /** Overall progress for the task bar; without a fraction while a size is unknown. */
  #showProgress(): void {
    this.#progress ??= setTimeout(() => {
      this.#progress = undefined
      const active = [...this.#snapshots.values()].filter(t => t.state === 'running' || t.state === 'preparing' || t.state === 'prompt')
      const size = active.reduce((n, t) => n + (t.size ?? NaN), 0)
      const done = active.reduce((n, t) => n + t.transferred, 0)
      this.#context.platform.setProgress(active.length && size > 0 ? Math.min(1, done / size) : undefined, active.length)
    }, PROGRESS_MS)
  }

  async close(): Promise<void> {
    for (const timer of this.#timers) clearTimeout(timer)
    await this.queue.close()
    clearTimeout(this.#progress)
  }
}