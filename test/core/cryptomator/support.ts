import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import type { Session, SessionFeatures, VaultService } from '../../../src/core/contracts/index.ts'
import { createVaultService } from '../../../src/core/cryptomator/index.ts'
import { isFolder } from '../../../src/core/util/paths.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { memoryDescriptor, memoryProtocol, MemoryServer } from '../../support/memory.ts'

/** Passphrase of the vaults written by cryptofs, see fixtures/README.md. */
export const PASSPHRASE = 'correct horse battery staple'
export type FixtureName = 'v6' | 'v7' | 'v8-ctrmac' | 'v8-gcm' | 'uvf' | 'uvf-cryptolib'
const PASSPHRASES: Partial<Record<FixtureName, string>> = { uvf: 'password', 'uvf-cryptolib': 'correct horse' }
export interface FixtureNode { path: string; type: 'file' | 'directory' | 'symlink'; size?: number; sha256?: string; target?: string }
export const fixtureFile = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url))

/** Puts a vault onto the server and returns the clear-text nodes it has to contain. */
export function loadFixture(server: MemoryServer, name: FixtureName, root: string): FixtureNode[] {
  const { nodes, folders, files } = JSON.parse(gunzipSync(fixtureFile(name + '.json.gz')).toString()) as { nodes: FixtureNode[]; folders: string[]; files: Record<string, string> }
  server.dir(root)
  for (const f of folders) server.dir(`${root}/${f}`)
  for (const [path, data] of Object.entries(files)) server.put(`${root}/${path}`, Buffer.from(data, 'base64'))
  return nodes
}

export async function memorySession(server: MemoryServer): Promise<Session> {
  const session = memoryProtocol(server).createSession(testHost(memoryDescriptor), memoryDescriptor, createTestContext())
  await session.connect()
  return session
}
/** A session with other features, for instance those of an object store. */
export function altered(session: Session, change: (features: SessionFeatures) => SessionFeatures, concurrent = true): Session {
  return {
    host: session.host, descriptor: session.descriptor, concurrent,
    get connected() { return session.connected },
    get features() { return change(session.features) },
    connect: s => session.connect(s), close: () => session.close(),
  }
}
/** Object store: no rename, folders are not removed with their contents, and existing folders are created again. */
export const objectStore = (server: MemoryServer) => (f: SessionFeatures): SessionFeatures => {
  const { move: _, symlink: __, ...rest } = f
  return {
    ...rest,
    copy: { ...f.copy!, recursive: false },
    delete: { recursive: false, async run(items, options) {
      for (const i of items) {
        if ([...server.nodes.keys()].some(p => p.startsWith(i.path + '/'))) throw new Error('folder is not empty: ' + i.path)
        await f.delete!.run([i], options)
      }
    } },
    mkdir: async (d, o) => server.nodes.has(d.path) ? f.stat(d) : f.mkdir!(d, o),
  }
}
/** Takes other spellings for the same name, like Windows and macOS do. */
export const lenient = (server: MemoryServer) => (f: SessionFeatures): SessionFeatures => {
  const plain = (name: string) => name.toLowerCase().replace(/\u200d/g, '').replace(/:.+$/, '').replace(/[. ]+$/, '')
  const same = (a: string, b: string) => plain(a) === plain(b)
  const real = <T extends { path: string }>(ref: T): T => {
    let at = ''
    for (const name of ref.path.split('/').slice(1)) at += '/' + ([...server.nodes.keys()].find(p => p.slice(0, p.lastIndexOf('/')) === at && same(p.slice(p.lastIndexOf('/') + 1), name))?.slice(at.length + 1) ?? name)
    return { ...ref, path: at || '/' }
  }
  /** Answers in the spelling that was asked for. */
  const named = <T extends { path: string }>(item: T, as: { path: string }): T => ({ ...item, path: as.path })
  return {
    ...f,
    async *list(d, o) { const r = real(d); for await (const c of f.list(r, o)) yield c.map(i => ({ ...i, path: (d.path === '/' ? '' : d.path) + '/' + i.name })) },
    stat: async (p, o) => named(await f.stat(real(p), o), p), read: (p, o) => f.read(real(p), o),
    write: async (p, s, o) => { const r = await f.write!(real(p), s, o); return { ...r, ref: named(r.ref, p) } }, mkdir: async (p, o) => named(await f.mkdir!(real(p), o), p),
    move: { ...f.move!, run: async (a, b, o) => named(await f.move!.run(real(a), real(b), o), b) }, copy: { ...f.copy!, run: async (a, b, o) => named(await f.copy!.run(real(a), real(b), o), b) },
    delete: { ...f.delete!, run: (items, o) => f.delete!.run(items.map(real), o) },
  }
}
/** Fails when an operation starts before the previous one has ended, which would break FTP connections. */
export function exclusive(session: Session): Session {
  let busy = ''
  const start = (name: string) => { if (busy) throw new Error(`${name} overlaps ${busy}`); busy = name }
  const single = <A extends unknown[], R>(name: string, fn: (...a: A) => Promise<R>) => async (...a: A) => { start(name); try { return await fn(...a) } finally { busy = '' } }
  return altered(session, f => ({
    ...f,
    async *list(...a) { start('list ' + a[0].path); try { yield* f.list(...a) } finally { busy = '' } },
    async read(...a) {
      start('read ' + a[0].path)
      try { return (await f.read(...a)).once('close', () => { busy = '' }) } catch (e) { busy = ''; throw e }
    },
    stat: single('stat', f.stat), write: single('write', f.write!), mkdir: single('mkdir', f.mkdir!),
    move: { ...f.move!, run: single('move', f.move!.run) }, copy: { ...f.copy!, run: single('copy', f.copy!.run) }, delete: { ...f.delete!, run: single('delete', f.delete!.run) },
  }), false)
}

export interface Opened { server: MemoryServer; service: VaultService; raw: Session; session: Session }
/** A server with a vault written by us at `/vault`. */
export async function newVault(options: { format?: 7 | 8; server?: MemoryServer; raw?: (s: Session, server: MemoryServer) => Session } = {}): Promise<Opened> {
  const server = options.server ?? new MemoryServer()
  const session = await memorySession(server)
  const raw = options.raw?.(session, server) ?? session
  const service = createVaultService()
  await service.create(raw, folder('/vault'), PASSPHRASE, { format: options.format ?? 8 })
  return { server, service, raw, session: service.wrap(raw) }
}
/** A server with a vault written by somebody else at `/vault`. */
export async function openFixture(name: FixtureName, change: (s: Session) => Session = s => s): Promise<Opened & { nodes: FixtureNode[] }> {
  const server = new MemoryServer()
  const nodes = loadFixture(server, name, '/vault')
  const raw = change(await memorySession(server))
  const service = createVaultService()
  await service.unlock(raw, folder('/vault'), PASSPHRASES[name] ?? PASSPHRASE)
  return { server, service, raw, session: service.wrap(raw), nodes }
}

export async function put(session: Session, path: string, data: string | Buffer): Promise<void> {
  const b = Buffer.from(data as string)
  await session.features.write!(file(path), bufferStream(b), { size: b.length })
}
export async function get(session: Session, path: string, options?: { offset?: number; length?: number }): Promise<Buffer> {
  return readAll(await session.features.read(file(path), options))
}
export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
/** Byte `i` is `i % 251`. */
export const pattern = (size: number) => Buffer.from(Uint8Array.from({ length: size }, (_, i) => i % 251))
/** Everything below `path`, sorted like the listings of the fixtures. */
export async function dump(session: Session, path: string): Promise<FixtureNode[]> {
  const out: FixtureNode[] = []
  const items = (await listAll(session, folder(path))).sort((a, b) => (a.path < b.path ? -1 : 1))
  for (const i of items) {
    const relative = i.path.slice('/vault'.length)
    if (i.type === 'symlink') { out.push({ path: relative, type: 'symlink', target: i.linkTarget! }); continue }
    if (isFolder(i)) { out.push({ path: relative, type: 'directory' }, ...await dump(session, i.path)); continue }
    out.push({ path: relative, type: 'file', size: i.attributes.size!, sha256: sha256(await readAll(await session.features.read(i))) })
  }
  return out
}
export const byPath = (nodes: FixtureNode[]) => [...nodes].sort((a, b) => (a.path < b.path ? -1 : 1))
