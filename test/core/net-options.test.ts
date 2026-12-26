import fs from 'node:fs/promises'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { createConnector } from '../../src/core/net/connector.ts'

const closers: (() => void)[] = []
afterEach(() => { for (const c of closers.splice(0)) c() })
const listen = async (server: net.Server, port: number, host: string) => {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve) })
  closers.push(() => server.close())
  return (server.address() as AddressInfo).port
}
const trust = { verify: async () => true }

describe('TLS connections', () => {
  const serve = async (options: tls.TlsOptions) => {
    const pem = await fs.readFile(path.join(import.meta.dirname, 'auth/fixtures/expired.pem'), 'utf8')
    const server = tls.createServer({ key: pem, cert: pem, ...options }, s => { s.on('error', () => undefined); s.end() })
    server.on('tlsClientError', () => undefined)
    return listen(server, 0, '127.0.0.1')
  }
  it('name the server they want, but never an address', async () => {
    const names: string[] = []
    const port = await serve({ SNICallback: (name, done) => { names.push(name); done(null) } })
    const connector = createConnector({ trust })
    ;(await connector.connect({ host: '127.0.0.1', port, tls: { servername: 'files.test' } })).destroy()
    ;(await connector.connect({ host: '127.0.0.1', port, tls: {} })).destroy()
    expect(names).toEqual(['files.test'])
  })
  it('need TLS 1.2 or later', async () => {
    // OpenSSL has to be told to serve old versions; the BoringSSL of Electron does not know levels.
    const old = await serve({ minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ...(!process.versions.electron && { ciphers: 'DEFAULT@SECLEVEL=0' }) })
    await expect(createConnector({ trust }).connect({ host: '127.0.0.1', port: old, tls: {} })).rejects.toMatchObject({ code: 'ssl-failure' })
    const current = await serve({ maxVersion: 'TLSv1.2' })
    const socket = await createConnector({ trust }).connect({ host: '127.0.0.1', port: current, tls: {} }) as tls.TLSSocket
    expect(socket.getProtocol()).toBe('TLSv1.2')
    socket.destroy()
  })
})

it('prefers IPv6 addresses only on request', async t => {
  const families: string[] = []
  const server = (family: string) => net.createServer(s => { families.push(family); s.on('error', () => undefined); s.end() })
  const port = await listen(server('IPv4'), 0, '127.0.0.1')
  try { await listen(server('IPv6'), port, '::1') } catch { return t.skip() }
  // `localhost` has both addresses.
  ;(await createConnector({ trust, preferIPv6: true }).connect({ host: 'localhost', port })).destroy()
  await expect.poll(() => families).toEqual(['IPv6'])
})
