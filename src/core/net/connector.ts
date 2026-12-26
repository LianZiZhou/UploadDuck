import net from 'node:net'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import { SocksClient } from 'socks'
import type { CertificateCallback, Connector, ConnectOptions, TlsOptions } from '../contracts/context.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { openTunnel } from './tunnel.ts'

/**
 * Whether a server name can only mean itself. Names come from bookmarks and servers; with `#`, `/` or `@` in it an address
 * leads to another host than its end suggests, and a proxy would read a line break as a new header.
 */
export function isServerName(name: string): boolean {
  if (name.includes(':')) return net.isIPv6(name.replace(/^\[(.*)\]$/, '$1'))
  // `normalize` turns full-width characters into those that addresses give a meaning, like browsers do.
  return !/[\x00-\x20\x7f/?#@%\\[\]<>^|"]/.test(name.normalize('NFKC'))
}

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
      throw new BackendError('proxy-failure', `The proxy ${proxy.host}:${proxy.port} failed: ${err.message}`, { cause: e })
    }
  }

  const httpTunnel = (proxy: ProxySettings, o: ConnectOptions, timeout: number): Promise<net.Socket> => openTunnel({
    proxy, timeout, signal: o.signal, authority: `${o.host.includes(':') ? `[${o.host}]` : o.host}:${o.port}`,
    dial: async () => {
      const socket = await tcp(proxy.host, proxy.port, timeout, o.signal)
      return proxy.kind === 'https' ? secure(socket, proxy.host, {}, timeout, o.signal, proxy.port) : socket
    },
  })

  /** TLS handshake; certificates that fail validation are referred to the trust callback. */
  function secure(socket: Duplex, host: string, t: TlsOptions, timeout: number, signal?: AbortSignal, port = t.port): Promise<tls.TLSSocket> {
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
        config.trust.verify(servername, chainOf(s), reason, port).then(
          ok => { if (ok) { cleanup(); resolve(s) } else fail(new BackendError('certificate-rejected', reason)) }, fail)
      })
    })
  }

  return {
    async connect(o) {
      const timeout = o.timeout ?? defaultTimeout
      if (!isServerName(o.host)) throw new BackendError('invalid-argument', 'The server name is not valid')
      const socket = await open(o, timeout)
      if (o.signal?.aborted) { socket.destroy(); throw new BackendError('canceled') }
      socket.setNoDelay(true)
      socket.setKeepAlive(true, 30_000)
      return o.tls ? secure(socket, o.host, o.tls, timeout, o.signal, o.port) : socket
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
