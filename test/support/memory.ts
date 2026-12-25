import { Readable } from 'node:stream'
import type { CopyFeature, DeleteFeature, Host, ItemAttributes, MoveFeature, PathRef, ProtocolModule, RemoteItem, SessionContext, SessionFeatures } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { BaseSession } from '../../src/core/session/base.ts'
import { defineProtocol } from '../../src/core/session/descriptor.ts'
import { throwIfAborted } from '../../src/core/util/async.ts'
import { dirname, isDescendant, joinPath, basename, makeItem } from '../../src/core/util/paths.ts'
import { bufferStream, readAll } from '../../src/core/util/streams.ts'

interface Node { type: 'file' | 'directory' | 'symlink'; data: Buffer; attributes: ItemAttributes; target?: string }
/** Shared by all sessions of one test: a server in memory. */
export class MemoryServer {
  nodes = new Map<string, Node>([['/', { type: 'directory', data: Buffer.alloc(0), attributes: { mode: 0o755 } }]])
  sessions = 0
  /** Throw from here to inject failures. */
  before: ((operation: string, path: string) => void | Promise<void>) | undefined
  /** Delay per read chunk, ms. */
  latency = 0
  put(path: string, data: string | Buffer = '', attributes: ItemAttributes = {}): void {
    this.dir(dirname(path))
    this.nodes.set(path, { type: 'file', data: Buffer.from(data as string), attributes: { modified: Date.UTC(2024, 0, 2, 3, 4, 5), mode: 0o644, ...attributes } })
  }
  dir(path: string): void { if (!this.nodes.has(path)) { this.dir(dirname(path)); this.nodes.set(path, { type: 'directory', data: Buffer.alloc(0), attributes: { mode: 0o755, modified: Date.UTC(2024, 0, 2) } }) } }
  text(path: string): string | undefined { return this.nodes.get(path)?.data.toString() }
}

export const memoryDescriptor = defineProtocol({ id: 'memory', name: 'Memory', description: 'Memory (test server)', schemes: ['memory'], category: 'server', secure: true, defaultPort: 1 })

export function memoryProtocol(server: MemoryServer): ProtocolModule {
  return { descriptors: [memoryDescriptor], resumeUpload: true, createSession: (h, d, c) => new MemorySession(server, h, d, c) }
}

export class MemorySession extends BaseSession {
  readonly #server: MemoryServer
  constructor(server: MemoryServer, host: Host, descriptor: typeof memoryDescriptor, context: SessionContext) { super(host, descriptor, context); this.#server = server }
  protected async open(): Promise<void> { await this.#server.before?.('connect', '/'); this.#server.sessions++ }
  protected async shutdown(): Promise<void> { if (this.connected) this.#server.sessions-- }
  override get concurrent(): boolean { return true }

  #item(path: string): RemoteItem {
    const n = this.#server.nodes.get(path)
    if (!n) throw new BackendError('not-found', undefined, { path })
    return makeItem(path, n.type, { ...n.attributes, ...(n.type === 'file' && { size: n.data.length }) }, n.target === undefined ? {} : { linkTarget: n.target })
  }
  async #op(name: string, path: string, signal?: AbortSignal): Promise<Map<string, Node>> {
    throwIfAborted(signal)
    if (!this.connected) throw new BackendError('connection-lost')
    await this.#server.before?.(name, path)
    return this.#server.nodes
  }
  #parent(path: string): void { if (this.#server.nodes.get(dirname(path))?.type !== 'directory') throw new BackendError('not-found', 'Parent folder is missing', { path }) }
  #transfer(source: PathRef, target: PathRef, move: boolean, overwrite = false): RemoteItem {
    const nodes = this.#server.nodes
    this.#item(source.path); this.#parent(target.path)
    if (nodes.has(target.path) && !overwrite) throw new BackendError('conflict', undefined, { path: target.path })
    for (const [p, n] of [...nodes]) if (p === source.path || isDescendant(p, source.path)) {
      nodes.set(target.path + p.slice(source.path.length), { ...n, attributes: { ...n.attributes } })
      if (move) nodes.delete(p)
    }
    return this.#item(target.path)
  }

  readonly #move: MoveFeature = { recursive: true, supported: () => true, run: async (s, t, o) => { await this.#op('move', s.path, o?.signal); return this.#transfer(s, t, true, o?.overwrite) } }
  readonly #copy: CopyFeature = { recursive: true, supported: () => true, run: async (s, t, o) => { await this.#op('copy', s.path, o?.signal); return this.#transfer(s, t, false, o?.overwrite) } }
  readonly #delete: DeleteFeature = { recursive: true, run: async (items, o) => {
    for (const i of items) {
      const nodes = await this.#op('delete', i.path, o?.signal)
      this.#item(i.path)
      for (const p of [...nodes.keys()]) if (p === i.path || isDescendant(p, i.path)) nodes.delete(p)
      o?.onDeleted?.(i)
    }
  } }

  get features(): SessionFeatures {
    const self = this
    const server = this.#server
    return {
      home: async () => ({ path: '/', type: 'directory' }),
      async *list(directory, o) {
        const nodes = await self.#op('list', directory.path, o?.signal)
        if (self.#item(directory.path).type !== 'directory') throw new BackendError('not-found', undefined, { path: directory.path })
        const all = [...nodes.keys()].filter(p => p !== '/' && dirname(p) === directory.path).map(p => self.#item(p))
        for (let i = 0; i < all.length; i += 100) yield all.slice(i, i + 100)
      },
      stat: async (p, o) => { await self.#op('stat', p.path, o?.signal); return self.#item(p.path) },
      read: async (f, o) => {
        const nodes = await self.#op('read', f.path, o?.signal)
        if (self.#item(f.path).type !== 'file') throw new BackendError('not-found', undefined, { path: f.path })
        const from = o?.offset ?? 0
        const data = nodes.get(f.path)!.data.subarray(from, o?.length === undefined ? undefined : from + o.length)
        if (!server.latency) return bufferStream(Buffer.from(data))
        return Readable.from((async function* () { for (let i = 0; i < data.length; i += 65536) { await new Promise(r => setTimeout(r, server.latency)); yield data.subarray(i, i + 65536) } })(), { objectMode: false, ...(o?.signal && { signal: o.signal }) })
      },
      write: async (f, source, o) => {
        await self.#op('write', f.path, o.signal)
        self.#parent(f.path)
        const data = await readAll(source)
        throwIfAborted(o.signal)
        if (o.size !== undefined && data.length !== o.size) throw new BackendError('interoperability', `Expected ${o.size} bytes, got ${data.length}`)
        const before = o.append ? server.nodes.get(f.path)?.data.subarray(0, o.offset ?? 0) ?? Buffer.alloc(0) : Buffer.alloc(0)
        server.nodes.set(f.path, { type: 'file', data: Buffer.concat([before, data]), attributes: { modified: o.modified ?? Date.now(), mode: o.mode ?? 0o644, ...(o.metadata && { metadata: o.metadata }) } })
        return { ref: { path: f.path, type: 'file' }, attributes: self.#item(f.path).attributes }
      },
      mkdir: async (d, o) => {
        const nodes = await self.#op('mkdir', d.path, o?.signal)
        self.#parent(d.path)
        if (nodes.has(d.path)) throw new BackendError('conflict', undefined, { path: d.path })
        server.dir(d.path)
        return self.#item(d.path)
      },
      symlink: async (l, target, o) => { const nodes = await self.#op('symlink', l.path, o?.signal); nodes.set(l.path, { type: 'symlink', data: Buffer.alloc(0), attributes: {}, target }); return self.#item(l.path) },
      move: self.#move, copy: self.#copy, delete: self.#delete,
      permissions: { set: async (i, mode, o) => { const nodes = await self.#op('chmod', i.path, o?.signal); self.#item(i.path); nodes.get(i.path)!.attributes.mode = mode } },
      timestamps: { set: async (i, times, o) => { const nodes = await self.#op('utime', i.path, o?.signal); self.#item(i.path); if (times.modified !== undefined) nodes.get(i.path)!.attributes.modified = times.modified } },
    }
  }
}
export { basename, joinPath }
