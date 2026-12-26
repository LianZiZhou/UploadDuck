import type { EngineEvents, EngineMethods } from '../../../src/shared/api.ts'
import type { TransferSnapshot } from '../../../src/core/contracts/index.ts'

type Handlers = { [K in keyof EngineMethods]?: EngineMethods[K] }
/** Engine side of the bridge for the stores: scripted answers and events. */
export function fakeEngine(handlers: Handlers) {
  const listeners = new Map<string, Set<(payload: never) => void>>()
  const calls: [string, ...unknown[]][] = []
  return {
    calls,
    call: (async (method: keyof EngineMethods, ...args: unknown[]) => {
      calls.push([method, ...args])
      return (handlers[method] as ((...a: unknown[]) => unknown) | undefined)?.(...args)
    }) as never,
    on(event: string, listener: (payload: never) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)!.add(listener)
      return () => { listeners.get(event)!.delete(listener) }
    },
    emit<K extends keyof EngineEvents>(event: K, payload: EngineEvents[K]) { for (const l of listeners.get(event) ?? []) l(payload as never) },
    listening: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  }
}

export const transfer = (id: string, x: Partial<TransferSnapshot> = {}): TransferSnapshot => ({
  id, kind: 'download', name: `${id}.bin`, state: 'running', host: { uuid: 'h', protocol: 'sftp', hostname: 'www.example.net', port: 22 },
  roots: [{ remote: { path: `/srv/${id}.bin`, type: 'file' }, local: `C:\\Downloads\\${id}.bin` }],
  transferred: 0, files: { done: 0, failed: 0, skipped: 0, total: 1 }, speed: 0, createdAt: 0, ...x,
})
