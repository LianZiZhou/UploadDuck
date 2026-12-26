import type { ActivityInfo, DuckBridge } from '../../../shared/api.ts'

export interface ActivityStore { list(): ActivityInfo[]; subscribe(listener: () => void): () => void; close(): void }

/** Running tasks first, both groups in the order they were started. */
export function sortActivities(list: Iterable<ActivityInfo>): ActivityInfo[] {
  return [...list].sort((a, b) => Number(a.state === 'waiting') - Number(b.state === 'waiting') || a.startedAt - b.startedAt)
}

/**
 * Mirrors the engine's background tasks. Most of them are over in a few milliseconds, so changes are collected for
 * `interval` ms and short tasks never show up.
 */
export function createActivityStore(engine: Pick<DuckBridge['engine'], 'call' | 'on'>, interval = 150, onError: (e: unknown) => void = () => {}): ActivityStore {
  const items = new Map<string, ActivityInfo>()
  const listeners = new Set<() => void>()
  /** Finished before the initial list arrived, which may still contain them. */
  const gone = new Set<string>()
  let loading = false
  /** Every process of the engine has its own; answers of earlier ones do not count. */
  let round = 0
  let published: ActivityInfo[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const publish = () => {
    timer = undefined
    published = sortActivities(items.values())
    for (const l of [...listeners]) l()
  }
  const changed = () => { if (!loading) timer ??= setTimeout(publish, interval) }
  const off = [
    engine.on('activity.changed', a => { items.set(a.id, a); changed() }),
    engine.on('activity.removed', ({ id }) => { if (loading) gone.add(id); if (items.delete(id)) changed() }),
    // The application reports the crash itself.
    engine.on('engine.restarted', () => { items.clear(); load(() => {}) }),
  ]
  function load(failed: (e: unknown) => void): void {
    const mine = ++round
    loading = true
    gone.clear()
    clearTimeout(timer)
    timer = undefined
    engine.call('activities.list')
      .then(list => { if (mine === round) for (const a of list) if (!gone.has(a.id) && !items.has(a.id)) items.set(a.id, a) }, e => { if (mine === round) failed(e) })
      .finally(() => { if (mine === round) { loading = false; gone.clear(); publish() } })
  }
  load(onError)
  return {
    list: () => published,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close() { round++; clearTimeout(timer); listeners.clear(); for (const f of off) f() },
  }
}
