import type { RemotePayload } from './drop.ts'

/** Cut or copied remote files, shared by all windows of the application. */
export interface RemoteClipboard { read(): RemotePayload | undefined; write(payload: RemotePayload | undefined): void; subscribe(listener: () => void): () => void }
const KEY = 'uploadduck.clipboard'

export function createClipboard(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, events?: Pick<Window, 'addEventListener' | 'removeEventListener'>): RemoteClipboard {
  const listeners = new Set<() => void>()
  let text: string | null = null, value: RemotePayload | undefined
  return {
    read() {
      const now = storage.getItem(KEY)
      if (now !== text) { text = now; try { value = now ? JSON.parse(now) as RemotePayload : undefined } catch { value = undefined } }
      return value
    },
    write(payload) {
      if (payload) storage.setItem(KEY, JSON.stringify(payload)); else storage.removeItem(KEY)
      for (const l of [...listeners]) l()
    },
    subscribe(listener) {
      // `storage` events only report changes of other windows.
      const other = (e: StorageEvent) => { if (e.key === KEY || e.key === null) listener() }
      listeners.add(listener)
      events?.addEventListener('storage', other)
      return () => { listeners.delete(listener); events?.removeEventListener('storage', other) }
    },
  }
}
