import type { DuckBridge } from '../../../shared/api.ts'
import { DEFAULTS } from '../../../shared/defaults.ts'
import { createStore } from './store.ts'
import type { Store } from './store.ts'

export type PrefValues = Record<string, string>
export interface Prefs {
  /** Values including the defaults; follows changes made in other windows. */
  store: Store<PrefValues>
  get(key: string): string
  bool(key: string): boolean
  number(key: string): number
  set(key: string, value: string): void
  dispose(): void
}

export async function loadPrefs(engine: DuckBridge['engine'], onError: (e: unknown) => void): Promise<Prefs> {
  const changed: PrefValues = {}
  const store = createStore<PrefValues>({ ...DEFAULTS })
  const dispose = engine.on('prefs.changed', ({ key, value }) => { const v = value ?? DEFAULTS[key] ?? ''; changed[key] = v; store.set({ [key]: v }) })
  // Changes that arrive during loading are newer than the loaded values.
  store.set({ ...await engine.call('prefs.all'), ...changed })
  const get = (key: string) => store.get()[key] ?? ''
  return {
    store, get, dispose,
    bool: key => get(key) === 'true',
    number: key => Number(get(key)) || 0,
    set(key, value) {
      if (get(key) === value) return
      store.set({ [key]: value })
      engine.call('prefs.set', key, value).catch(onError)
    },
  }
}
