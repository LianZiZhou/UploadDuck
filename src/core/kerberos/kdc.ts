import dgram from 'node:dgram'
import { lookup, Resolver } from 'node:dns/promises'
import net from 'node:net'
import { BackendError, toBackendError } from '../errors.ts'
import type { KerberosConfig } from './config.ts'
import type { Call } from './environment.ts'
import { ErrorCode, readError } from './messages.ts'

interface Kdc { host: string; port: number; transport?: 'udp' | 'tcp' }

const PORT = 88
const MAX_REPLY = 1024 * 1024
/** The next KDC is asked in addition when one does not answer for this long. */
const STAGGER = 1000
/** Lost datagrams are repeated; after the last one the attempt ends as long as the others. */
const UDP_INTERVAL = 1500, UDP_REPEATS = 3
const MAX_KDCS = 16

export function createResolver(call: Call): Resolver { return call.environment.resolver ?? new Resolver({ timeout: 2000, tries: 2 }) }
/** Missing records and unreachable name servers are the same here: there is no information. */
export const optional = <T>(answer: Promise<T[]>): Promise<T[]> => answer.catch(() => [])

/** Sends a request to the KDCs of a realm and returns the first answer. */
export async function askKdc(realm: string, message: Buffer, config: KerberosConfig, call: Call): Promise<Buffer> {
  const { signal, timeout } = call
  const kdcs = await unlessAborted(findKdcs(realm, config, call), signal)
  if (!kdcs.length) throw new BackendError('resolve-failed', `No Kerberos server is known for the realm ${realm}`)
  const udpFirst = message.length <= config.udpLimit
  const attempts: ((signal: AbortSignal) => Promise<Buffer>)[] = []
  for (const transport of udpFirst ? ['udp', 'tcp'] as const : ['tcp', 'udp'] as const) {
    for (const kdc of kdcs) if ((kdc.transport ?? transport) === transport) attempts.push(async s => usable(await (transport === 'udp' ? overUdp : overTcp)(kdc, message, s)))
  }
  try {
    return await firstAnswer(attempts, timeout, signal)
  } catch (e) {
    const { code, message: reason } = toBackendError(e, { fallback: 'connection-lost' })
    if (code === 'canceled') throw e
    throw new BackendError(code, `The Kerberos server of the realm ${realm} does not answer: ${reason}`, { cause: e })
  }
}

async function findKdcs(realm: string, config: KerberosConfig, call: Call): Promise<Kdc[]> {
  const configured = config.kdcs.get(realm)
  if (configured) {
    const kdcs = configured.map(parseAddress).filter(k => k !== undefined)
    if (!kdcs.length) throw new BackendError('unsupported', `The Kerberos servers of the realm ${realm} can only be reached through a proxy, which is not supported`)
    return kdcs.slice(0, MAX_KDCS)
  }
  // A name with other characters would ask for something else.
  if (!config.dnsLookupKdc || !/^[\w-]+(\.[\w-]+)*$/.test(realm)) return []
  const resolver = createResolver(call)
  const [udp, tcp] = await Promise.all((['udp', 'tcp'] as const).map(async transport => {
    const records = await optional(resolver.resolveSrv(`_kerberos._${transport}.${realm}`))
    // Lower priorities first, and among equals in proportion to their weight.
    return records.filter(r => r.name && r.name !== '.').map(r => ({ ...r, order: Math.random() ** (1 / (r.weight + 0.01)) }))
      .sort((a, b) => a.priority - b.priority || b.order - a.order).map(({ name, port }): Kdc => ({ host: name, port, transport }))
  }))
  return [...udp!.slice(0, MAX_KDCS), ...tcp!.slice(0, MAX_KDCS)]
}

/** `host`, `host:port`, `[address]:port`, optionally with the prefix `udp/` or `tcp/` of Heimdal. URLs are proxies (MS-KKDCP). */
export function parseAddress(text: string): Kdc | undefined {
  const m = /^(?:(udp|tcp)\/)?(?:\[([^\]]+)\]|([^:/[\]]+))(?::(\d+))?$/.exec(text.trim())
  const port = Number(m?.[4] ?? PORT)
  if (!m || port < 1 || port > 65535) return undefined
  return { host: (m[2] ?? m[3])!, port, ...(m[1] && { transport: m[1] as 'udp' | 'tcp' }) }
}

/** Answers that ask to try elsewhere count as failures. */
function usable(reply: Buffer): Buffer {
  const code = readError(reply)?.code
  if (code === ErrorCode.TOO_BIG || code === ErrorCode.SERVICE_UNAVAILABLE) throw new BackendError('connection-refused', code === ErrorCode.TOO_BIG ? 'The answer is too long for UDP' : 'The service is not available')
  return reply
}

function firstAnswer(attempts: ((signal: AbortSignal) => Promise<Buffer>)[], timeout: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const others = new AbortController()
    let next = 0, running = 0
    let failure: unknown
    let stagger: NodeJS.Timeout | undefined
    const finish = (settle: () => void) => {
      clearTimeout(stagger)
      clearTimeout(deadline)
      signal?.removeEventListener('abort', onAbort)
      others.abort()
      settle()
    }
    const onAbort = () => finish(() => reject(new BackendError('canceled')))
    const deadline = setTimeout(() => finish(() => reject(new BackendError('connection-timeout'))), timeout)
    const start = () => {
      clearTimeout(stagger)
      const attempt = attempts[next++]
      if (!attempt) return
      running++
      stagger = setTimeout(start, STAGGER)
      attempt(others.signal).then(reply => finish(() => resolve(reply)), (e: unknown) => {
        running--
        if (others.signal.aborted) return
        // Silence says less than any other failure.
        if (!failure || toBackendError(e).code !== 'connection-timeout') failure = e
        if (next < attempts.length) start()
        else if (!running) finish(() => reject(failure as Error))
      })
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    start()
  })
}

function overTcp(kdc: Kdc, message: Buffer, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: kdc.host, port: kdc.port, autoSelectFamily: true, signal })
    const fail = (e: Error) => { socket.destroy(); reject(e) }
    const chunks: Buffer[] = []
    let received = 0, expected = 4
    socket.on('error', fail)
    socket.on('close', () => reject(new BackendError('connection-lost', 'The connection was closed')))
    socket.on('connect', () => {
      const length = Buffer.alloc(4)
      length.writeUInt32BE(message.length)
      socket.write(Buffer.concat([length, message]))
    })
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      received += chunk.length
      if (received < expected) return
      const data = Buffer.concat(chunks)
      const length = data.readUInt32BE(0)
      if (length > MAX_REPLY) return fail(new BackendError('interoperability', 'The answer is too long'))
      expected = 4 + length
      if (received < expected) return
      socket.destroy()
      resolve(data.subarray(4, expected))
    })
  })
}

async function overUdp(kdc: Kdc, message: Buffer, signal: AbortSignal): Promise<Buffer> {
  const { address, family } = await lookup(kdc.host)
  if (signal.aborted) throw new BackendError('canceled')
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket({ type: family === 6 ? 'udp6' : 'udp4', signal })
    let timer: NodeJS.Timeout | undefined
    let sent = 0
    const send = () => {
      if (sent++ === UDP_REPEATS) { reject(new BackendError('connection-timeout', 'No answer')); return void socket.close() }
      socket.send(message)
      timer = setTimeout(send, UDP_INTERVAL)
    }
    socket.on('close', () => { clearTimeout(timer); reject(new BackendError('canceled')) })
    socket.on('error', e => { reject(e); socket.close() })
    socket.on('message', reply => { resolve(reply); socket.close() })
    // Connected sockets only take answers from this address and learn about closed ports.
    socket.connect(kdc.port, address, send)
  })
}

function unlessAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BackendError('canceled'))
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
