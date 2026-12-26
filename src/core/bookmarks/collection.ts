import { createHash, randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import type { FSWatcher, Stats } from 'node:fs'
import { lstat, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Logger } from '../contracts/context.ts'
import type { Host } from '../contracts/host.ts'
import type { HostCollection } from '../contracts/services.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { buildPlist } from '../plist/index.ts'
import type { PlistDict } from '../plist/index.ts'
import { patiently, readOptional, writeFileAtomic } from '../preferences/files.ts'
import { Mutex } from '../util/async.ts'
import { buildDuck, parseDuck, readDuckDict } from './duck.ts'

export interface HostCollectionOptions {
  log?: Logger
  /** A bookmark file cannot be understood. It is left alone and does not appear in the list. */
  onDamaged?: (path: string) => void
}
export interface CollectionBehaviour extends HostCollectionOptions {
  /** Keeps the newest entries first, up to this number, and one entry per server. The order cannot be changed. */
  recent?: number
}

/** `own` is the identifier in the file, which may be missing or used twice. */
interface Entry { path: string; version: string; own: string; dict: PlistDict; host: Host }

const ORDER_FILE = 'order.json'
/** Several events belong to one change; files may still be incomplete at the first one. */
const SETTLE_MS = 150
/** Files in use by another program are tried again after 1, 2, 4 ... seconds. */
const MAX_RETRIES = 6
/** Other programs may need this long to finish a file. A damaged one is only reported when it was not written since. */
const PATIENCE_MS = 1000

/** A folder of `.duck` files, one per host. Other programs may change it at any time, so every change starts with a look at the folder. */
export function createCollection(directory: string, { log, onDamaged, recent }: CollectionBehaviour): HostCollection {
  const mutex = new Mutex()
  const listeners = new Set<() => void>()
  /** By file path. */
  let entries = new Map<string, Entry>()
  /** Names of all bookmark files at the last look. */
  let names = new Set<string>()
  /** Files that are no bookmarks, by path, with the time of the last write. It is infinite once they are reported. */
  let damaged = new Map<string, { version: string; since: number }>()
  /** Files that exist but cannot be read at the moment. */
  let unreadable = new Set<string>()
  let order: string[] = []
  let hosts: Host[] = []
  let watcher: FSWatcher | undefined
  /** File number of the watched folder. */
  let watched: number | undefined
  let timer: NodeJS.Timeout | undefined
  let retries = 0
  let open = false

  const entryOf = (uuid: string) => [...entries.values()].find(e => e.host.uuid === uuid)

  /** Recomputes the sorted list and reports whether it changed. */
  const publish = (): void => {
    const next = [...entries.values()].map(e => e.host)
    if (recent === undefined) {
      const rank = new Map(order.map((uuid, i) => [uuid, i]))
      const label = (host: Host) => host.nickname || host.hostname
      next.sort((a, b) => (rank.get(a.uuid) ?? Infinity) - (rank.get(b.uuid) ?? Infinity) || label(a).localeCompare(label(b)))
    } else next.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
    if (isDeepStrictEqual(next, hosts)) return
    hosts = next
    for (const listener of [...listeners]) listener()
  }

  /**
   * Brings the entries in line with the folder. Only changed files are read again. A change of single bookmarks passes their
   * identifiers: then the other files are only looked at when a file was added or removed.
   */
  const refresh = async (uuids?: string[]): Promise<void> => {
    const present = (await readdir(directory)).filter(n => n.toLowerCase().endsWith('.duck'))
    order = await readOptional(join(directory, ORDER_FILE)).then(text => text === undefined ? [] : parseOrder(text) ?? order, () => order)
    if (uuids && !unreadable.size && present.length === names.size && present.every(name => names.has(name))) {
      const current = await Promise.all(uuids.map(async uuid => {
        const entry = entryOf(uuid)
        return !entry || await stat(entry.path).then(info => versionOf(info) === entry.version, () => false)
      }))
      if (current.every(Boolean)) return
    }
    await scan(present.sort())
    names = new Set(present)
  }
  const scan = async (present: string[]): Promise<void> => {
    const found: Entry[] = []
    const broken = new Map<string, { version: string; since: number }>()
    const busy = new Set<string>()
    for (const name of present) {
      const path = join(directory, name)
      const known = entries.get(path)
      let version = ''
      let written = 0
      try {
        const info = await stat(path)
        if (!info.isFile()) continue
        version = versionOf(info)
        written = Math.min(info.mtimeMs, Date.now())
        const seen = damaged.get(path)
        if (seen?.version === version) {
          const report = Date.now() - seen.since >= PATIENCE_MS
          broken.set(path, report ? { version, since: Infinity } : seen)
          if (report) onDamaged?.(path)
          continue
        }
        if (known?.version === version) { found.push(known); continue }
        const dict = await readDuckDict(path)
        const host = parseDuck(dict)
        found.push({ path, version, own: host.uuid, dict, host })
      } catch (e) {
        const { code, message } = toBackendError(e)
        if (code === 'local-not-found') continue
        if (code === 'invalid-argument') {
          log?.warn('Skip damaged bookmark', { file: name, reason: message })
          const report = Date.now() - written >= PATIENCE_MS
          broken.set(path, { version, since: report ? Infinity : written })
          if (report) onDamaged?.(path)
          continue
        }
        if (!unreadable.has(path)) log?.warn('Cannot read bookmark', { file: name, reason: message })
        busy.add(path)
        if (known) found.push(known)
      }
    }
    // Copies made in the file manager share an identifier. It belongs to the file named after it, else to the shortest name.
    const rank = (e: Entry) => basename(e.path) === fileName(e.own) ? 0 : basename(e.path).length
    const uuids = new Set<string>()
    entries = new Map(found.sort((a, b) => rank(a) - rank(b)).map(e => {
      const uuid = e.own && !uuids.has(e.own) ? e.own : uuidOf(basename(e.path))
      uuids.add(uuid)
      return [e.path, { ...e, host: { ...e.host, uuid } }]
    }))
    damaged = broken
    unreadable = busy
    if (!busy.size) retries = 0
    if (!open) return
    if (busy.size && retries < MAX_RETRIES) schedule(1000 * 2 ** retries++)
    else if ([...broken.values()].some(b => b.since < Infinity)) schedule(PATIENCE_MS)
  }

  const store = async (path: string, host: Host, original?: PlistDict): Promise<void> => {
    if (unreadable.has(path)) throw new BackendError('local-io', 'The bookmark file is in use by another program', { path })
    const dict = buildDuck(host, original)
    await writeFileAtomic(path, buildPlist(dict))
    names.add(basename(path))
    entries.set(path, { path, version: versionOf(await stat(path)), own: host.uuid, dict, host: { ...parseDuck(dict), uuid: host.uuid } })
  }
  /** The usual name can be taken by a damaged file or, after a manual change, by another bookmark. */
  const freePath = async (uuid: string): Promise<string> => {
    for (let i = 1; ; i++) {
      const path = join(directory, i === 1 ? fileName(uuid) : fileName(uuid).replace('.duck', ` (${i}).duck`))
      const free = await lstat(path).then(() => false, e => { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true; throw toBackendError(e, { path, fallback: 'local-io' }) })
      if (free) return path
    }
  }
  const drop = async (removed: Entry[]): Promise<void> => {
    for (const { path } of removed) {
      await rm(path, { force: true, maxRetries: 5, retryDelay: 50 }).catch(e => { throw toBackendError(e, { path, fallback: 'local-io' }) })
      names.delete(basename(path))
      entries.delete(path)
    }
  }
  const storeOrder = async (uuids: string[]): Promise<void> => {
    if (recent !== undefined || isDeepStrictEqual(uuids, order)) return
    await writeFileAtomic(join(directory, ORDER_FILE), JSON.stringify(uuids, null, 2) + '\n')
    order = uuids
  }
  /** Current order with new bookmarks at the end. Keeps the place of files that cannot be read now. */
  const extended = (added: string[]) => [...new Set([...order, ...hosts.map(h => h.uuid), ...added])]

  /** Runs a change of the given bookmarks and publishes whatever part of it succeeded. */
  const change = <T>(uuids: string[] | undefined, fn: () => Promise<T>): Promise<T> => mutex.run(async () => {
    try {
      await refresh(uuids).catch(() => {
        // On Windows a removed folder stays in place, without access, as long as it is watched.
        stopWatching()
        return patiently(10, () => refresh(uuids))
      // A missing folder is created by the first write.
      }).catch(e => { if (toBackendError(e).code !== 'local-not-found') throw toBackendError(e, { path: directory, fallback: 'local-io' }) })
      publish()
      return await fn()
    } finally {
      publish()
      await watchFolder()
    }
  })

  const reload = () => { void change(undefined, async () => {}).catch(e => { log?.warn('Cannot read bookmarks', { directory, reason: toBackendError(e).message }) }) }
  const schedule = (delay: number) => { clearTimeout(timer); timer = setTimeout(reload, delay).unref() }
  const stopWatching = () => { watcher?.close(); watcher = undefined }
  /** Not every system reports that the watched folder was removed, and a new one of the same name needs a new watcher. */
  const watchFolder = async (): Promise<void> => {
    const id = await stat(directory).then(info => info.ino, () => undefined)
    if (!open || watcher && id === watched) return
    stopWatching()
    if (id === undefined) return
    try {
      const current = watcher = watch(directory, { persistent: false }, () => schedule(SETTLE_MS))
      watched = id
      current.on('error', () => { current.close(); if (watcher === current) watcher = undefined })
    } catch (e) { log?.warn('Cannot watch bookmarks', { directory, reason: toBackendError(e).message }) }
  }

  return {
    list: () => structuredClone(hosts),
    get: uuid => structuredClone(hosts.find(h => h.uuid === uuid)),
    async load() {
      await mkdir(directory, { recursive: true, mode: 0o700 }).catch(e => { throw toBackendError(e, { path: directory, fallback: 'local-io' }) })
      open = true
      // Before the first look, so that nothing in between is missed.
      await watchFolder()
      await change(undefined, async () => {})
    },
    close() {
      open = false
      clearTimeout(timer)
      stopWatching()
      listeners.clear()
    },
    save: input => change([input.uuid], async () => {
      const host: Host = { ...structuredClone(input), uuid: input.uuid || randomUUID(), ...(recent !== undefined && { lastAccessed: Date.now() }) }
      const existing = entryOf(host.uuid)
      const path = existing?.path ?? await freePath(host.uuid)
      await store(path, host, existing?.dict)
      if (recent !== undefined) {
        const others = [...entries.values()].filter(e => e.path !== path).sort((a, b) => (b.host.lastAccessed ?? 0) - (a.host.lastAccessed ?? 0))
        const same = others.filter(e => isDeepStrictEqual(connection(e.host), connection(host)))
        await drop([...same, ...others.filter(e => !same.includes(e)).slice(Math.max(0, recent - 1))])
      } else if (!existing) await storeOrder(extended([host.uuid]))
      return structuredClone(entries.get(path)!.host)
    }),
    remove: uuids => change(uuids, async () => {
      await drop([...entries.values()].filter(e => uuids.includes(e.host.uuid)))
      await storeOrder(order.filter(uuid => !uuids.includes(uuid)))
    }),
    reorder: uuids => change([], () => {
      const known = extended([])
      return storeOrder([...new Set([...uuids.filter(uuid => known.includes(uuid)), ...known])])
    }),
    importFiles: paths => change([], async () => {
      // Read everything first: a broken file must not leave half of an import behind.
      const dicts: PlistDict[] = []
      for (const path of paths) dicts.push(await readDuckDict(path))
      const added: Host[] = []
      for (const dict of dicts) {
        const host = parseDuck(dict)
        if (!host.uuid || entryOf(host.uuid)) host.uuid = randomUUID()
        const path = await freePath(host.uuid)
        await store(path, host, dict)
        added.push(structuredClone(entries.get(path)!.host))
      }
      await storeOrder(extended(added.map(h => h.uuid)))
      return added
    }),
    exportFiles: (uuids, target) => change(uuids, async () => {
      const taken = new Set((await readdir(target).catch(e => { throw toBackendError(e, { path: target, fallback: 'local-io' }) })).map(n => n.toLowerCase()))
      const paths: string[] = []
      for (const uuid of uuids) {
        const entry = entryOf(uuid)
        if (!entry) throw new BackendError('local-not-found', 'The bookmark does not exist anymore')
        const base = exportName(entry.host)
        let name = `${base}.duck`
        for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} (${i}).duck`
        taken.add(name.toLowerCase())
        await writeFileAtomic(join(target, name), buildPlist(buildDuck(entry.host, entry.dict)))
        paths.push(join(target, name))
      }
      return paths
    }),
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

/** Members that make two history entries the same server. */
const connection = (h: Host) => [h.protocol, h.vendor, h.hostname.toLowerCase(), h.port, h.anonymous ? undefined : h.username, h.defaultPath]

/** Stable identifier for files without one, or with one that is used twice. */
function uuidOf(name: string): string {
  const hex = createHash('sha256').update(name.toLowerCase()).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** Changes with every write, also when size and time stamp stay the same. */
const versionOf = (info: Stats) => [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')

const fileName = (uuid: string) => (/^[\w-]{1,100}$/.test(uuid) ? uuid : uuidOf(uuid)) + '.duck'

function exportName(host: Host): string {
  const name = (host.nickname || host.hostname || host.protocol).replace(/[\0-\x1f\\/:*?"<>|]+/g, '-').trim().replace(/[. ]+$/, '').slice(0, 100)
  return /^((con|prn|aux|nul|com\d|lpt\d)(\..*)?)?$/i.test(name) ? `Bookmark ${name}`.trim() : name
}

function parseOrder(text: string): string[] | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) ? value.filter(v => typeof v === 'string') : undefined
  } catch { return undefined }
}
