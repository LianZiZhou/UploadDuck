import net from 'node:net'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import { SocksClient } from 'socks'
import type { CertificateCallback, Connector, ConnectOptions, TlsOptions } from '../contracts/context.ts'
import { BackendError, toBackendError } from '../errors.ts'

export interface ProxySettings {
  kind: 'http' | 'https' | 'socks4' | 'socks5'
  host: string
  port: number
  username?: string
  password?: string
}
/** Returns the proxy for a target, or undefined for a direct connection. */
export type ProxyResolver = (target: { host: string; port: number }) => Promise<ProxySettings | undefined>

export interface ConnectorOptions {
  trust: CertificateCallback
  proxy?: ProxyResolver
  /** Milliseconds. */
  timeout?: number
  preferIPv6?: boolean
}

export function createConnector(config: ConnectorOptions): Connector {
  const defaultTimeout = config.timeout ?? 30_000

  async function open(o: ConnectOptions, timeout: number): Promise<net.Socket> {
    const proxy = await config.proxy?.({ host: o.host, port: o.port })
    if (!proxy) return tcp(o.host, o.port, timeout, o.signal, config.preferIPv6)
    try {
      if (proxy.kind === 'socks4' || proxy.kind === 'socks5') {
        const { socket } = await SocksClient.createConnection({
          command: 'connect', timeout, destination: { host: o.host, port: o.port },
          proxy: { host: proxy.host, port: proxy.port, type: proxy.kind === 'socks4' ? 4 : 5,
            ...(proxy.username !== undefined && { userId: proxy.username }), ...(proxy.password !== undefined && { password: proxy.password }) },
        })
        return socket
      }
      return await httpTunnel(proxy, o, timeout)
    } catch (e) {
      const err = toBackendError(e)
      if (err.code === 'canceled') throw err
      throw new BackendError('proxy-failure', `Proxy ${proxy.host}:${proxy.port}: ${err.message}`, { cause: e })
    }
  }

  async function httpTunnel(proxy: ProxySettings, o: ConnectOptions, timeout: number): Promise<net.Socket> {
    let socket = await tcp(proxy.host, proxy.port, timeout, o.signal)
    if (proxy.kind === 'https') socket = await secure(socket, proxy.host, {}, timeout, o.signal)
    const authority = `${o.host.includes(':') ? `[${o.host}]` : o.host}:${o.port}`
    const auth = proxy.username === undefined ? '' : `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')}\r\n`
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`)
    return new Promise((resolve, reject) => {
      let head = Buffer.alloc(0)
      const done = (e?: Error) => {
        clearTimeout(timer); socket.off('readable', onReadable); socket.off('error', done); socket.off('close', onClose); o.signal?.removeEventListener('abort', onAbort)
        if (e) { socket.destroy(); reject(e) } else resolve(socket)
      }
      const onClose = () => done(new Error('Connection closed by proxy'))
      const onAbort = () => done(new BackendError('canceled'))
      const timer = setTimeout(() => done(new Error('Timeout waiting for proxy response')), timeout)
      // `readable` instead of `data`: the stream must be left neither flowing nor paused for its next owner.
      const onReadable = () => {
        const chunk = socket.read() as Buffer | null
        if (!chunk) return
        head = Buffer.concat([head, chunk])
        const end = head.indexOf('\r\n\r\n')
        if (end < 0) { if (head.length > 65536) done(new Error('Invalid proxy response')); return }
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.toString('latin1'))?.[1]
        if (!status?.startsWith('2')) return done(new Error(status === '407' ? 'Proxy authentication required' : `Proxy refused the tunnel (${status ?? 'invalid response'})`))
        const rest = head.subarray(end + 4)
        done()
        if (rest.length) socket.unshift(rest)
      }
      socket.on('readable', onReadable); socket.once('error', done); socket.once('close', onClose)
      o.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** TLS handshake; certificates that fail validation are referred to the trust callback. */
  function secure(socket: Duplex, host: string, t: TlsOptions, timeout: number, signal?: AbortSignal): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const servername = t.servername ?? host
      const s = tls.connect({
        // With a socket the host is only used to check the certificate, which can be issued for an address.
        socket, host: servername, rejectUnauthorized: false,
        ...(net.isIP(servername) ? {} : { servername }),
        ...(t.alpn && { ALPNProtocols: t.alpn }),
        ...(t.pfx && { pfx: Buffer.from(t.pfx) }),
        ...(t.passphrase !== undefined && { passphrase: t.passphrase }),
        ...(t.minVersion && { minVersion: t.minVersion }),
        ...(t.session && { session: Buffer.from(t.session) }),
      })
      // BoringSSL reports TLS 1.3 sessions only through this event, possibly while the trust prompt is open.
      s.on('session', session => { s.getSession = () => session })
      const fail = (e: unknown) => { cleanup(); s.destroy(); reject(toBackendError(e, { fallback: 'ssl-failure' })) }
      const onAbort = () => fail(new BackendError('canceled'))
      const onClose = () => fail(new BackendError('connection-lost', 'Connection closed during TLS handshake'))
      const timer = setTimeout(() => fail(new BackendError('connection-timeout')), timeout)
      const cleanup = () => { clearTimeout(timer); s.off('error', fail); s.off('close', onClose); signal?.removeEventListener('abort', onAbort) }
      s.once('error', fail); s.once('close', onClose)
      signal?.addEventListener('abort', onAbort, { once: true })
      s.once('secureConnect', () => {
        clearTimeout(timer)
        // Resumed sessions carry no certificate; the full handshake before was verified.
        const reason = s.isSessionReused() ? undefined
          : !s.authorized ? String((s.authorizationError as Error | string | undefined) ?? 'Certificate is not trusted')
          : tls.checkServerIdentity(servername, s.getPeerCertificate(true))?.message
        if (reason === undefined) { cleanup(); return resolve(s) }
        config.trust.verify(servername, chainOf(s), reason).then(
          ok => { if (ok) { cleanup(); resolve(s) } else fail(new BackendError('certificate-rejected', reason)) }, fail)
      })
    })
  }

  return {
    async connect(o) {
      const timeout = o.timeout ?? defaultTimeout
      // Names come from bookmarks and servers; a proxy would read a line break as a new header.
      if (/[\x00-\x20\x7f/?#@\\]/.test(o.host)) throw new BackendError('invalid-argument', 'The server name is not valid')
      const socket = await open(o, timeout)
      if (o.signal?.aborted) { socket.destroy(); throw new BackendError('canceled') }
      socket.setNoDelay(true)
      socket.setKeepAlive(true, 30_000)
      return o.tls ? secure(socket, o.host, o.tls, timeout, o.signal) : socket
    },
    upgrade: (socket, host, options) => secure(socket, host, options, defaultTimeout),
  }
}

function chainOf(s: tls.TLSSocket): Uint8Array[] {
  const chain: Uint8Array[] = []
  const seen = new Set<string>()
  let c: tls.DetailedPeerCertificate | undefined = s.getPeerCertificate(true)
  while (c?.raw && !seen.has(c.fingerprint256)) { seen.add(c.fingerprint256); chain.push(new Uint8Array(c.raw)); c = c.issuerCertificate }
  return chain
}

function tcp(host: string, port: number, timeout: number, signal?: AbortSignal, preferIPv6 = false): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BackendError('canceled'))
    const socket = net.connect({ host, port, autoSelectFamily: true, ...(preferIPv6 && { lookup: lookupV6First }) })
    const fail = (e: unknown) => { cleanup(); socket.destroy(); reject(toBackendError(unwrap(e), { fallback: 'connection-refused' })) }
    const onAbort = () => fail(new BackendError('canceled'))
    const timer = setTimeout(() => fail(new BackendError('connection-timeout', `Connection to ${host}:${port} timed out`)), timeout)
    const cleanup = () => { clearTimeout(timer); socket.off('error', fail); signal?.removeEventListener('abort', onAbort) }
    socket.once('error', fail)
    socket.once('connect', () => { cleanup(); resolve(socket) })
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Happy-eyeballs failures arrive as AggregateError. */
function unwrap(e: unknown): unknown {
  const errors = (e as { errors?: unknown[] } | undefined)?.errors
  return Array.isArray(errors) && errors.length ? errors[0] : e
}

const lookupV6First: net.LookupFunction = (hostname, options, callback) => {
  import('node:dns').then(dns => dns.lookup(hostname, { ...options, order: 'ipv6first' }, callback as never))
}
