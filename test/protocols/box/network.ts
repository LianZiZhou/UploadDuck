import { createServer } from 'node:http'
import type { IncomingMessage, RequestListener } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import type { Connector } from '../../../src/core/contracts/index.ts'
import { toBackendError } from '../../../src/core/errors.ts'

/**
 * A piece of internet on 127.0.0.1: every host name leads to the same local server, which tells them apart by the
 * `Host` header. Sessions keep their real URLs that way. TLS is not simulated, but its absence is an error.
 */
export class FakeInternet {
  readonly #server
  readonly plain: string[] = []
  constructor(listener: RequestListener) { this.#server = createServer(listener) }
  async start(): Promise<void> { this.#server.listen(0, '127.0.0.1'); await once(this.#server, 'listening') }
  /** Breaks all connections. */
  async disconnect(): Promise<void> { this.#server.closeAllConnections(); await new Promise(r => setTimeout(r, 20)) }
  async stop(): Promise<void> { this.#server.closeAllConnections(); this.#server.close(); await once(this.#server, 'close') }
  readonly connector: Connector = {
    connect: ({ host, port, tls }) => new Promise((resolve, reject) => {
      if (!tls || port !== 443) this.plain.push(`${host}:${port}`)
      const socket = connect((this.#server.address() as AddressInfo).port, '127.0.0.1')
      socket.once('connect', () => resolve(socket)).once('error', e => reject(toBackendError(e)))
    }),
    upgrade: async () => { throw new Error('not used') },
  }
}

export async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}
