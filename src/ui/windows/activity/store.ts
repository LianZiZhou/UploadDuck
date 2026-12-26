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
  let loading = true
  let published: ActivityInfo[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const publish = () => {
    timer = undefined
    published = sortActivities(items.values())
    for (const l of [...listeners]) l()
  }
  const changed = () => { timer ??= setTimeout(publish, interval) }
  const off = [
    engine.on('activity.changed', a => { items.set(a.id, a); changed() }),
    engine.on('activity.removed', ({ id }) => { if (loading) gone.add(id); if (items.delete(id)) changed() }),
  ]
  engine.call('activities.list').then(list => {
    for (const a of list) if (!gone.has(a.id) && !items.has(a.id)) items.set(a.id, a)
    clearTimeout(timer)
    publish()
  }).catch(onError).finally(() => { loading = false; gone.clear() })
  return {
    list: () => published,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close() { clearTimeout(timer); listeners.clear(); for (const f of off) f() },
  }
}
