import { useSyncExternalStore } from 'react'

/** Smallest possible observable value; keeps the window logic free of React. */
export interface Store<T> { get(): T; set(patch: Partial<T>): void; subscribe(listener: () => void): () => void }

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set(patch) {
      const keys = Object.keys(patch) as (keyof T)[]
      if (keys.every(k => Object.is(state[k], patch[k]))) return
      state = { ...state, ...patch }
      for (const l of [...listeners]) l()
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

export function useStore<T>(store: Store<T>): T { return useSyncExternalStore(store.subscribe, store.get) }
