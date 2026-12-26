import type { SerializedError } from '../core/errors.ts'
import { BackendError } from '../core/errors.ts'
import type { DuckBridge, EngineEvents, EngineMethods, RpcClient, ShellEvents, ShellMethods } from '../shared/api.ts'
import type { PortLike } from '../shared/rpc.ts'
import { reconnectingClient } from './reconnect.ts'

/** Errors lose their fields on the way through ipcRenderer and contextBridge, so failures travel as plain data. */
export type ShellReply = { value: unknown } | { error: SerializedError }

/** News about the engine process. `connected` comes with a transferred port. */
export type EngineNews =
  | { state: 'connected' }
  /** The process has ended, another one is being started. */
  | { state: 'lost'; error: SerializedError }
  /** The process has ended and stays away. */
  | { state: 'failed'; error: SerializedError }

/** Exposed by the preload script as `window.duckNative`. */
export interface NativeBridge {
  invoke(method: string, args: unknown[]): Promise<ShellReply>
  onEvent(listener: (event: string, payload: unknown) => void): void
  /** Asks for the engine port. It arrives as a window message `{ duckEngine: EngineNews }`. */
  connectEngine(): void
  pathForFile(file: File): string
}
declare global { interface Window { duckNative?: NativeBridge; duckMessages?: Record<string, string> } }

/** Builds `window.duck` inside the page: bulk data moves directly from the engine to the page without extra copies. */
export function connectBridge(native: NativeBridge): DuckBridge {
  return { engine: engineClient(native), shell: shellClient(native), pathForFile: file => native.pathForFile(file) }
}

function engineClient(native: NativeBridge): RpcClient<EngineMethods, EngineEvents> {
  const engine = reconnectingClient<EngineMethods, EngineEvents>()
  /** Connected browsers this window knows of. An ended process cannot report that their connections are closed. */
  const browsers = new Set<string>()
  engine.client.on('browser.state', s => { browsers.add(s.id) })
  engine.client.on('browser.closed', c => { browsers.delete(c.browser) })
  /** The process this window has read its state from is gone. */
  let stale = false
  window.addEventListener('message', e => {
    if (e.source !== window || e.origin !== location.origin) return
    const news = (e.data as { duckEngine?: EngineNews } | null)?.duckEngine
    if (!news) return
    if (news.state === 'connected') {
      if (!e.ports[0]) return
      engine.attach(domPort(e.ports[0]))
      // Before any event of the new process, so that listeners can start over with an empty state.
      if (stale) engine.emit('engine.restarted', null)
      stale = false
      return
    }
    stale = true
    if (news.state === 'failed') engine.fail(news.error); else engine.detach()
    for (const browser of [...browsers]) engine.emit('browser.closed', { browser, error: news.error })
  })
  native.connectEngine()
  return engine.client
}

function domPort(port: MessagePort): PortLike {
  return {
    post: m => port.postMessage(m),
    onMessage: l => { port.addEventListener('message', e => l(e.data)); port.start() },
    onClose: l => { port.addEventListener('close', () => l()) },
  }
}

function shellClient(native: NativeBridge): RpcClient<ShellMethods, ShellEvents> {
  const listeners = new Map<string, Set<(payload: never) => void>>()
  /** Events that arrive before the window has subscribed, e.g. a URL opened by the system during start-up. */
  const early = new Map<string, unknown[]>()
  native.onEvent((event, payload) => {
    const set = listeners.get(event)
    if (set) for (const l of [...set]) l(payload as never)
    else early.set(event, [...(early.get(event) ?? []), payload])
  })
  return {
    call: (async (method: string, ...args: unknown[]) => {
      const reply = await native.invoke(method, args)
      if ('error' in reply) throw BackendError.fromJSON(reply.error)
      return reply.value
    }) as never,
    on(event, listener) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, set = new Set())
      set.add(listener)
      const missed = early.get(event) ?? []
      early.delete(event)
      for (const payload of missed) listener(payload as never)
      return () => { set.delete(listener) }
    },
  }
}
