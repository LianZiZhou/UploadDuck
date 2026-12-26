import type { RemotePayload } from './drop.ts'

/** Cut or copied remote files, shared by all windows of the running application. */
export interface RemoteClipboard { read(): RemotePayload | undefined; write(payload: RemotePayload | undefined): void; subscribe(listener: () => void): () => void; close(): void }
export type ClipboardChannel = Pick<BroadcastChannel, 'postMessage' | 'onmessage' | 'close'>
/** `at` orders the contents: the answer to `ask` may arrive after something newer was copied. */
type Message = { type: 'ask' } | { type: 'content'; at: number; payload?: RemotePayload }

/** The windows pass the contents on to each other. Nothing is stored, so files cut in an earlier run cannot be moved by accident. */
export function createClipboard(channel: ClipboardChannel = new BroadcastChannel('uploadduck.clipboard')): RemoteClipboard {
  const listeners = new Set<() => void>()
  let at = 0, value: RemotePayload | undefined
  const send = (m: Message) => channel.postMessage(m)
  const announce = () => send({ type: 'content', at, ...(value && { payload: value }) })
  const set = (time: number, payload: RemotePayload | undefined) => { at = time; value = payload; for (const l of [...listeners]) l() }
  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.type === 'ask') { if (at) announce() } else if (data.at > at) set(data.at, data.payload)
  }
  send({ type: 'ask' })
  return {
    read: () => value,
    write(payload) { set(Math.max(Date.now(), at + 1), payload); announce() },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close() { channel.close() },
  }
}
