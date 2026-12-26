import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Host, ProtocolDescriptor, Session, SessionPool } from '../../../src/core/contracts/index.ts'
import { createSessionPool } from '../../../src/core/session/pool.ts'
import { protocol as ftp } from '../../../src/protocols/ftp/index.ts'
import { protocol as sftp } from '../../../src/protocols/sftp/index.ts'
import { hasPython, startServer as startFtp } from '../../protocols/ftp/pyftpd.ts'
import { createSession as ftpSession } from '../../protocols/ftp/support.ts'
import { createSession as s3Session, startPeer } from '../../protocols/s3/peer.ts'
import { sftpContext, sftpSession, startServer as startSftp, temporaryFolder } from '../../protocols/sftp/server.ts'
import { createSession as davSession, startWsgidav } from '../../protocols/webdav/servers.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, memoryPreferences, modifiedOf, put, tree, until } from './support.ts'

const MiB = 1024 * 1024
const log = { debug() {}, info() {}, warn() {}, error() {} }

/** A server written by others, with the real protocol and the real pool. */
interface Peer { descriptor: ProtocolDescriptor; host: Host; create(host: Host): Session; /** Writable folder. */ root: string; stop(): Promise<void> }
const peers: Record<string, () => Promise<Peer>> = {
  'FTP (pyftpdlib)': async () => {
    const server = await startFtp(), make = (host: Partial<Host>) => ftpSession('ftp', { ...host, port: server.port }).session, { host, descriptor } = make({ uuid: 'ftp' })
    return { descriptor, host, create: make, root: '', stop: server.stop }
  },
  'FTPS (pyftpdlib)': async () => {
    const server = await startFtp({ tls: 'explicit', tlsRequired: true, requireReuse: true }), make = (host: Partial<Host>) => ftpSession('ftps', { ...host, port: server.port }).session, { host, descriptor } = make({ uuid: 'ftps' })
    return { descriptor, host, create: make, root: '', stop: server.stop }
  },
  'SFTP (asyncssh)': async () => {
    const folder = temporaryFolder('transfer'), server = await startSftp({ root: folder.path, password: 'secret' })
    const make = (host: Partial<Host>) => sftpSession(server.port, sftpContext({ credentials: { username: 'user', password: 'secret' } }), { ...host, port: server.port }), { host, descriptor } = make({ uuid: 'sftp' })
    return { descriptor, host, create: make, root: '', stop: async () => { await server.stop(); await folder.remove() } }
  },
  'WebDAV (wsgidav)': async () => {
    const server = await startWsgidav('anonymous'), make = (host: Partial<Host>) => davSession(server.port, { host: { ...host, port: server.port } }).session, { host, descriptor } = make({ uuid: 'dav' })
    return { descriptor, host, create: make, root: '', stop: server.stop }
  },
  'S3 (moto)': async () => {
    const server = await startPeer(), make = (host: Partial<Host>) => s3Session(server.port, { host, options: { 's3.upload.multipart.threshold': String(6 * MiB), 's3.upload.multipart.size': String(5 * MiB) } }).session, first = make({ uuid: 's3', region: 'eu-west-1' })
    await first.connect()
    await first.features.mkdir!({ path: '/uploadduck-transfer', type: 'volume' })
    await first.close()
    return { descriptor: first.descriptor, host: first.host, create: make, root: '/uploadduck-transfer', stop: server.stop }
  },
}
const resumes = (id: string) => ({ [ftp.descriptors[0]!.id]: ftp.resumeUpload, [ftp.descriptors[1]?.id ?? '']: ftp.resumeUpload, [sftp.descriptors[0]!.id]: sftp.resumeUpload, dav: true })[id] ?? false

const started: Peer[] = []
const poolPreferences = memoryPreferences({ 'connection.timeout.seconds': '20' })
function start(options: HarnessOptions = {}): Harness {
  return harness({ ...options, preferences: { 'connection.timeout.seconds': '20', 'connection.retry': '3', ...options.preferences }, deps: {
    resumeSupported: resumes,
    pool: async (host): Promise<SessionPool> => {
      const peer = started.find(p => p.host.uuid === host.uuid)!
      return createSessionPool({ host, descriptor: peer.descriptor, size: 4, preferences: poolPreferences, log, factory: async h => peer.create(h) })
    },
  } })
}
const big = randomBytes(13 * MiB + 321)
const md5 = (data: Buffer) => createHash('md5').update(data).digest('hex')
const same = (path: string) => expect(md5(readFileSync(path))).toBe(md5(big))

describe.skipIf(!hasPython)('independent servers', () => {
  for (const [name, open] of Object.entries(peers)) {
    describe(name, () => {
      let peer: Peer, h: Harness
      beforeAll(async () => { peer = await open(); started.push(peer); h = start() })
      afterAll(async () => { await h?.close(); await peer?.stop(); if (h) rmSync(h.root, { recursive: true, force: true }) })
      const at = (path: string, type: 'file' | 'directory') => ({ path: `${peer.root}/${path}`, type })

      it('uploads a tree, finds nothing to synchronise, and downloads the same tree', async () => {
        const when = Date.UTC(2023, 4, 5, 6, 7, 8)
        const files: Record<string, string> = { 'a.txt': 'a', 'empty': '', 'ümläut & more/中文 +%20.txt': 'names', 'sub/deep/c.txt': 'c'.repeat(100_000) }
        for (const [n, d] of Object.entries(files)) put(h.local('up', ...n.split('/')), d, when)
        for (let i = 0; i < 60; i++) put(h.local('up', 'many', `${i}.txt`), `file ${i}`, when)
        const up = await h.run({ kind: 'upload', host: peer.host, roots: [{ remote: at('tree', 'directory'), local: h.local('up') }] })
        expect([up.state, up.error, up.files]).toEqual(['complete', undefined, { done: 64, failed: 0, skipped: 0, total: 64 }])
        const sync = await h.run({ kind: 'sync', host: peer.host, roots: [{ remote: at('tree', 'directory'), local: h.local('up') }] })
        expect([sync.state, sync.error, sync.files.total]).toEqual(['complete', undefined, 0])
        expect(h.prompts).toHaveLength(0)
        const down = await h.run({ kind: 'download', host: peer.host, roots: [{ remote: at('tree', 'directory'), local: h.local('down') }] })
        expect([down.state, down.error, down.files.done]).toEqual(['complete', undefined, 64])
        expect(tree(h.local('down'))).toEqual(tree(h.local('up')))
        if (!['s3', 'dav'].includes(peer.host.protocol)) expect(Math.abs(modifiedOf(h.local('down', 'a.txt')) - when)).toBeLessThan(1000)
      }, 60_000)

      it('applies the action for existing files', async () => {
        const roots = [{ remote: at('exists.txt', 'file'), local: h.local('exists.txt') }]
        put(h.local('exists.txt'), 'first')
        await h.run({ kind: 'upload', host: peer.host, roots })
        put(h.local('exists.txt'), 'second!')
        expect((await h.run({ kind: 'upload', host: peer.host, roots, exists: 'skip' })).files.skipped).toBe(1)
        expect((await h.run({ kind: 'upload', host: peer.host, roots, exists: 'rename-existing' })).state).toBe('complete')
        const item = await withSession(peer, s => s.features.stat(at('exists.txt', 'file')))
        expect(item.attributes.size).toBe(7)
        await h.preferences.set('queue.upload.file.temporary', 'true')
        put(h.local('exists.txt'), 'third time')
        expect((await h.run({ kind: 'upload', host: peer.host, roots, exists: 'overwrite' })).state).toBe('complete')
        await h.preferences.set('queue.upload.file.temporary', undefined)
        expect((await h.run({ kind: 'download', host: peer.host, roots, exists: 'overwrite' })).state).toBe('complete')
        expect(readFileSync(h.local('exists.txt'), 'utf8')).toBe('third time')
      }, 60_000)

      it('synchronises in both directions, and never downloads what an interrupted run has left', async () => {
        const roots = [{ remote: at('sync', 'directory'), local: h.local('sync') }], t1 = Date.UTC(2023, 4, 5, 6, 7, 8)
        const large = randomBytes(9 * MiB), sync = () => ({ kind: 'sync' as const, sync: 'mirror' as const, host: peer.host, roots })
        put(h.local('sync', 'a.txt'), 'first', t1); put(h.local('sync', 'large.bin'), 'small', t1); put(h.local('sync', 'sub', 'b.txt'), 'b', t1)
        expect((await h.run(sync())).files).toMatchObject({ done: 3, failed: 0 })
        // The confirmation before a file is replaced has to recognise it, although it is read in another way than the listing.
        put(h.local('sync', 'a.txt'), 'second version', Date.UTC(2100, 0, 1)); put(h.local('sync', 'large.bin'), large, Date.UTC(2100, 0, 1))
        const { id } = await h.queue.add({ ...sync(), bandwidth: 6 * MiB })
        await until(() => h.queue.list().find(t => t.id === id)!.transferred > 4 * MiB, 30_000)
        await h.queue.stop(id)
        const again = await h.run(sync())
        expect([again.state, again.error]).toEqual(['complete', undefined])
        expect(md5(readFileSync(h.local('sync', 'large.bin')))).toBe(md5(large))
        expect((await h.run({ kind: 'download', host: peer.host, roots: [{ remote: at('sync', 'directory'), local: h.local('copy') }] })).state).toBe('complete')
        expect(readFileSync(h.local('copy', 'large.bin')).equals(large)).toBe(true)
        expect(readFileSync(h.local('copy', 'a.txt'), 'utf8')).toBe('second version')
        expect(Object.keys(tree(h.local('copy')))).toEqual(['a.txt', 'large.bin', 'sub/', 'sub/b.txt'])
      }, 90_000)

      it('keeps the permissions of files that a synchronisation replaces', async t => {
        const first = await withSession(peer, async s => ({ mode: s.features.permissions !== undefined }))
        if (!first.mode) return t.skip()
        const roots = [{ remote: at('modes', 'directory'), local: h.local('modes') }], sync = () => h.run({ kind: 'sync', sync: 'mirror', host: peer.host, roots })
        put(h.local('modes', 'run.sh'), 'first', Date.UTC(2023, 4, 5))
        expect((await sync()).state).toBe('complete')
        await withSession(peer, s => s.features.permissions!.set(at('modes/run.sh', 'file'), 0o755))
        put(h.local('modes', 'run.sh'), 'second version', Date.UTC(2100, 0, 1))
        await h.preferences.set('queue.upload.permissions.default', 'true')
        // The peers remember permissions by path, unlike a file system. So the new file is asked before it takes the old place.
        const renamed: (number | undefined)[] = [], create = peer.create
        peer.create = host => {
          const session = create(host)
          return new Proxy(session, { get(target, key) {
            const value: unknown = Reflect.get(target, key, target)
            if (key !== 'features') return typeof value === 'function' ? value.bind(target) as unknown : value
            const { features } = target
            return { ...features, move: { ...features.move!, run: async (from, to, o) => { renamed.push((await features.stat(from)).attributes.mode); return features.move!.run(from, to, o) } } } satisfies Session['features']
          } })
        }
        try { expect((await sync()).state).toBe('complete') } finally { peer.create = create; await h.preferences.set('queue.upload.permissions.default', undefined) }
        expect(renamed).toEqual([0o755])
        expect((await withSession(peer, s => s.features.stat(at('modes/run.sh', 'file')))).attributes).toMatchObject({ size: 14, mode: 0o755 })
      }, 60_000)

      it('continues a large upload and a large download after a stop', async () => {
        put(h.local('big.bin'), big)
        const events = h.events
        // Parts of an upload are continued as a whole; one after the other, the first ones are complete at the stop.
        const host: Host = { ...peer.host, ...(peer.host.protocol === 's3' && { transferMode: 'single' }) }
        for (const [kind, local] of [['upload', h.local('big.bin')], ['download', h.local('back.bin')]] as const) {
          const { id } = await h.queue.add({ kind, host, bandwidth: 12 * MiB, roots: [{ remote: at('big.bin', 'file'), local }] })
          await until(() => h.queue.list().find(t => t.id === id)!.transferred > 11 * MiB, 30_000)
          await h.queue.stop(id)
          expect(h.queue.list().find(t => t.id === id)!.state).toBe('stopped')
          events.length = 0
          h.queue.setBandwidth(id, 6 * MiB)
          await h.queue.restart(id, 'resume')
          const t = await h.queue.wait(id)
          expect([kind, t.state, t.error, t.transferred]).toEqual([kind, 'complete', undefined, big.length])
          // Continued instead of started over: an early event already counts what had been transferred before. WsgiDAV refuses to
          // continue uploads.
          if (kind === 'download' || peer.host.protocol !== 'dav') expect(events.find(e => e.state === 'running' && e.transferred > 0)?.transferred ?? big.length).toBeGreaterThan(2.5 * MiB)
        }
        same(h.local('back.bin'))
      }, 90_000)
    })
  }

  it('copies between different servers', async () => {
    const [a, b] = [await peers['FTP (pyftpdlib)']!(), await peers['SFTP (asyncssh)']!()]
    a.host = { ...a.host, uuid: 'copy-ftp' }; b.host = { ...b.host, uuid: 'copy-sftp' }
    started.push(a, b)
    const h = start()
    try {
      put(h.local('src', 'big.bin'), big); put(h.local('src', 'sub', 'x.txt'), 'x')
      expect((await h.run({ kind: 'upload', host: a.host, roots: [{ remote: { path: '/src', type: 'directory' }, local: h.local('src') }] })).state).toBe('complete')
      const there = await h.run({ kind: 'copy', host: a.host, targetHost: b.host, roots: [{ remote: { path: '/src', type: 'directory' }, target: { path: '/dst', type: 'directory' } }] })
      expect([there.state, there.error, there.files.done]).toEqual(['complete', undefined, 2])
      // FTP sessions cannot copy and serve one operation at a time.
      const within = await h.run({ kind: 'copy', host: a.host, roots: [{ remote: { path: '/src', type: 'directory' }, target: { path: '/again', type: 'directory' } }] })
      expect([within.state, within.error, within.files.done]).toEqual(['complete', undefined, 2])
      for (const [host, path] of [[b.host, '/dst'], [a.host, '/again']] as const) {
        expect((await h.run({ kind: 'download', host, exists: 'overwrite', roots: [{ remote: { path, type: 'directory' }, local: h.local('back') }] })).state).toBe('complete')
        same(h.local('back', 'big.bin'))
      }
    } finally { await h.close(); await a.stop(); await b.stop(); rmSync(h.root, { recursive: true, force: true }) }
  }, 90_000)
})

async function withSession<T>(peer: Peer, fn: (s: Session) => Promise<T>): Promise<T> {
  const session = peer.create(peer.host)
  await session.connect()
  try { return await fn(session) } finally { await session.close() }
}
