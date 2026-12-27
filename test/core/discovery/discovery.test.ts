import { createSocket, type Socket } from 'node:dgram'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Bonjour } from 'bonjour-service'
import type { DiscoveryService, Host, ProtocolDescriptor } from '../../../src/core/contracts/index.ts'
import { browseInterface } from '../../../src/core/discovery/browser.ts'
import { createDiscovery, type DiscoveryOptions } from '../../../src/core/discovery/index.ts'
import { toHost } from '../../../src/core/discovery/service.ts'

const GROUP = '224.0.0.251'
const LOOPBACK = '127.0.0.1'
const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })

async function freePort(): Promise<number> {
  const socket = createSocket('udp4')
  await new Promise<void>(done => { socket.bind(0, LOOPBACK, done) })
  const { port } = socket.address()
  await new Promise<void>(done => { socket.close(done) })
  return port
}

/** Preferences with one key, protocols that can be switched off, and all traffic on the loopback interface. */
function setup(port: number, options: Partial<DiscoveryOptions> & { enabled?: boolean } = {}) {
  const listeners = new Set<(key: string, value: string | undefined) => void>()
  const state = { enabled: options.enabled ?? true, protocols: new Set(['ftp', 'sftp', 'dav', 'davs', 'smb']), interfaces: [LOOPBACK], added: [] as Host[], changes: 0, warnings: [] as string[], logged: '' }
  const record = (message: string, data?: unknown) => { state.logged += message + JSON.stringify(data) }
  const discovery: DiscoveryService = createDiscovery({
    preferences: { getBoolean: () => state.enabled, onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } },
    protocols: { find: id => state.protocols.has(id) ? { id } as ProtocolDescriptor : undefined },
    log: { debug: record, info: record, error: record, warn(message, data) { state.warnings.push(message); record(message, data) } },
    network: { port, bind: '0.0.0.0', interfaces: () => state.interfaces },
    resolve: async () => undefined,
    interval: 50,
    ...options,
  })
  cleanup.push(() => discovery.stop())
  discovery.onChange(host => { state.changes++; if (host) state.added.push(host) })
  const setEnabled = (value: boolean) => { state.enabled = value; for (const listener of listeners) listener('rendezvous.enable', String(value)) }
  return { discovery, state, listeners, setEnabled }
}

function responder(port: number): Bonjour {
  const bonjour = new Bonjour({ port, interface: LOOPBACK, bind: '0.0.0.0' } as object)
  cleanup.push(() => new Promise(done => { bonjour.destroy(done) }))
  return bonjour
}
const publish = (bonjour: Bonjour, name: string, type: string, servicePort: number, txt: Record<string, string> = {}, host = 'box.local') => bonjour.publish({ name, type, port: servicePort, host, txt, probe: false })
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 20 })

/** DNS message built by hand, independent of the library under test. */
const name = (...labels: string[]) => Buffer.concat([...labels.map(l => Buffer.concat([Buffer.of(Buffer.byteLength(l)), Buffer.from(l)])), Buffer.of(0)])
function record(owner: Buffer, type: number, ttl: number, data: Buffer): Buffer {
  const head = Buffer.alloc(10)
  head.writeUInt16BE(type, 0)
  head.writeUInt16BE(1, 2)
  head.writeUInt32BE(ttl, 4)
  head.writeUInt16BE(data.length, 8)
  return Buffer.concat([owner, head, data])
}
function announcement(instance: string, type: string, options: { ttl?: number; port?: number; target?: string[]; txt?: string[]; address?: number[] }): Buffer {
  const owner = name(`_${type}`, '_tcp', 'local')
  const service = name(instance, `_${type}`, '_tcp', 'local')
  const target = name(...options.target ?? ['box', 'local'])
  const srv = Buffer.alloc(6)
  srv.writeUInt16BE(options.port ?? 21, 4)
  const ttl = options.ttl ?? 120
  const records = [
    record(owner, 12, ttl, service), record(service, 33, ttl, Buffer.concat([srv, target])),
    record(service, 16, ttl, options.txt ? Buffer.concat(options.txt.map(t => Buffer.concat([Buffer.of(Buffer.byteLength(t)), Buffer.from(t)]))) : Buffer.of(0)),
    ...options.address ? [record(target, 1, ttl, Buffer.from(options.address))] : [],
  ]
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x8400, 2)
  header.writeUInt16BE(records.length, 6)
  return Buffer.concat([header, ...records])
}
async function rawSender(port: number): Promise<(message: Buffer) => void> {
  const socket: Socket = createSocket({ type: 'udp4', reuseAddr: true })
  await new Promise<void>(done => { socket.bind(0, done) })
  socket.setMulticastInterface(LOOPBACK)
  cleanup.push(() => new Promise<void>(done => { socket.close(done) }))
  return message => { socket.send(message, port, GROUP) }
}

describe('discovery', () => {
  it('finds services of all types and removes them', async () => {
    const port = await freePort()
    const peer = responder(port)
    publish(peer, 'Files', 'ftp', 2121, { path: '/pub', u: 'guest', p: 'topsecret' })
    publish(peer, 'Box', 'sftp-ssh', 22)
    publish(peer, 'Box', 'ssh', 22)
    publish(peer, 'Web', 'webdav', 80, { path: '/a' })
    publish(peer, 'Web 2', 'webdav', 80, { path: '/b' })
    publish(peer, 'Secure', 'webdavs', 443)
    publish(peer, 'Share', 'smb', 445)
    const { discovery, state } = setup(port)
    discovery.start()
    discovery.start()
    await eventually(() => expect(discovery.list().map(h => `${h.protocol} ${h.hostname}:${h.port}${h.defaultPath ?? ''}`).sort()).toEqual([
      'dav box.local:80/a', 'dav box.local:80/b', 'davs box.local:443', 'ftp box.local:2121/pub', 'sftp box.local:22', 'smb box.local:445',
    ]))
    expect(discovery.list().find(h => h.protocol === 'ftp')).toEqual({ uuid: expect.any(String), protocol: 'ftp', hostname: 'box.local', port: 2121, nickname: 'Files', username: 'guest', defaultPath: '/pub' })
    expect(state.added).toHaveLength(6)
    expect(JSON.stringify([discovery.list(), state.added]) + state.logged).not.toContain('topsecret')
    const { changes } = state
    peer.unpublishAll()
    await eventually(() => expect(discovery.list()).toEqual([]))
    expect(state.changes).toBeGreaterThan(changes)
    expect(state.added).toHaveLength(6)
  })

  it('shows only protocols that are enabled at the moment', async () => {
    const port = await freePort()
    publish(responder(port), 'Share', 'smb', 445)
    const { discovery, state } = setup(port)
    state.protocols.delete('smb')
    discovery.start()
    await new Promise(done => setTimeout(done, 300))
    expect(discovery.list()).toEqual([])
    state.protocols.add('smb')
    expect(discovery.list()).toHaveLength(1)
  })

  it('follows the preference and stops cleanly', async () => {
    const port = await freePort()
    publish(responder(port), 'Files', 'ftp', 21)
    const { discovery, listeners, setEnabled } = setup(port, { enabled: false })
    discovery.start()
    await new Promise(done => setTimeout(done, 200))
    expect(discovery.list()).toEqual([])
    setEnabled(true)
    await eventually(() => expect(discovery.list()).toHaveLength(1))
    setEnabled(false)
    expect(discovery.list()).toEqual([])
    setEnabled(true)
    await eventually(() => expect(discovery.list()).toHaveLength(1))
    discovery.stop()
    discovery.stop()
    expect(discovery.list()).toEqual([])
    expect(listeners.size).toBe(0)
    // The port is free again for exclusive use once the sockets are closed.
    for (const fn of cleanup.splice(0).reverse()) await fn()
    const socket = createSocket('udp4')
    await new Promise<void>((done, fail) => { socket.once('error', fail); socket.bind({ port, address: '0.0.0.0', exclusive: true }, done) })
    await new Promise<void>(done => { socket.close(done) })
  })

  it('notices changed network interfaces', async () => {
    const port = await freePort()
    publish(responder(port), 'Files', 'ftp', 21)
    const { discovery, state } = setup(port)
    state.interfaces = []
    discovery.start()
    await new Promise(done => setTimeout(done, 200))
    expect(discovery.list()).toEqual([])
    state.interfaces = [LOOPBACK]
    await eventually(() => expect(discovery.list()).toHaveLength(1))
    state.interfaces = []
    await eventually(() => expect(discovery.list()).toEqual([]))
  })

  it('reads announcements of other implementations, updates and expiry', async () => {
    const port = await freePort()
    const { discovery, state } = setup(port, { resolve: async () => { throw new Error('ENOTFOUND') } })
    discovery.start()
    const send = await rawSender(port)
    await eventually(() => {
      send(announcement('Dr. Müller v2.1', 'ftp', { txt: ['PATH=/x=y/../ü', 'flag'], address: [192, 0, 2, 9] }))
      expect(discovery.list()).toMatchObject([{ nickname: 'Dr. Müller v2.1', hostname: '192.0.2.9', port: 21, defaultPath: '/ü' }])
    })
    const { uuid } = discovery.list()[0]!
    await eventually(() => {
      send(announcement('Dr. Müller v2.1', 'ftp', { port: 2121, ttl: 1, address: [192, 0, 2, 9] }))
      expect(discovery.list()).toMatchObject([{ uuid, port: 2121 }])
    })
    expect(state.added.map(h => h.port)).toEqual([21, 2121])
    await eventually(() => expect(discovery.list()).toEqual([]))
  })

  it('keeps services that are announced again', async () => {
    const port = await freePort()
    const { discovery } = setup(port)
    discovery.start()
    const send = await rawSender(port)
    const until = Date.now() + 2500
    await eventually(() => { send(announcement('Files', 'ftp', { ttl: 1 })); expect(discovery.list()).toHaveLength(1) })
    while (Date.now() < until) {
      send(announcement('Files', 'ftp', { ttl: 1 }))
      await new Promise(done => setTimeout(done, 200))
      expect(discovery.list()).toHaveLength(1)
    }
  })

  it('survives garbage and floods', async () => {
    const port = await freePort()
    const { discovery } = setup(port)
    discovery.start()
    const send = await rawSender(port)
    send(Buffer.from('garbage'))
    send(Buffer.alloc(0))
    send(announcement('Bad target', 'ftp', { target: ['a b/c', 'local'] }))
    send(announcement('No port', 'ftp', { port: 0 }))
    await eventually(() => {
      for (let i = 0; i < 260; i++) send(announcement(`n${i}`, 'ftp', { target: [`h${i}`, 'local'] }))
      expect(discovery.list()).toHaveLength(200)
    })
  })

  it('does not remember an unlimited number of announcements', async () => {
    const port = await freePort()
    const seen = new Set<string>()
    const log = { debug() {}, info() {}, warn() {}, error() {} }
    const browser = browseInterface(LOOPBACK, ['ftp'], { port, bind: '0.0.0.0', interfaces: () => [] }, { up: (_, service) => { seen.add(service.fqdn) }, down() {}, failed() {} }, log)
    cleanup.push(() => browser.close())
    const send = await rawSender(port)
    // A few at a time: systems drop datagrams that arrive faster than they are read.
    await eventually(() => {
      const missing = Array.from({ length: 400 }, (_, i) => `n${i}`).filter(n => ![...seen].some(s => s.startsWith(`${n}.`)))
      for (const n of missing.slice(0, 50)) send(announcement(n, 'ftp', {}))
      expect(seen.size).toBe(400)
    })
    for (let i = 400; i < 700; i++) send(announcement(`n${i}`, 'ftp', {}))
    await new Promise(done => setTimeout(done, 300))
    expect(seen.size).toBe(400)
  })
  it('reports an occupied port instead of failing', async () => {
    const port = await freePort()
    const blocker = createSocket('udp4')
    await new Promise<void>(done => { blocker.bind({ port, address: '0.0.0.0', exclusive: true }, done) })
    cleanup.push(() => new Promise<void>(done => { blocker.close(done) }))
    const { discovery, state } = setup(port)
    discovery.start()
    await eventually(() => expect(state.warnings).toEqual(['Service discovery is not available on this interface']))
    await new Promise(done => setTimeout(done, 200))
    expect(state.warnings).toHaveLength(1)
  })
})

describe('announcements', () => {
  const base = { type: 'ftp', fqdn: 'Files._ftp._tcp.local', target: 'box.local.', port: 21, txt: {} }
  it('sanitises everything', () => {
    expect(toHost(base)).toMatchObject({ hostname: 'box.local', nickname: 'Files' })
    expect(toHost({ ...base, fqdn: 'a\x07\u202eb._ftp._tcp.local' })!.nickname).toBe('ab')
    expect(toHost({ ...base, txt: { U: 'anonymous', path: 'pub/../../etc' } })).toMatchObject({ anonymous: true, defaultPath: '/etc' })
    expect(toHost({ ...base, txt: { path: '~/x' } })!.defaultPath).toBe('~/x')
    for (const txt of [{ u: 'a\nb', path: 'a\0' }, { u: undefined, path: '/' }, { u: 'x'.repeat(256) }]) expect(Object.keys(toHost({ ...base, txt })!)).toEqual(['uuid', 'protocol', 'hostname', 'port', 'nickname'])
    for (const target of ['', '.', 'user@evil', 'a/b', '-x y', 'a'.repeat(254), 'http://x']) expect(toHost({ ...base, target })).toBeUndefined()
    for (const port of [0, -1, 65536, NaN, 1.5]) expect(toHost({ ...base, port })).toBeUndefined()
    expect(toHost({ ...base, type: 'http' })).toBeUndefined()
  })
})
