import net from 'node:net'
import type { Duplex } from 'node:stream'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import type { FtpConnection } from './connection.ts'
import { isPositive, replyError } from './reply.ts'
import type { Reply } from './reply.ts'

/** How the data connection is made: extended passive, passive, or active (the server connects to us). */
export type DataMode = 'epsv' | 'pasv' | 'active'

/** The data connection could not be established; another mode may work. */
export class DataConnectionError extends BackendError {
  constructor(cause: BackendError, code: BackendErrorCode = cause.code) {
    super(code, cause.message, { title: 'Data connection failed', cause, ...(cause.status !== undefined && { status: cause.status }) })
  }
}

export interface DataSetup {
  accept(): Promise<Duplex>
  close(): void
}

/** A blocked port must not delay the fallback for too long. */
const CONNECT_TIMEOUT = 15_000

const unroutable = new net.BlockList()
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) {
  unroutable.addSubnet(address, prefix)
}

/** Address without the IPv6 notation of dual-stack sockets. */
export function plainAddress(address: string): string { return address.replace(/^::ffff:(?=[\d.]+$)/i, '') }

/**
 * Whether an announced address can be meant seriously: servers behind NAT often name their internal one, which is only
 * reachable from the inside.
 */
export function isUsable(announced: string, peer: string): boolean {
  if (!net.isIPv4(announced) || announced.startsWith('0.')) return false
  if (announced.startsWith('127.') || peer.startsWith('127.')) return announced === peer
  return !unroutable.check(announced) || (net.isIPv4(peer) && unroutable.check(peer))
}

export function parsePasv(text: string): { address: string; port: number } | undefined {
  const m = /(\d{1,3}),\s?(\d{1,3}),\s?(\d{1,3}),\s?(\d{1,3}),\s?(\d{1,3}),\s?(\d{1,3})/.exec(text)?.slice(1).map(Number)
  if (!m || m.some(n => n > 255)) return undefined
  return { address: m.slice(0, 4).join('.'), port: m[4]! * 256 + m[5]! }
}

export function parseEpsv(text: string): number | undefined {
  const port = Number(/\((.)\1\1(\d{1,5})\1\)/.exec(text)?.[2])
  return port > 0 && port < 65536 ? port : undefined
}

/** Any refusal means that this mode does not work here. */
function requirePositive(reply: Reply): Reply {
  if (!isPositive(reply)) throw new DataConnectionError(replyError(reply))
  return reply
}

export async function passive(c: FtpConnection, mode: 'epsv' | 'pasv', signal?: AbortSignal): Promise<DataSetup> {
  const reply = requirePositive(await c.command(mode.toUpperCase()))
  const target = mode === 'epsv' ? { address: '', port: parseEpsv(reply.text) } : parsePasv(reply.text)
  if (!target?.port) throw new DataConnectionError(new BackendError('interoperability', `Unexpected reply to ${mode.toUpperCase()}: ${reply.text}`))
  const { port } = target
  // Like with EPSV, the connection goes to the server itself. Otherwise it could make us connect to any computer in our network.
  const elsewhere = target.address !== c.peer && isUsable(target.address, c.peer) ? target.address : undefined
  const allowed = elsewhere !== undefined && !c.context.options.getBoolean('ftp.datachannel.verify', true)
  const hosts = allowed ? [elsewhere, c.peer] : [c.peer]
  let failure: BackendError | undefined
  for (const host of hosts) {
    try {
      const socket = await c.context.connector.connect({ host, port, timeout: Math.min(c.timeout, CONNECT_TIMEOUT), ...(signal && { signal }) })
      socket.on('error', () => { /* seen by the reader or writer of the stream */ })
      return { accept: async () => socket, close: () => { socket.destroy() } }
    } catch (e) {
      failure = toBackendError(e)
      if (failure.code === 'canceled') throw failure
    }
  }
  if (elsewhere && !allowed) failure = new BackendError(failure!.code, `${failure!.message}. The server wants to use the address ${elsewhere} for data connections, which the option ftp.datachannel.verify forbids.`, { cause: failure })
  throw new DataConnectionError(failure!)
}

export async function active(c: FtpConnection): Promise<DataSetup> {
  const address = plainAddress(c.control.address.localAddress ?? '')
  if (!address) throw new DataConnectionError(new BackendError('unsupported', 'Active mode is not possible on this connection'))
  const verify = c.context.options.getBoolean('ftp.datachannel.verify', true)
  const server = net.createServer()
  let socket: net.Socket | undefined
  let timer: NodeJS.Timeout | undefined
  const connection = new Promise<Duplex>((resolve, reject) => {
    server.on('connection', s => {
      s.on('error', () => { /* seen by the reader or writer of the stream */ })
      if (socket || (verify && plainAddress(s.remoteAddress ?? '') !== c.peer)) { s.destroy(); return }
      socket = s
      server.close()
      clearTimeout(timer)
      resolve(s)
    })
    server.on('error', e => reject(new DataConnectionError(toBackendError(e))))
    server.on('close', () => { if (!socket) reject(new DataConnectionError(new BackendError('connection-lost', 'The data connection was closed'))) })
  })
  connection.catch(() => { /* reported by accept */ })
  const close = () => { clearTimeout(timer); server.close(); socket?.destroy() }
  let accepted: Promise<Duplex> | undefined
  try {
    await Promise.race([connection, new Promise<void>(resolve => { server.listen(0, address, resolve) })])
    const { port } = server.address() as net.AddressInfo
    const eprt = `EPRT |${net.isIPv6(address) ? 2 : 1}|${address}|${port}|`
    let reply = await c.command(net.isIPv6(address) ? eprt : `PORT ${address.replaceAll('.', ',')},${port >> 8},${port & 255}`)
    if (!isPositive(reply) && net.isIPv4(address)) reply = await c.command(eprt)
    requirePositive(reply)
  } catch (e) {
    close()
    throw e
  }
  return {
    close,
    accept() {
      if (!accepted) {
        timer = setTimeout(() => {
          server.emit('error', new BackendError('connection-timeout', 'The server did not open the data connection'))
          close()
        }, Math.min(c.timeout, CONNECT_TIMEOUT))
        accepted = connection.finally(() => clearTimeout(timer))
      }
      return accepted
    },
  }
}
