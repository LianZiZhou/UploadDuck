import type { SerializedError } from '../core/errors.ts'
import { BackendError } from '../core/errors.ts'
import type { RpcClient } from '../shared/api.ts'
import { createRpcClient } from '../shared/rpc.ts'
import type { PortLike } from '../shared/rpc.ts'

type Listener = (payload: never) => void
interface Subscription { event: string; listener: Listener; off?: () => void }

export interface ReconnectingClient<M, E> {
  client: RpcClient<M, E>
  /** Uses this port from now on. Subscriptions carry over, waiting calls are sent. */
  attach(port: PortLike): void
  /** The other side is gone: running calls fail, new calls wait for the next port. */
  detach(): void
  /** No port is coming: waiting and new calls fail with this error until `attach`. */
  fail(error: SerializedError): void
  /** Delivers an event locally. */
  emit<K extends keyof E & string>(event: K, payload: E[K]): void
}

/** RPC client that survives a restart of the process on the other side. */
export function reconnectingClient<M, E>(): ReconnectingClient<M, E> {
  const subscriptions = new Set<Subscription>()
  let current: RpcClient<M, E> | undefined
  let close: (() => void) | undefined
  let next = waiting<RpcClient<M, E>>()
  let failure: SerializedError | undefined

  const subscribe = (s: Subscription) => { s.off = current?.on(s.event as keyof E, s.listener as (payload: E[keyof E]) => void) }
  const detach = () => {
    if (!current) return
    for (const s of subscriptions) { s.off?.(); delete s.off }
    current = undefined
    next = waiting()
    close?.()
  }
  return {
    client: {
      call: (async (method: keyof M, ...args: unknown[]) => {
        if (failure) throw BackendError.fromJSON(failure)
        const client = current ?? await next.promise
        return (client.call as (method: keyof M, ...args: unknown[]) => unknown)(method, ...args)
      }) as never,
      on(event, listener) {
        const s: Subscription = { event: String(event), listener }
        subscriptions.add(s)
        subscribe(s)
        return () => { s.off?.(); subscriptions.delete(s) }
      },
    },
    attach(port) {
      detach()
      const closers: (() => void)[] = []
      close = () => { for (const l of closers.splice(0)) l() }
      const client = createRpcClient<M, E>({
        post: m => port.post(m),
        onMessage: l => port.onMessage(l),
        onClose: l => { closers.push(l) },
      })
      port.onClose?.(() => { if (current === client) detach() })
      current = client
      failure = undefined
      for (const s of subscriptions) subscribe(s)
      next.resolve(client)
    },
    detach,
    fail(error) {
      detach()
      failure = error
      next.reject(BackendError.fromJSON(error))
      next = waiting()
    },
    emit(event, payload) { for (const s of [...subscriptions]) if (s.event === event) (s.listener as (p: unknown) => void)(payload) },
  }
}

function waiting<T>() {
  const w = Promise.withResolvers<T>()
  // Nobody may be waiting when the connection fails for good.
  w.promise.catch(() => {})
  return w
}
