import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react'
import type { DuckBridge } from '../../../shared/api.ts'
import { DEFAULTS } from '../../../shared/defaults.ts'
import { AUTOMATIC } from './catalogue.ts'

export interface PrefStore {
  /** Effective value; empty string for unknown keys. */
  get(key: string): string
  /** Differs from the default. */
  modified(key: string): boolean
  keys(): string[]
  /** Applies at once and writes in the background. `undefined` restores the default. */
  set(key: string, value: string | undefined): void
  reset(keys: string[]): void
  /** Changes on every update, for `useSyncExternalStore`. */
  version(): number
  /** Changes on every reset, so that text boxes drop invalid drafts. */
  epoch(): number
  subscribe(listener: () => void): () => void
  /** Keys bound to visible controls; `Restore Defaults` acts on these. */
  bind(key: string): () => void
  bound(): string[]
  /** Text boxes register a function that saves what was typed; `flush` runs all of them before the window closes. */
  drafts: Set<() => void>
  flush(): void
  close(): void
}

export async function loadPrefStore(engine: Pick<DuckBridge['engine'], 'call' | 'on'>, onError: (e: unknown) => void): Promise<PrefStore> {
  const explicit = new Map<string, string>()
  const listeners = new Set<() => void>()
  /** Writes in flight. Their own change events must not undo what the user typed meanwhile. */
  const pending = new Map<string, { count: number; engine: string | undefined }>()
  const bindings = new Map<string, number>()
  const drafts = new Set<() => void>()
  let version = 0
  let epoch = 0
  const publish = () => { version++; for (const l of [...listeners]) l() }
  /** A page binds many keys at once; one update tells the window about all of them. */
  let announced = false
  const announce = () => {
    if (announced) return
    announced = true
    queueMicrotask(() => { announced = false; publish() })
  }
  /** Keys without a default, such as OAuth clients, are unset when their text box is cleared. */
  const normal = (key: string, value: string | undefined) => value === (DEFAULTS[key] ?? '') ? undefined : value
  const store = (key: string, value: string | undefined) => {
    if (value === undefined) explicit.delete(key); else explicit.set(key, value)
  }
  const off = engine.on('prefs.changed', ({ key, value }) => {
    const p = pending.get(key)
    if (p) { p.engine = normal(key, value); return }
    store(key, normal(key, value))
    publish()
  })
  for (const [key, value] of Object.entries(await engine.call('prefs.all'))) store(key, normal(key, value))

  const set = (key: string, value: string | undefined) => {
    const p = pending.get(key) ?? { count: 0, engine: explicit.get(key) }
    p.count++
    pending.set(key, p)
    store(key, value)
    engine.call('prefs.set', key, value).then(() => { p.engine = value }, onError).finally(() => {
      if (--p.count) return
      pending.delete(key)
      store(key, p.engine)
      publish()
    })
  }
  return {
    get: key => explicit.get(key) ?? DEFAULTS[key] ?? '',
    modified: key => explicit.has(key),
    keys: () => [...new Set([...Object.keys(DEFAULTS), ...AUTOMATIC, ...explicit.keys()])],
    set(key, value) { set(key, normal(key, value)); publish() },
    reset(keys) { for (const key of keys) if (explicit.has(key)) set(key, undefined); epoch++; publish() },
    version: () => version,
    epoch: () => epoch,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    bind(key) {
      bindings.set(key, (bindings.get(key) ?? 0) + 1)
      announce()
      return () => { const n = bindings.get(key)! - 1; if (n) bindings.set(key, n); else bindings.delete(key); announce() }
    },
    bound: () => [...bindings.keys()],
    drafts,
    flush() { for (const commit of drafts) commit() },
    close() { off(); listeners.clear() },
  }
}

export const PrefContext = createContext<PrefStore | undefined>(undefined)

const never = () => () => {}
const zero = () => 0
/** Loads the store for a window; undefined until the values arrived. */
export function useLoadedPrefs(onError: (e: unknown) => void): PrefStore | undefined {
  const [store, setStore] = useState<PrefStore>()
  useEffect(() => {
    let closed = false
    let opened: PrefStore | undefined
    loadPrefStore(window.duck.engine, onError).then(s => { if (closed) s.close(); else setStore(opened = s) }, onError)
    return () => { closed = true; opened?.close() }
  }, [onError])
  useSyncExternalStore(store?.subscribe ?? never, store?.version ?? zero)
  return store
}

/** The store; re-renders on every change. */
export function usePrefs(): PrefStore {
  const store = useContext(PrefContext)!
  useSyncExternalStore(store.subscribe, store.version)
  return store
}

/** Value and setter of one preference shown on the current page. */
export function usePref(key: string): [string, (value: string) => void] {
  const store = usePrefs()
  useEffect(() => store.bind(key), [store, key])
  return [store.get(key), value => store.set(key, value)]
}
