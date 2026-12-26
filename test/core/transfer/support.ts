import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { expect } from 'vitest'
import type {
  AppPaths, CustomVersioning, Host, PreferenceStore, ProtocolDescriptor, ProtocolModule, Session, SessionFeatures, SessionPool, TransferPrompter, TransferPromptItem, TransferQueue,
  TransferRequest, TransferSnapshot,
} from '../../../src/core/contracts/index.ts'
import type { TransferDeps } from '../../../src/core/transfer/index.ts'
import { createTransferQueue } from '../../../src/core/transfer/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { throwIfAborted } from '../../../src/core/util/async.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { DEFAULTS } from '../../../src/shared/defaults.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { MemoryServer, memoryProtocol } from '../../support/memory.ts'

export function memoryPreferences(values: Record<string, string> = {}): PreferenceStore {
  const own: Record<string, string> = { ...values }
  const listeners = new Set<(key: string, value: string | undefined) => void>()
  const reader = layeredOptions(key => own[key], DEFAULTS)
  return {
    ...reader, all: () => ({ ...own }),
    set: async (key, value) => { if (value === undefined) delete own[key]; else own[key] = value; for (const l of listeners) l(key, value) },
    forHost: (host, descriptor) => layeredOptions(host.custom, descriptor.properties, reader.get),
    flush: async () => {}, onChange: l => { listeners.add(l); return () => { listeners.delete(l) } },
  }
}

function bound(target: Session, key: string | symbol): unknown { const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value }

/** Fails when an operation starts while a listing, download or other operation of the same session is still running. */
function exclusive(session: Session, violations: string[]): Session {
  let busy: string | undefined
  const enter = (name: string) => { if (busy) { violations.push(`${name} during ${busy}`); throw new BackendError('interoperability', `${name} during ${busy}`) } busy = name; return () => { busy = undefined } }
  const guardObject = (object: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(object).map(([name, value]) => {
    if (name === 'supported' || typeof value !== 'function') return [name, value && typeof value === 'object' && !Array.isArray(value) ? guardObject(value as Record<string, unknown>) : value]
    if (name === 'list') return [name, async function* (...args: unknown[]) { const leave = enter(name); try { yield* value(...args) } finally { leave() } }]
    if (name === 'read') return [name, async (...args: unknown[]) => {
      const leave = enter(name)
      try { const stream = await value(...args) as Readable; stream.once('close', leave); return stream } catch (e) { leave(); throw e }
    }]
    if (name === 'partSize') return [name, value]
    return [name, async (...args: unknown[]) => { const leave = enter(name); try { return await value(...args) } finally { leave() } }]
  }))
  return new Proxy(session, { get: (target, key) => key === 'features' ? guardObject(target.features as unknown as Record<string, unknown>) as unknown as SessionFeatures : key === 'concurrent' ? false : bound(target, key) })
}

export interface TestPool extends SessionPool { closed: boolean; busiest: number }

/** Leases one session per use, like the real pool does for sessions that are not concurrent. */
export function testPool(module: ProtocolModule, host: Host, descriptor: ProtocolDescriptor, size: number, options: { exclusive?: boolean; violations?: string[] } = {}): TestPool {
  const idle: Session[] = [], waiting: (() => void)[] = []
  let busy = 0
  const context = createTestContext()
  const pool: TestPool = {
    host, descriptor, size, closed: false, busiest: 0,
    async use(fn, o) {
      throwIfAborted(o?.signal)
      if (pool.closed) throw new BackendError('canceled')
      while (busy >= size) await new Promise<void>(r => waiting.push(r))
      busy++
      pool.busiest = Math.max(pool.busiest, busy)
      let session: Session | undefined
      try {
        throwIfAborted(o?.signal)
        session = idle.pop()
        if (!session) {
          const created = module.createSession(host, descriptor, context)
          await created.connect(o?.signal)
          session = options.exclusive ? exclusive(created, options.violations ?? []) : created
        }
        const result = await fn(session)
        if (session.connected && !pool.closed) idle.push(session); else await session.close()
        return result
      } catch (e) { await session?.close(); throw e } finally { busy--; waiting.shift()?.() }
    },
    async close() { pool.closed = true; await Promise.all(idle.splice(0).map(s => s.close())) },
  }
  return pool
}

export interface HarnessOptions {
  preferences?: Record<string, string>
  size?: number
  prompter?: Partial<TransferPrompter>
  /** Changes the features of every session. */
  features?: (features: SessionFeatures, session: Session) => SessionFeatures
  /** One operation per session at a time (default true). */
  exclusive?: boolean
  versioning?: CustomVersioning
  trash?: boolean
  resume?: boolean
  descriptor?: Partial<ProtocolDescriptor>
  /** Real protocols by host name. */
  modules?: Record<string, ProtocolModule>
  /** Uses the folder of an earlier harness: a restart of the program. */
  root?: string
  servers?: Record<string, MemoryServer>
  deps?: Partial<TransferDeps>
}

export interface Harness {
  root: string
  server: MemoryServer
  servers: Record<string, MemoryServer>
  queue: TransferQueue
  preferences: PreferenceStore
  paths: AppPaths
  pools: TestPool[]
  trashed: string[]
  notes: string[]
  logs: string[]
  events: TransferSnapshot[]
  removed: string[]
  prompts: { snapshot: TransferSnapshot; items: TransferPromptItem[] }[]
  failures: { file: string; error: BackendError }[]
  violations: string[]
  host(name?: string): Host
  local(...names: string[]): string
  /** Adds a transfer and waits for its end. */
  run(request: Partial<TransferRequest> & Pick<TransferRequest, 'kind' | 'roots'>): Promise<TransferSnapshot>
  close(): Promise<void>
}

const base = resolve('.tmp/transfer')

export function harness(options: HarnessOptions = {}): Harness {
  const root = options.root ?? join(base, randomUUID().slice(0, 8))
  const under = (name: string) => join(root, name)
  const paths: AppPaths = {
    support: root, bookmarks: under('bookmarks'), history: under('history'), profiles: under('profiles'), sessions: under('sessions'),
    transfers: under('transfers'), logs: under('logs'), temp: under('temp'), downloads: under('downloads'),
  }
  mkdirSync(under('local'), { recursive: true })
  const servers = options.servers ?? { a: new MemoryServer() }
  const preferences = memoryPreferences({ 'connection.retry.delay': '0.001', 'queue.connections.limit': String(options.size ?? 5), ...options.preferences })
  const h: Omit<Harness, 'queue'> = {
    root, server: Object.values(servers)[0]!, servers, preferences, paths, pools: [], trashed: [], notes: [], logs: [], events: [], removed: [], prompts: [], failures: [], violations: [],
    host: (name = Object.keys(servers)[0]!) => testHost(moduleOf(name).descriptors[0]!, { hostname: name, uuid: name }),
    local: (...names) => join(root, 'local', ...names),
    run: async request => { const { id } = await queue.add({ host: h.host(), ...request }); return queue.wait(id) },
    close: async () => { await queue.close(); expect(h.violations).toEqual([]) },
  }
  const moduleOf = (name: string): ProtocolModule => {
    const real = options.modules?.[name]
    if (real) return real
    const module = memoryProtocol(servers[name]!)
    const { features } = options
    const descriptors = module.descriptors.map(d => ({ ...d, ...options.descriptor }))
    if (!features) return { ...module, descriptors }
    return { ...module, descriptors, createSession: (host, descriptor, context) => {
      const session = module.createSession(host, descriptor, context)
      return new Proxy(session, { get: (target, key) => key === 'features' ? features(target.features, target) : bound(target, key) })
    } }
  }
  const log = (level: string) => (message: string, data?: Record<string, unknown>) => { h.logs.push(`${level} ${message} ${data ? JSON.stringify(data) : ''}`) }
  const queue = createTransferQueue({
    pool: async host => {
      const module = moduleOf(host.hostname)
      const pool = testPool(module, host, module.descriptors[0]!, options.size ?? 5, { exclusive: options.exclusive ?? true, violations: h.violations })
      h.pools.push(pool)
      return pool
    },
    prompter: {
      exists: async (snapshot, items) => { h.prompts.push({ snapshot, items }); return options.prompter?.exists?.(snapshot, items) ?? { action: 'overwrite', excluded: [] } },
      sync: async (snapshot, describe) => { h.prompts.push({ snapshot, items: describe('mirror') }); return options.prompter?.sync?.(snapshot, describe) ?? { action: 'mirror', excluded: [] } },
      failed: async (snapshot, file, error) => { h.failures.push({ file, error }); return options.prompter?.failed?.(snapshot, file, error) ?? 'continue' },
    },
    preferences, paths, resumeSupported: () => options.resume ?? true,
    versioning: options.versioning ?? { enabled: () => false, save: async () => undefined, list: async () => [], revert: async () => undefined },
    log: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
    notify: (title, body) => { h.notes.push(`${title}: ${body}`) },
    ...(options.trash && { trash: async (path: string) => { h.trashed.push(readFileSync(path, 'utf8')); rmSync(path) } }),
    ...options.deps,
  })
  queue.onChange((snapshot, removed) => { if (snapshot) h.events.push(snapshot); if (removed) h.removed.push(removed) })
  return { ...h, queue }
}

export function put(path: string, data: string | Buffer, modified?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
  if (modified !== undefined) setModified(path, modified)
}
export function setModified(path: string, modified: number): void { utimesSync(path, new Date(), new Date(modified)) }

/** Relative path -> contents of all files below a folder; folders end with a slash. */
export function tree(directory: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) { out[prefix + entry.name + '/'] = ''; Object.assign(out, tree(path, prefix + entry.name + '/')) }
    else out[prefix + entry.name] = readFileSync(path, 'utf8')
  }
  return out
}
export const modifiedOf = (path: string): number => Math.round(statSync(path).mtimeMs)

/** Files of a memory server below a folder. */
export function remoteTree(server: MemoryServer, directory = '/'): Record<string, string> {
  const from = directory === '/' ? '/' : directory + '/'
  return Object.fromEntries([...server.nodes].filter(([p]) => p !== '/' && p.startsWith(from)).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([p, n]) => [p.slice(from.length) + (n.type === 'directory' ? '/' : ''), n.type === 'symlink' ? `-> ${n.target}` : n.data.toString()]))
}

/**
 * Works like FTP and SFTP servers do: the target is emptied first, every chunk goes to its position at once, and what has
 * arrived stays there after a failure. Files are read as they are at the moment.
 */
export const gradual = (h: () => Pick<Harness, 'servers'>) => (f: SessionFeatures, session: Session): SessionFeatures => ({ ...f, read: async (p, o) => {
  const server = h().servers[session.host.hostname]!, from = o?.offset ?? 0
  await server.before?.('read', p.path)
  if (server.nodes.get(p.path)?.type !== 'file') throw new BackendError('not-found', undefined, { path: p.path })
  return Readable.from((async function* () {
    for (let at = from; ; at += 65536) {
      const chunk = server.nodes.get(p.path)?.data.subarray(at, Math.min(at + 65536, from + (o?.length ?? Infinity)))
      if (!chunk?.length) return
      yield Buffer.from(chunk)
      await new Promise(r => setTimeout(r, 1))
    }
  })(), { objectMode: false })
}, write: async (p, source, o) => {
  const server = h().servers[session.host.hostname]!
  await server.before?.('write', p.path)
  let position = o.append ? o.offset ?? 0 : 0
  if (!o.append) server.put(p.path, '', { modified: Date.now() })
  for await (const chunk of source as AsyncIterable<Buffer>) {
    const node = server.nodes.get(p.path)!, data = Buffer.alloc(Math.max(node.data.length, position + chunk.length))
    node.data.copy(data); chunk.copy(data, position)
    node.data = data; node.attributes.modified = Date.now()
    position += chunk.length
    await new Promise(r => setTimeout(r, 1))
  }
  throwIfAborted(o.signal)
  const node = server.nodes.get(p.path)!
  Object.assign(node.attributes, { ...(o.modified !== undefined && { modified: o.modified }), ...(o.mode !== undefined && { mode: o.mode }) })
  return { ref: { path: p.path, type: 'file' }, attributes: { ...node.attributes, size: node.data.length } }
} })

export async function until(condition: () => boolean, timeout = 5000): Promise<void> {
  for (const end = Date.now() + timeout; !condition();) { if (Date.now() > end) throw new Error('Timed out waiting for a condition'); await new Promise(r => setTimeout(r, 5)) }
}
