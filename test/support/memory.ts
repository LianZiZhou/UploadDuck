import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { CopyFeature, DeleteFeature, Host, ItemAttributes, MoveFeature, MultipartFeature, MultipartUpload, PathRef, ProtocolModule, RemoteItem, SessionContext, SessionFeatures } from '../../src/core/contracts/index.ts'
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
  /** Offers uploads in parts with these limits, which are enforced. */
  multipart: Pick<MultipartFeature, 'minPartSize' | 'threshold' | 'partMultiple'> | undefined
  uploads = new Map<string, { upload: MultipartUpload; modified: number | undefined; parts: Map<number, Buffer> }>()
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
  /** `connected` is already false when `shutdown` runs. */
  #open = false
  constructor(server: MemoryServer, host: Host, descriptor: typeof memoryDescriptor, context: SessionContext) { super(host, descriptor, context); this.#server = server }
  protected async open(): Promise<void> { await this.#server.before?.('connect', '/'); this.#server.sessions++; this.#open = true }
  protected async shutdown(): Promise<void> { if (this.#open) { this.#open = false; this.#server.sessions-- } }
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

  #multipart(limits: NonNullable<MemoryServer['multipart']>): MultipartFeature {
    const { uploads, nodes } = this.#server
    const find = (u: MultipartUpload) => { const found = uploads.get(u.id); if (!found) throw new BackendError('not-found', 'No such upload'); return found }
    return {
      ...limits, maxParts: 10_000, parallel: true, partSize: size => Math.max(limits.minPartSize, Math.ceil(size / 10_000)),
      create: async (f, o) => {
        await this.#op('multipart-create', f.path, o.signal); this.#parent(f.path)
        const upload = { id: randomUUID(), file: f, createdAt: Date.now() }
        uploads.set(upload.id, { upload, modified: o.modified, parts: new Map() })
        return upload
      },
      pending: async (f, o) => { await this.#op('multipart-pending', f.path, o?.signal); return [...uploads.values()].map(u => u.upload).filter(u => u.file.path === f.path).reverse() },
      uploadPart: async (u, number, source, o) => {
        await this.#op('multipart-part', u.file.path, o.signal)
        const data = await readAll(source)
        throwIfAborted(o.signal)
        if (data.length !== o.size) throw new BackendError('interoperability', `Expected ${o.size} bytes, got ${data.length}`)
        find(u).parts.set(number, data)
        return { number, size: data.length }
      },
      listParts: async (u, o) => { await this.#op('multipart-list', u.file.path, o?.signal); return [...find(u).parts].map(([number, d]) => ({ number, size: d.length })) },
      complete: async (u, parts, o) => {
        await this.#op('multipart-complete', u.file.path, o?.signal)
        const { parts: stored, modified } = find(u)
        const list = parts.map(p => p.number).sort((a, b) => a - b).map(n => { const d = stored.get(n); if (!d) throw new BackendError('invalid-argument', `Part ${n} is missing`); return d })
        const { minPartSize, partMultiple } = limits
        const bad = list.slice(0, -1).some(d => d.length < minPartSize || (partMultiple === 'equal' ? d.length !== list[0]!.length : partMultiple !== undefined && d.length % partMultiple !== 0))
        if (bad) throw new BackendError('invalid-argument', 'Part size not accepted')
        nodes.set(u.file.path, { type: 'file', data: Buffer.concat(list), attributes: { modified: modified ?? Date.now(), mode: 0o644 } })
        uploads.delete(u.id)
        return { ref: { path: u.file.path, type: 'file' }, attributes: this.#item(u.file.path).attributes }
      },
      abort: async (u, o) => { await this.#op('multipart-abort', u.file.path, o?.signal); uploads.delete(u.id) },
    }
  }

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
      ...(server.multipart && { multipart: self.#multipart(server.multipart) }),
      permissions: { set: async (i, mode, o) => { const nodes = await self.#op('chmod', i.path, o?.signal); self.#item(i.path); nodes.get(i.path)!.attributes.mode = mode } },
      timestamps: { set: async (i, times, o) => { const nodes = await self.#op('utime', i.path, o?.signal); self.#item(i.path); if (times.modified !== undefined) nodes.get(i.path)!.attributes.modified = times.modified } },
    }
  }
}
export { basename, joinPath }
