import { expect, test, vi } from 'vitest'
import { BackendError } from '../../src/core/errors.ts'
import { reconnectingClient } from '../../src/preload/reconnect.ts'
import { serveRpc } from '../../src/shared/rpc.ts'
import type { PortLike } from '../../src/shared/rpc.ts'

interface Methods { echo(text: string): Promise<string>; hang(): Promise<void> }
interface Events { news: string }
const lost = new BackendError('connection-lost', 'gone').toJSON()

/** Real message ports, whose `close` event fires on both sides. */
function pair() {
  const { port1, port2 } = new MessageChannel()
  const like = (p: MessagePort): PortLike => ({
    post: m => p.postMessage(m),
    onMessage: l => { p.addEventListener('message', e => l(e.data)); p.start() },
    onClose: l => { p.addEventListener('close', () => l()) },
  })
  const server = serveRpc<Methods, Events>(like(port2), { echo: async text => text, hang: () => new Promise(() => {}) })
  return { port: like(port1), server, close: () => port2.close() }
}

test('calls made before the first port are delivered later', async () => {
  const c = reconnectingClient<Methods, Events>()
  const reply = c.client.call('echo', 'early')
  const p = pair()
  c.attach(p.port)
  expect(await reply).toBe('early')
  p.close()
})

test('a closed port fails running calls and the next port serves new ones and old subscriptions', async () => {
  const c = reconnectingClient<Methods, Events>()
  const heard: string[] = []
  const off = c.client.on('news', n => { heard.push(n) })
  const first = pair()
  c.attach(first.port)
  first.server.emit('news', 'one')
  await vi.waitFor(() => expect(heard).toEqual(['one']))
  const running = c.client.call('hang')
  first.close()
  await expect(running).rejects.toMatchObject({ code: 'connection-lost' })

  const waiting = c.client.call('echo', 'again')
  const second = pair()
  c.attach(second.port)
  expect(await waiting).toBe('again')
  second.server.emit('news', 'two')
  await vi.waitFor(() => expect(heard).toEqual(['one', 'two']))
  off()
  second.server.emit('news', 'three')
  await c.client.call('echo', 'flush')
  expect(heard).toEqual(['one', 'two'])
  second.close()
})

test('detach fails running calls without waiting for the port', async () => {
  const c = reconnectingClient<Methods, Events>()
  const p = pair()
  c.attach(p.port)
  const running = c.client.call('hang')
  await Promise.resolve()
  c.detach()
  await expect(running).rejects.toBeInstanceOf(BackendError)
  p.close()
})

test('a permanent failure rejects waiting and new calls until a port arrives', async () => {
  const c = reconnectingClient<Methods, Events>()
  const waiting = c.client.call('echo', 'x')
  c.fail(lost)
  await expect(waiting).rejects.toMatchObject({ code: 'connection-lost', message: 'gone' })
  await expect(c.client.call('echo', 'y')).rejects.toMatchObject({ message: 'gone' })
  const p = pair()
  c.attach(p.port)
  expect(await c.client.call('echo', 'z')).toBe('z')
  p.close()
})
