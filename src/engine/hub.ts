import type { BrowserId, EngineEvents, EngineMethods } from '../shared/api.ts'
import { serveRpc } from '../shared/rpc.ts'
import type { PortLike, RpcServer } from '../shared/rpc.ts'
import type { ClientKind } from './messages.ts'

export interface Client {
  id: string
  kind: ClientKind
  /** Browsers this window shows or has asked about, e.g. an info window. */
  browsers: Set<BrowserId>
  server: RpcServer<EngineEvents>
}

/** Methods whose first argument is a browser id. */
const BROWSER_METHOD = /^(browser|files|info)\.|^editor\.open$/

/** The connected windows and the routing of events to them. */
export class Hub {
  readonly #clients = new Set<Client>()
  readonly #timers = new Map<string, NodeJS.Timeout>()
  readonly #grace: number
  readonly #onGone: (id: string, kind: ClientKind) => void

  /** `onGone` is called when a window has not come back within `grace` ms; a page that reloads reconnects with the same id. */
  constructor(grace: number, onGone: (id: string, kind: ClientKind) => void) { this.#grace = grace; this.#onGone = onGone }

  add(port: PortLike, id: string, kind: ClientKind, methods: EngineMethods): Client {
    const browsers = new Set<BrowserId>([id])
    const entries = Object.entries(methods).map(([name, fn]: [string, (...args: unknown[]) => unknown]) =>
      [name, BROWSER_METHOD.test(name) ? (...args: unknown[]) => { if (typeof args[0] === 'string') browsers.add(args[0]); return fn(...args) } : fn])
    const client: Client = { id, kind, browsers, server: serveRpc<object, EngineEvents>(port, Object.fromEntries(entries) as object) }
    clearTimeout(this.#timers.get(id))
    this.#timers.delete(id)
    this.#clients.add(client)
    port.onClose?.(() => this.#remove(client))
    return client
  }

  /** Removes all connections of a window. */
  remove(id: string): void { for (const c of [...this.#clients]) if (c.id === id) this.#remove(c) }

  #remove(client: Client): void {
    if (!this.#clients.delete(client) || this.has(client.id)) return
    this.#timers.set(client.id, setTimeout(() => { this.#timers.delete(client.id); this.#onGone(client.id, client.kind) }, this.#grace))
  }

  has(id: string): boolean { return [...this.#clients].some(c => c.id === id) }
  /** The window is open, or may just be reloading. */
  expects(id: string): boolean { return this.has(id) || this.#timers.has(id) }
  hasKind(kind: ClientKind): boolean { return [...this.#clients].some(c => c.kind === kind) }

  emit<K extends keyof EngineEvents>(event: K, payload: EngineEvents[K], to: (client: Client) => boolean = () => true): void {
    for (const client of this.#clients) if (to(client)) client.server.emit(event, payload)
  }
  /** To the windows concerned with one browser. */
  emitTo<K extends keyof EngineEvents>(browser: BrowserId, event: K, payload: EngineEvents[K]): void {
    this.emit(event, payload, c => c.browsers.has(browser))
  }

  close(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer)
    this.#timers.clear()
    this.#clients.clear()
  }
}
