import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { BackendError, toBackendError } from '../core/errors.ts'
import type { ActivityInfo, BrowserId } from '../shared/api.ts'
import type { Hub } from './hub.ts'

/** A request about files in a vault that is being carried out. `check` throws when their paths have got another meaning. */
export interface VaultRequest { check: (paths?: string[]) => void; signal: AbortSignal }
export const vaultRequest = new AsyncLocalStorage<VaultRequest>()

/** A running background task as seen by its implementation. */
export interface Task {
  readonly signal: AbortSignal
  /** The task got a connection and is not waiting anymore. */
  running(): void
  status(text: string): void
}

/** Tasks may report every single file; windows get at most one update in this time. */
const STATUS_MS = 100

/** Background tasks shown in the activity window and in the status line of their browser. */
export class Activities {
  readonly #hub: Hub
  readonly #onCancel: (browser: BrowserId) => void
  readonly #running = new Map<string, { info: ActivityInfo; controller: AbortController }>()

  /** `onCancel` is called for the browser of a task that is cancelled. */
  constructor(hub: Hub, onCancel: (browser: BrowserId) => void) { this.#hub = hub; this.#onCancel = onCancel }

  async run<T>(browser: BrowserId | undefined, title: string, fn: (task: Task) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const info: ActivityInfo = { id: randomUUID(), title, state: 'waiting', startedAt: Date.now(), ...(browser !== undefined && { browserId: browser }) }
    const controller = new AbortController()
    const onAbort = () => controller.abort(), signals = [signal, vaultRequest.getStore()?.signal].filter(s => s !== undefined)
    for (const s of signals) if (s.aborted) onAbort(); else s.addEventListener('abort', onAbort, { once: true })
    this.#running.set(info.id, { info, controller })
    const changed = () => {
      if (!this.#running.has(info.id)) return
      this.#hub.emit('activity.changed', { ...info })
      if (browser !== undefined) this.#hub.emitTo(browser, 'browser.message', { browser, message: info.status ?? info.title, busy: true })
    }
    changed()
    let timer: NodeJS.Timeout | undefined
    try {
      return await fn({
        signal: controller.signal,
        running() { if (info.state !== 'running') { info.state = 'running'; changed() } },
        status(text) {
          info.status = text
          timer ??= setTimeout(() => { timer = undefined; changed() }, STATUS_MS)
        },
      })
    } catch (e) {
      throw controller.signal.aborted ? new BackendError('canceled') : toBackendError(e)
    } finally {
      for (const s of signals) s.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      this.#running.delete(info.id)
      this.#hub.emit('activity.removed', { id: info.id })
      if (browser !== undefined) {
        const next = [...this.#running.values()].findLast(a => a.info.browserId === browser)?.info
        this.#hub.emitTo(browser, 'browser.message', { browser, message: next ? next.status ?? next.title : '', busy: next !== undefined })
      }
    }
  }

  list(): ActivityInfo[] { return [...this.#running.values()].map(a => ({ ...a.info })) }
  cancel(id: string): void {
    const activity = this.#running.get(id)
    activity?.controller.abort()
    if (activity?.info.browserId !== undefined) this.#onCancel(activity.info.browserId)
  }
  cancelAll(browser?: BrowserId): void {
    for (const a of this.#running.values()) if (browser === undefined || a.info.browserId === browser) a.controller.abort()
    if (browser !== undefined) this.#onCancel(browser)
  }
}
