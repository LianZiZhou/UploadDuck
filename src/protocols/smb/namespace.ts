import { BackendError, isCanceled } from '../../core/errors.ts'
import { Fsctl, ioctl, NO_FILE, parseIoctl } from './messages.ts'
import { followLink } from './reparse.ts'
import { interruptible } from './server.ts'
import type { Server, Tree } from './server.ts'
import { hasStatus, Status } from './status.ts'
import { slice, utf16 } from './wire.ts'

/** Where a file really is, after resolution of DFS links and symbolic links. */
export interface Place {
  server: Server
  tree: Tree
  /** Path inside the share with backslashes; empty for its root. */
  name: string
  /** Path as seen by the user, for messages. */
  path: string
}

interface Link { prefix: string[]; target: string[]; expires: number }
const MAX_HOPS = 16
/** Targets of one referral that are tried. */
const MAX_TARGETS = 32
/** Seconds; a link has to outlive the operation that needs it. */
const MIN_TTL = 30
const same = (a: string | undefined, b: string | undefined): boolean => a?.toLowerCase() === b?.toLowerCase()
const startsWith = (path: string[], prefix: string[]): boolean => prefix.every((p, i) => same(p, path[i]))

/** Maps paths to servers and shares, following DFS referrals ([MS-DFSC]) and symbolic links. */
export class Namespace {
  readonly #primary: Server
  readonly #open: (host: string, signal: AbortSignal) => Promise<Server>
  readonly #dfs: boolean
  readonly #others = new Map<string, Promise<Server>>()
  readonly #connected = new Set<Server>()
  readonly #closing = new AbortController()
  #links: Link[] = []

  /** `open` connects to another server with the same login. */
  constructor(primary: Server, dfs: boolean, open: (host: string, signal: AbortSignal) => Promise<Server>) {
    this.#primary = primary
    this.#dfs = dfs
    this.#open = open
  }

  /**
   * Runs `fn` where the file is. It may run again when the server refers to another location. With `entry` it works on the
   * entry in its folder, like a deletion: this fails for DFS links, whose targets must not be mistaken for them.
   */
  async run<T>(path: string, names: string[], signal: AbortSignal | undefined, fn: (place: Place) => Promise<T>, entry = false): Promise<T> {
    let unc = [this.#primary.host, ...names]
    let forgotten = false
    for (let hops = 0; ; hops++) {
      let place: Place | undefined
      try {
        const { server, tree, location } = await this.#locate(unc, signal, entry)
        unc = location
        place = { server, tree, name: location.slice(2).join('\\'), path }
        return await fn(place)
      } catch (e) {
        if (!place || hops >= MAX_HOPS) throw e
        if (hasStatus(e, Status.PATH_NOT_COVERED) && this.#dfs) {
          const consumed = await this.#refer(place.server, unc, signal)
          if (!consumed) throw e
          if (entry && consumed === unc.length) throw new BackendError('unsupported', 'DFS links can only be changed on the server', { path, cause: e })
        } else if (hasStatus(e, Status.STOPPED_ON_SYMLINK)) {
          const target = followLink(unc, e.data)
          if (!same(target[0], unc[0])) throw new BackendError('unsupported', `The link points to another server (${target[0]})`, { path, cause: e })
          unc = target
        } else if (hasStatus(e, Status.NETWORK_NAME_DELETED) && !forgotten) {
          place.server.forget(place.tree)
          forgotten = true
        } else throw e
      }
    }
  }

  async #locate(unc: string[], signal: AbortSignal | undefined, entry: boolean): Promise<{ server: Server; tree: Tree; location: string[] }> {
    let location = unc
    for (let hops = 0; ; hops++) {
      location = this.#map(location, entry)
      const server = await interruptible(this.#server(location[0]!), signal)
      try {
        return { server, tree: await server.tree(location[1]!, signal), location }
      } catch (e) {
        // A domain controller knows the servers of a domain-based namespace.
        if (!hasStatus(e, Status.BAD_NETWORK_NAME) || hops >= MAX_HOPS || !this.#dfs || !server.supportsDfs || !await this.#refer(server, location.slice(0, 2), signal)) throw e
      }
    }
  }

  #map(unc: string[], entry: boolean): string[] {
    const now = Date.now()
    this.#links = this.#links.filter(l => l.expires > now)
    for (let hops = 0; hops < MAX_HOPS; hops++) {
      const link = this.#links.filter(l => startsWith(unc, l.prefix) && !(entry && l.prefix.length === unc.length)).sort((a, b) => b.prefix.length - a.prefix.length)[0]
      if (!link) break
      unc = [...link.target, ...unc.slice(link.prefix.length)]
    }
    return unc
  }

  async #server(host: string): Promise<Server> {
    if (same(host, this.#primary.host)) return this.#primary
    const key = host.toLowerCase()
    const known = this.#others.get(key)
    if (known && !(await known).closed) return known
    const server = this.#open(host, this.#closing.signal)
    this.#others.set(key, server)
    server.then(s => { this.#connected.add(s) }, () => {
      if (this.#others.get(key) === server) this.#others.delete(key)
      // The next attempt asks for the targets again and takes one that is available.
      this.#links = this.#links.filter(l => !same(l.target[0], host))
    })
    return server
  }

  /**
   * Asks for the targets of a DFS root or link and remembers the first one that is available. Returns the number of names that
   * lead to it, or 0.
   */
  async #refer(server: Server, unc: string[], signal: AbortSignal | undefined): Promise<number> {
    const path = `\\${unc.join('\\')}`
    const ipc = await server.tree('IPC$', signal)
    const operation = { ...ioctl(NO_FILE, Fsctl.DFS_GET_REFERRALS, Buffer.concat([Buffer.from([4, 0]), utf16(`${path}\0`)]), 65536), treeId: ipc.id, encrypt: ipc.encrypt }
    const { consumed, targets, ttl } = parseReferral(parseIoctl(await server.call(operation, path, { signal, note: path })))
    const prefix = path.slice(0, consumed).split('\\').filter(Boolean)
    let failure: unknown
    for (const t of targets) {
      const target = t.split('\\').filter(Boolean)
      if (target.length < 2 || target.length === prefix.length && startsWith(target, prefix)) continue
      try {
        await (await interruptible(this.#server(target[0]!), signal)).tree(target[1]!, signal)
      } catch (e) {
        if (isCanceled(e)) throw e
        failure ??= e
        continue
      }
      this.#links.push({ prefix, target, expires: Date.now() + Math.max(ttl, MIN_TTL) * 1000 })
      return prefix.length
    }
    if (failure) throw failure
    return 0
  }

  async close(): Promise<void> {
    this.#closing.abort()
    this.#others.clear()
    await Promise.all([...this.#connected].map(s => s.close()))
  }
}

/** RESP_GET_DFS_REFERRAL with entries of version 1 to 4. `consumed` counts characters, `ttl` seconds. */
export function parseReferral(data: Buffer): { consumed: number; targets: string[]; ttl: number } {
  const targets: string[] = []
  let ttl = 300
  const text = (at: number) => { let end = at; while (data.readUInt16LE(end)) end += 2; return data.toString('utf16le', at, end) }
  for (let i = 0, at = 8; i < Math.min(MAX_TARGETS, data.readUInt16LE(2)); i++) {
    const version = data.readUInt16LE(at), size = data.readUInt16LE(at + 2)
    slice(data, at, size)
    if (version === 1) targets.push(text(at + 8))
    else if (version === 2) { ttl = data.readUInt32LE(at + 12); targets.push(text(at + data.readUInt16LE(at + 20))) }
    // Entries that name domain controllers instead of targets carry this flag.
    else if (!(data.readUInt16LE(at + 6) & 2)) { ttl = data.readUInt32LE(at + 8); targets.push(text(at + data.readUInt16LE(at + 16))) }
    at += size
  }
  return { consumed: data.readUInt16LE(0) / 2, targets, ttl }
}
