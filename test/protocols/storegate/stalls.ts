import http from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { Readable } from 'node:stream'
import { expect, vi } from 'vitest'
import type { SessionFeatures } from '../../../src/core/contracts/index.ts'
import { file } from '../../support/conformance.ts'

/* Sources and servers that stop in the middle. Also used by the tests of DeepBox and DRACOON. */

/** Delivers `data` and then nothing more, like a file on a network drive that does not answer. */
export function stalledSource(data: Buffer): { source: Readable; waiting: Promise<void> } {
  let waits!: () => void
  const waiting = new Promise<void>(resolve => { waits = resolve })
  let sent = false
  const source = new Readable({ read() { if (sent) return waits(); sent = true; this.push(data) } })
  return { source, waiting }
}

/** Size of the file that `StalledServer` pretends to have. */
export const STALLED_SIZE = 1_000_000
/** Server that announces the content, sends 1000 bytes of it and stops. */
export class StalledServer {
  readonly #server = http.createServer((request, response) => {
    request.resume()
    const start = Number(/^bytes=(\d+)-/.exec(request.headers.range ?? '')?.[1] ?? 0)
    response.writeHead(start ? 206 : 200, { 'content-length': STALLED_SIZE - start, ...(start && { 'content-range': `bytes ${start}-${STALLED_SIZE - 1}/${STALLED_SIZE}` }) }).write(Buffer.alloc(1000))
  })
  readonly sockets = new Set<Socket>()
  constructor() { this.#server.on('connection', s => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)).on('error', () => undefined) }) }
  get origin(): string { return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}` }
  async start(): Promise<this> { await new Promise<void>(r => this.#server.listen(0, '127.0.0.1', r)); return this }
  async stop(): Promise<void> { this.#server.closeAllConnections(); await new Promise(r => this.#server.close(r)) }
}

/** Rejects when `work` is not done within a second. */
export async function soon<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Still waiting after a second')), 1000) })]) } finally { clearTimeout(timer) }
}

/** Both ways to give up a download that has stalled: the signal, and a reader that just stops. */
export async function checkStalledDownload(features: SessionFeatures, path: string, server: StalledServer): Promise<void> {
  for (const offset of [0, 100]) {
    const controller = new AbortController()
    const canceled = await features.read(file(path), { offset, signal: controller.signal })
    const reading = (async () => { for await (const _ of canceled) { /* discard */ } })()
    reading.catch(() => undefined)
    await new Promise(r => setTimeout(r, 50))
    controller.abort()
    await expect(soon(reading)).rejects.toMatchObject({ code: 'canceled' })
    await vi.waitFor(() => expect(server.sockets.size).toBe(0), 1000)

    const left = await features.read(file(path), { offset })
    left.on('error', () => undefined).resume()
    await new Promise(r => setTimeout(r, 50))
    expect(server.sockets.size).toBe(1)
    left.destroy()
    await vi.waitFor(() => expect(server.sockets.size).toBe(0), 1000)
  }
}

/** Cancels an upload while its source does not deliver. */
export async function checkStalledUpload(data: Buffer, upload: (source: Readable, signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const controller = new AbortController()
  const { source, waiting } = stalledSource(data)
  const running = upload(source, controller.signal)
  running.catch(() => undefined)
  await soon(waiting)
  await new Promise(r => setTimeout(r, 50))
  controller.abort()
  await expect(soon(running)).rejects.toMatchObject({ code: 'canceled' })
  expect(source.destroyed).toBe(true)
}
