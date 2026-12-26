import net from 'node:net'
import { once } from 'node:events'

/** Connection state handed to the command handlers. */
export class MockClient {
  readonly #control: net.Socket
  #listener: net.Server | undefined
  #data: Promise<net.Socket> | undefined
  /** Free for the handlers. */
  state: Record<string, string> = {}
  constructor(control: net.Socket) { this.#control = control }

  reply(...lines: string[]): void { this.#control.write(lines.map(l => l + '\r\n').join('')) }
  hangUp(): void { this.#control.end() }

  async pasv(): Promise<string> {
    this.#listener?.close()
    const listener = this.#listener = net.createServer()
    this.#data = once(listener, 'connection').then(([s]) => { listener.close(); (s as net.Socket).on('error', () => undefined); return s as net.Socket })
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const { port } = listener.address() as net.AddressInfo
    return `227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255}).`
  }
  data(): Promise<net.Socket> { return this.#data! }
  /** Sends lines over the data connection between the usual replies. */
  async send(text: string, end = '226 Transfer complete.'): Promise<void> {
    this.reply('150 Opening data connection.')
    const socket = await this.data()
    // Not `once` of node:events, which rejects when the client resets the connection.
    const closed = new Promise(done => socket.once('close', done))
    socket.end(text)
    await closed
    this.reply(end)
  }
  async receive(): Promise<string> {
    this.reply('150 Ok to send data.')
    const chunks: Buffer[] = []
    for await (const chunk of await this.data()) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString()
  }
  dispose(): void { this.#listener?.close(); void this.#data?.then(s => s.destroy()); this.#control.destroy() }
}

type Handler = string | string[] | ((argument: string, client: MockClient) => string | string[] | void | Promise<string | string[] | void>)
export interface MockServer { port: number; commands: string[]; close(): Promise<void> }

/** Scripted server for behaviour that pyftpdlib lacks. Unknown commands are refused as RFC 959 demands. */
export async function mockServer(handlers: Record<string, Handler>, greeting: string[] = ['220 Ready.']): Promise<MockServer> {
  const commands: string[] = []
  const clients = new Set<MockClient>()
  const all: Record<string, Handler> = {
    USER: '331 Password required.', PASS: '230 Logged in.', PWD: '257 "/" is the current directory', TYPE: '200 Type set.', QUIT: '221 Bye.', NOOP: '200 Ok.',
    CWD: '250 Ok.', PASV: (_, client) => client.pasv(), ...handlers,
  }
  const server = net.createServer(socket => {
    const client = new MockClient(socket)
    clients.add(client)
    socket.on('error', () => undefined)
    client.reply(...greeting)
    let buffer = ''
    let queue = Promise.resolve()
    socket.on('data', chunk => {
      buffer += chunk.toString()
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        commands.push(line)
        const key = Object.keys(all).filter(k => line === k || line.startsWith(k + ' ')).sort((a, b) => b.length - a.length)[0]
        queue = queue.then(async () => {
          const handler = key === undefined ? '500 Unknown command.' : all[key]!
          const reply = typeof handler === 'function' ? await handler(line.slice(key!.length + 1), client) : handler
          if (reply) client.reply(...[reply].flat())
        }).catch(() => undefined)
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: (server.address() as net.AddressInfo).port, commands,
    close: () => new Promise(done => { for (const c of clients) c.dispose(); server.close(() => done()) }),
  }
}
