import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SerializedError, TransferQueue, TransferRequest, TransferSnapshot, TransferState } from '../contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../errors.ts'
import { basename } from '../util/paths.ts'
import { Connections } from './connections.ts'
import type { Decisions } from './execute.ts'
import { execute } from './execute.ts'
import { JsonFile } from './files.ts'
import { Journal } from './journal.ts'
import { removeLeftovers } from './leftovers.ts'
import type { TransferDeps } from './model.ts'
import { Progress } from './progress.ts'
import { Slots } from './slots.ts'
import { Targets } from './targets.ts'
import { Bandwidth } from './throttle.ts'
import { LocalNames } from './walk.ts'

const TICK = 250
/** Ticks between two saves of a running transfer. */
const SAVE = 8
/** Time to clean up on the server after a transfer was removed, in milliseconds. */
const CLEANING = 60_000
const DAY = 86_400_000

/** Contents of `<transfers>/<id>.json`. */
interface TransferRecord {
  version: 1
  id: string
  name: string
  request: TransferRequest
  state: TransferState
  message?: string
  error?: SerializedError
  transferred: number
  size?: number
  files: TransferSnapshot['files']
  createdAt: number
  finishedAt?: number
  decisions: Decisions
  /** Files that were being transferred, with their targets. */
  pending: [string, string][]
  /** Files in `<transfers>/uploads` that belong to this transfer. */
  uploads: string[]
}

const isFinal = (state: TransferState) => state === 'complete' || state === 'failed' || state === 'stopped'
const COMPLETE = { download: 'Download complete', upload: 'Upload complete', sync: 'Synchronization complete', copy: 'Copy complete' }

interface Environment {
  deps: TransferDeps
  connections: Connections
  slots: Slots
  targets: Targets
  changed(transfer: Transfer): void
}

class Transfer {
  readonly record: TransferRecord
  readonly #environment: Environment
  readonly #file: JsonFile<TransferRecord>
  readonly #journal: string
  readonly #bandwidth = new Bandwidth()
  #progress: Progress | undefined
  #pending: Map<string, string>
  readonly #uploads: Set<string>
  #controller = new AbortController()
  #running: Promise<TransferSnapshot> | undefined

  constructor(record: TransferRecord, environment: Environment) {
    const { deps } = environment
    this.record = record
    this.#environment = environment
    this.#pending = new Map(record.pending)
    this.#uploads = new Set(record.uploads)
    this.#file = new JsonFile(join(deps.paths.transfers, record.id + '.json'), deps.log)
    this.#journal = deps.persistent === false ? join(deps.paths.temp, `uploadduck-transfer-${record.id}.journal`) : join(deps.paths.transfers, record.id + '.journal')
    this.limit()
  }

  get active(): boolean { return !isFinal(this.record.state) }

  snapshot(): TransferSnapshot {
    const { request, decisions, id, name, state, message, error, createdAt, finishedAt } = this.record
    this.#count()
    const { transferred, size, files } = this.record
    const speed = this.active && this.#progress ? Math.round(this.#progress.meter.rate()) : 0
    const remaining = speed ? this.#progress?.remaining(speed) : undefined, currentFile = this.active ? this.#progress?.current : undefined
    const exists = decisions.action ?? request.exists, sync = decisions.sync ?? request.sync
    return {
      ...request, ...(exists && { exists }), ...(sync && { sync }), id, name, state, transferred, files: { ...files }, speed, createdAt,
      ...(message !== undefined && { message }), ...(error && { error }), ...(size !== undefined && { size }), ...(remaining !== undefined && { remaining }),
      ...(currentFile !== undefined && { currentFile }), ...(finishedAt !== undefined && { finishedAt }),
    }
  }

  /** Applies the bandwidth limit of the transfer or the preferences. */
  limit(): void {
    const { preferences } = this.#environment.deps
    this.#bandwidth.set(this.record.request.bandwidth, { down: preferences.getNumber('queue.download.bandwidth.bytes', -1), up: preferences.getNumber('queue.upload.bandwidth.bytes', -1) })
  }

  save(): Promise<void> {
    if (this.#environment.deps.persistent === false) return Promise.resolve()
    return this.#file.save(() => { this.#count(); Object.assign(this.record, { pending: [...this.#pending], uploads: [...this.#uploads] }); return this.record })
  }

  /** Final state of the current or last run. */
  wait(): Promise<TransferSnapshot> { return this.#running ?? Promise.resolve(this.snapshot()) }

  start(mode: 'new' | 'resume' | 'reload'): void {
    const { record } = this, sync = record.request.kind === 'sync', complete = record.state === 'complete'
    if (mode === 'reload' || (sync && complete)) record.decisions = { excluded: [], stamp: Date.now() }
    else if (complete) record.decisions.action = 'resume'
    // A synchronisation compares both sides again, and a finished transfer has to look at what is there now.
    const keep = mode === 'resume' && !sync && !complete
    if (!keep) this.#pending = new Map()
    delete record.error; delete record.finishedAt; delete record.size
    this.#progress = new Progress()
    this.#controller = new AbortController()
    this.limit()
    this.#enter('queued', this.#environment.slots.full ? 'Maximum allowed connections exceeded. Waiting…' : 'Preparing {0}')
    const running = this.#run(keep, mode === 'reload').finally(() => { if (this.#running === running) this.#running = undefined })
    this.#running = running
  }

  async stop(): Promise<void> {
    this.#controller.abort()
    await this.#running
  }

  get uploads(): ReadonlySet<string> { return this.#uploads }

  /** Deletes the list entry and the journal, but no file of the user. */
  async discard(): Promise<void> {
    await this.#file.remove()
    await this.closeJournal()
  }

  async closeJournal(): Promise<void> { await rm(this.#journal, { force: true }).catch(() => undefined) }

  #count(): void {
    if (!this.#progress) return
    const { transferred, size, listed, files } = this.#progress
    Object.assign(this.record, { transferred, files })
    if (listed) this.record.size = size; else delete this.record.size
  }

  #enter(state: TransferState, message: string): void {
    this.record.state = state
    this.record.message = message
    void this.save()
    this.#environment.changed(this)
  }

  async #run(keep: boolean, reload: boolean): Promise<TransferSnapshot> {
    const { record } = this, { deps, connections, slots, targets } = this.#environment
    const controller = this.#controller, { signal } = controller, progress = this.#progress!
    // Nobody should wait for bandwidth to find out that the transfer was stopped.
    signal.addEventListener('abort', () => this.#bandwidth.close(), { once: true })
    let failure: unknown, firstFailure: BackendError | undefined
    let ticks = 0
    const timer = setInterval(() => {
      if (record.state === 'queued') return
      if (++ticks % SAVE === 0) void this.save()
      this.#environment.changed(this)
    }, TICK)
    try {
      await slots.use(signal, async () => {
        const journal = new Journal(this.#journal, deps.log)
        await journal.open(keep)
        await execute({
          id: record.id, request: record.request, connections, signal, progress, throttle: this.#bandwidth, journal, pending: this.#pending, uploads: this.#uploads, targets, decisions: record.decisions, reload,
          deps: { ...deps, prompter: {
            exists: (t, items) => deps.prompter.exists(t, items),
            sync: (t, describe) => deps.prompter.sync(t, describe),
            failed: async (t, file, error) => {
              firstFailure ??= error
              // Without other files there is nothing to decide.
              return progress.listed && progress.files.total <= 1 ? 'cancel' : deps.prompter.failed(t, file, error)
            },
          } },
          snapshot: () => this.snapshot(),
          enter: (state, message) => this.#enter(state, message),
          message: text => { record.message = text },
          report: error => { firstFailure ??= error },
          save: () => this.save(),
          fail: error => { failure ??= error; controller.abort() },
        })
      })
      failure = progress.files.failed ? firstFailure ?? new BackendError('unknown', 'Some files could not be transferred') : undefined
    } catch (e) { failure ??= e } finally { clearInterval(timer) }
    const error = failure === undefined ? undefined : toBackendError(failure)
    record.finishedAt = Date.now()
    if (error && !isCanceled(error)) record.error = error.toJSON()
    const state = !error ? 'complete' : isCanceled(error) ? 'stopped' : 'failed'
    this.#enter(state, { complete: progress.unresolved ? 'Some files still differ and could not be synchronized' : progress.identical ? 'Skipped files whose source and target are the same' : 'Transfer complete', stopped: 'Transfer canceled', failed: 'Transfer incomplete' }[state])
    await this.save()
    if (state !== 'stopped') deps.notify?.(state === 'complete' ? COMPLETE[record.request.kind] : 'Transfer incomplete', record.name, { transferId: record.id })
    return this.snapshot()
  }
}

function nameOf({ roots, host }: TransferRequest): string {
  const names = roots.slice(0, 3).map(r => r.remote.path === '/' ? host.nickname || host.hostname : basename(r.remote.path))
  return names.join(', ') + (roots.length > 3 ? ', …' : '')
}

/** Checks a request and fills in the local paths of downloads. */
function complete(request: TransferRequest, deps: TransferDeps): TransferRequest {
  const copy = structuredClone(request)
  const invalid = (message: string) => new BackendError('invalid-argument', message)
  if (!copy.roots.length) throw invalid('Nothing to transfer')
  const folder = copy.host.downloadFolder || deps.preferences.getString('queue.download.folder', '') || deps.paths.downloads
  const names = new LocalNames()
  for (const root of copy.roots) {
    if (copy.kind === 'copy' && !root.target) throw invalid('The target of the copy is missing')
    if (copy.kind === 'download') root.local ??= join(folder.replace(/^~(?=$|[/\\])/, homedir()), names.choose(root.remote.path === '/' ? copy.host.nickname || copy.host.hostname : basename(root.remote.path)))
    if (copy.kind !== 'copy' && !root.local) throw invalid('The local path is missing')
  }
  return copy
}

/** Fills in what another version of the program did not write. Undefined for a record that cannot be used. */
function checked(record: TransferRecord | undefined): TransferRecord | undefined {
  if (record?.version !== 1) return undefined
  const { request, decisions, files } = record, strings = (value: unknown) => Array.isArray(value) ? value.filter(v => typeof v === 'string') : []
  if (typeof request?.host?.hostname !== 'string' || !Array.isArray(request.roots) || !request.roots.length || !request.roots.every(r => typeof r?.remote?.path === 'string')) return undefined
  return {
    ...record, transferred: Number(record.transferred) || 0,
    files: { done: files?.done || 0, failed: files?.failed || 0, skipped: files?.skipped || 0, total: files?.total || 0 },
    decisions: { ...(typeof decisions === 'object' && decisions), excluded: strings(decisions?.excluded), stamp: Number(decisions?.stamp) || Date.now() },
    pending: Array.isArray(record.pending) ? record.pending.filter(p => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string') : [], uploads: strings(record.uploads),
  }
}

async function prune(folder: string, pattern: RegExp, age: number, isNeeded: (name: string) => boolean = () => false): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    if (!pattern.test(name) || isNeeded(name)) continue
    const path = join(folder, name), info = await stat(path).catch(() => undefined)
    if (info && Date.now() - info.mtimeMs > age) await rm(path, { force: true }).catch(() => undefined)
  }
}

export function createTransferQueue(deps: TransferDeps): TransferQueue {
  const { preferences, paths, log } = deps
  const transfers = new Map<string, Transfer>()
  const listeners = new Set<Parameters<TransferQueue['onChange']>[0]>()
  const slots = new Slots(Math.max(1, preferences.getNumber('queue.maxtransfers', 5)))
  const notify = (snapshot: TransferSnapshot | undefined, removed?: string) => {
    for (const listener of [...listeners]) try { listener(snapshot, removed) } catch (e) { log.error('Transfer listener failed', { error: String(e) }) }
  }
  const environment: Environment = { deps, slots, targets: new Targets(), connections: new Connections(deps), changed: transfer => { if (transfers.has(transfer.record.id)) notify(transfer.snapshot()) } }
  const find = (id: string) => {
    const transfer = transfers.get(id)
    if (!transfer) throw new BackendError('invalid-argument', 'No such transfer')
    return transfer
  }
  const unsubscribe = preferences.onChange(key => {
    if (key === 'queue.maxtransfers') slots.limit = Math.max(1, preferences.getNumber(key, 5))
    if (key.endsWith('.bandwidth.bytes')) for (const transfer of transfers.values()) transfer.limit()
  })
  const closing = new AbortController(), cleaning = new Set<Promise<void>>()
  const remove = async (ids: string[]) => {
    for (const id of ids) {
      const transfer = transfers.get(id)
      if (!transfer) continue
      await transfer.stop()
      transfers.delete(id)
      await transfer.discard()
      // Another transfer of the same file may go on with the upload.
      const names = [...transfer.uploads].filter(name => ![...transfers.values()].some(t => t.uploads.has(name)))
      if (names.length) {
        // Connections of its own: nobody is asked for a password here, and a transfer that starts meanwhile must be able to ask.
        const cleaned = removeLeftovers(deps, new Connections(deps), transfer.snapshot(), names, AbortSignal.any([closing.signal, AbortSignal.timeout(CLEANING)])).finally(() => cleaning.delete(cleaned))
        cleaning.add(cleaned)
      }
      notify(undefined, id)
    }
  }
  const start = (transfer: Transfer, mode: 'new' | 'resume' | 'reload') => {
    transfer.start(mode)
    void transfer.wait().then(({ id, state }) => state === 'complete' && preferences.getBoolean('queue.removeItemWhenComplete', false) ? remove([id]) : undefined)
      .catch(e => log.error('Transfer failed unexpectedly', { error: String(e) }))
  }

  return {
    list: () => [...transfers.values()].map(t => t.snapshot()).sort((a, b) => a.createdAt - b.createdAt),
    async add(request) {
      const completed = complete(request, deps)
      const transfer = new Transfer({
        version: 1, id: randomUUID(), name: nameOf(completed), request: completed, state: 'queued', transferred: 0,
        files: { done: 0, failed: 0, skipped: 0, total: 0 }, createdAt: Date.now(), decisions: { excluded: [], stamp: Date.now() }, pending: [], uploads: [],
      }, environment)
      await mkdir(paths.transfers, { recursive: true })
      await mkdir(paths.temp, { recursive: true })
      transfers.set(transfer.record.id, transfer)
      start(transfer, 'new')
      return transfer.snapshot()
    },
    async restart(id, mode) {
      const transfer = find(id)
      if (transfer.active) {
        if (mode === 'resume') return
        await transfer.stop()
      }
      start(transfer, mode)
    },
    stop: async id => find(id).stop(),
    async stopAll() { await Promise.all([...transfers.values()].map(t => t.stop())) },
    remove,
    removeCompleted: () => remove([...transfers.values()].filter(t => t.record.state === 'complete').map(t => t.record.id)),
    setBandwidth(id, bytesPerSecond) {
      const transfer = find(id)
      if (bytesPerSecond === undefined) delete transfer.record.request.bandwidth; else transfer.record.request.bandwidth = bytesPerSecond
      transfer.limit()
      void transfer.save()
      environment.changed(transfer)
    },
    setMaxTransfers(n) {
      slots.limit = Math.max(1, Math.floor(n))
      preferences.set('queue.maxtransfers', String(slots.limit)).catch(e => log.warn('Cannot save the limit of transfers', { error: String(e) }))
    },
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    wait: async id => find(id).wait(),
    async load() {
      if (deps.persistent === false) return
      for (const name of await readdir(paths.transfers).catch(() => [])) {
        const id = /^([\w-]+)\.json$/.exec(name)?.[1]
        if (!id || transfers.has(id)) continue
        const record = checked(await new JsonFile<TransferRecord>(join(paths.transfers, name), log).read())
        if (record?.id !== id) { log.warn('Ignored an unreadable transfer', { file: name }); continue }
        // The program ended while the transfer was running.
        if (!isFinal(record.state)) Object.assign(record, { state: 'stopped', message: 'Transfer incomplete' })
        const transfer = new Transfer(record, environment)
        transfers.set(id, transfer)
        // Copies of files, perhaps from a vault, that a crash has left behind.
        await prune(paths.temp, new RegExp(`^uploadduck-copy-${id}-`), -1)
        notify(transfer.snapshot())
      }
      await prune(join(paths.transfers, 'uploads'), /\.json(\.[\w-]+)?$/, 30 * DAY, name => [...transfers.values()].some(t => t.uploads.has(name)))
      await prune(paths.temp, /^uploadduck-(transfer|copy)-/, 7 * DAY)
    },
    async close() {
      unsubscribe()
      closing.abort()
      await Promise.all([...[...transfers.values()].map(t => t.stop()), ...cleaning])
      if (deps.persistent === false) await Promise.all([...transfers.values()].map(t => t.closeJournal()))
      listeners.clear()
    },
  }
}
