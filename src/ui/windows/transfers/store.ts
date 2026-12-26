import type { TransferSnapshot } from '../../../core/contracts/index.ts'
import type { DuckBridge } from '../../../shared/api.ts'

export interface TransferStore {
  /** Newest first. The array is replaced on every change, unchanged transfers keep their identity. */
  list(): TransferSnapshot[]
  loaded(): boolean
  subscribe(listener: () => void): () => void
  close(): void
}

/**
 * Mirrors the engine's queue. Running transfers report many times per second and there can be a lot of them, so
 * changes are collected and published at most every `interval` ms.
 */
export function createTransferStore(engine: Pick<DuckBridge['engine'], 'call' | 'on'>, interval = 100, onError: (e: unknown) => void = () => {}): TransferStore {
  const items = new Map<string, TransferSnapshot>()
  const listeners = new Set<() => void>()
  /** Removed before the initial list arrived, which may still contain them. */
  const gone = new Set<string>()
  let published: TransferSnapshot[] = []
  let loaded = false
  /** Every process of the engine has its own; answers of earlier ones do not count. */
  let round = 0, loading = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const publish = () => {
    timer = undefined
    published = [...items.values()].reverse()
    for (const l of [...listeners]) l()
  }
  const changed = () => { if (!loading) timer ??= setTimeout(publish, interval) }
  const off = [
    engine.on('transfer.changed', t => { if (!gone.has(t.id)) { items.set(t.id, t); changed() } }),
    engine.on('transfer.removed', ({ id }) => { gone.add(id); if (items.delete(id)) changed() }),
    // The application reports the crash itself. Transfers keep their ids, removed ones may be back.
    engine.on('engine.restarted', () => { items.clear(); gone.clear(); load(() => {}) }),
  ]
  function load(failed: (e: unknown) => void): void {
    const mine = ++round
    loading = true
    clearTimeout(timer)
    timer = undefined
    engine.call('transfers.list').then(list => { if (mine === round) merge(list) }, e => { if (mine === round) failed(e) })
      .finally(() => { if (mine === round) { loading = false; publish() } })
  }
  function merge(list: TransferSnapshot[]): void {
    // Events received meanwhile are newer than the list, but the list defines the order.
    const early = new Map(items)
    items.clear()
    for (const t of list) if (!gone.has(t.id)) items.set(t.id, early.get(t.id) ?? t)
    for (const [id, t] of early) if (!items.has(id)) items.set(id, t)
    loaded = true
  }
  load(onError)

  return {
    list: () => published,
    loaded: () => loaded,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close() { round++; clearTimeout(timer); listeners.clear(); for (const f of off) f() },
  }
}
