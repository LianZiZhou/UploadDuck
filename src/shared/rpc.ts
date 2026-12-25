import { BackendError, toBackendError } from '../core/errors.ts'
import type { SerializedError } from '../core/errors.ts'
import type { RpcClient } from './api.ts'

/** Minimal view of DOM MessagePort, Electron MessagePortMain, or an in-process pair. */
export interface PortLike {
  post(message: unknown): void
  onMessage(listener: (message: unknown) => void): void
  onClose?(listener: () => void): void
}
type Message =
  | { t: 'call'; id: number; method: string; args: unknown[] }
  | { t: 'ok'; id: number; value: unknown }
  | { t: 'err'; id: number; error: SerializedError }
  | { t: 'event'; event: string; payload: unknown }

export function createRpcClient<M, E>(port: PortLike): RpcClient<M, E> {
  let next = 1
  let closed = false
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>()
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  port.onMessage(raw => {
    const m = raw as Message
    if (m.t === 'event') { for (const l of [...(listeners.get(m.event) ?? [])]) l(m.payload); return }
    if (m.t !== 'ok' && m.t !== 'err') return
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    if (m.t === 'ok') p.resolve(m.value); else p.reject(BackendError.fromJSON(m.error))
  })
  port.onClose?.(() => {
    closed = true
    for (const p of pending.values()) p.reject(new BackendError('connection-lost', 'The background process has stopped'))
    pending.clear()
  })
  return {
    call: ((method: string, ...args: unknown[]) => new Promise((resolve, reject) => {
      if (closed) return reject(new BackendError('connection-lost', 'The background process has stopped'))
      const id = next++
      pending.set(id, { resolve, reject })
      try { port.post({ t: 'call', id, method, args } satisfies Message) } catch (e) { pending.delete(id); reject(e) }
    })) as never,
    on: ((event: string, listener: (payload: unknown) => void) => {
      let set = listeners.get(event)
      if (!set) listeners.set(event, set = new Set())
      set.add(listener)
      return () => { set.delete(listener) }
    }) as never,
  }
}

export interface RpcServer<E> { emit<K extends keyof E & string>(event: K, payload: E[K]): void; readonly closed: boolean }

/** Serves `handlers` (an object keyed by method name) on a port. Every failure crosses the wire as SerializedError. */
export function serveRpc<M extends object, E>(port: PortLike, handlers: M): RpcServer<E> {
  let closed = false
  port.onClose?.(() => { closed = true })
  port.onMessage(async raw => {
    const m = raw as Message
    if (m.t !== 'call') return
    let reply: Message
    try {
      const fn = Object.hasOwn(handlers, m.method) ? (handlers as Record<string, unknown>)[m.method] : undefined
      if (typeof fn !== 'function') throw new BackendError('unsupported', `Unknown method ${m.method}`)
      reply = { t: 'ok', id: m.id, value: await fn.apply(handlers, m.args) }
    } catch (e) { reply = { t: 'err', id: m.id, error: toBackendError(e).toJSON() } }
    if (closed) return
    try { port.post(reply) } catch (e) { port.post({ t: 'err', id: m.id, error: toBackendError(e).toJSON() } satisfies Message) }
  })
  return {
    get closed() { return closed },
    emit(event, payload) { if (!closed) port.post({ t: 'event', event, payload } satisfies Message) },
  }
}

/** Two connected ports for tests; messages are cloned and delivered asynchronously. */
export function portPair(): [PortLike, PortLike] {
  const make = () => ({ message: [] as ((m: unknown) => void)[] })
  const a = make(), b = make()
  const port = (self: typeof a, peer: typeof a): PortLike => ({
    post(m) { const copy = structuredClone(m); queueMicrotask(() => { for (const l of peer.message) l(copy) }) },
    onMessage(l) { self.message.push(l) },
  })
  return [port(a, b), port(b, a)]
}
