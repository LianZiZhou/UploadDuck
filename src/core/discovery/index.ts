import { lookup } from 'node:dns/promises'
import type { Service } from 'bonjour-service'
import type { Logger } from '../contracts/context.ts'
import type { Host } from '../contracts/host.ts'
import type { DiscoveryService, PreferenceStore, ProfileRegistry } from '../contracts/services.ts'
import { Mutex } from '../util/async.ts'
import { browseInterface, systemNetwork, type InterfaceBrowser, type Network } from './browser.ts'
import { SERVICE_TYPES, serviceId, toHost } from './service.ts'

export interface DiscoveryOptions {
  preferences: Pick<PreferenceStore, 'getBoolean' | 'onChange'>
  protocols: Pick<ProfileRegistry, 'find'>
  log: Logger
  /** Replaced in tests. */
  network?: Network
  resolve?: (hostname: string) => Promise<unknown>
  /** Milliseconds between checks for changed interfaces and expired services. */
  interval?: number
}

const PREFERENCE = 'rendezvous.enable'
const FIRST_QUERY = 1_000
const LAST_QUERY = 20 * 60_000
const RESOLVE_TIMEOUT = 3_000
/** Any device can announce services; a flood of them must not fill the menu or the memory. */
const MAX_SERVICES = 200
const RETRY_FAILED = 10 * 60_000

interface Entry {
  /** Undefined until the address was checked. */
  host?: Host
  /** Last announcement, to recognise repetitions. */
  announced: string
  /** Interfaces the service was seen on. */
  sources: Set<string>
}

/** Finds FTP, SFTP, WebDAV and SMB servers in the local network with multicast DNS (Bonjour, Avahi). */
export function createDiscovery(options: DiscoveryOptions): DiscoveryService {
  const { preferences, protocols, log, network = systemNetwork, resolve = name => lookup(name), interval = 5_000 } = options
  const browsers = new Map<string, InterfaceBrowser>()
  const failures = new Map<string, number>()
  const entries = new Map<string, Entry>()
  const lookups = new Mutex()
  const listeners = new Set<(added?: Host) => void>()
  let unsubscribe: (() => void) | undefined
  let timer: NodeJS.Timeout | undefined
  let checked = 0
  let query = { at: 0, delay: FIRST_QUERY }

  const notify = (added?: Host) => { for (const listener of [...listeners]) listener(added && { ...added }) }
  const server = ({ protocol, hostname, port }: Host) => `${protocol}://${hostname.toLowerCase()}:${port}`
  const key = (host: Host) => server(host) + (host.defaultPath ?? '')
  /** SSH servers announce themselves as `ssh` and `sftp-ssh`, and an entry with a folder says more than one without. */
  const visible = () => {
    const hosts = new Map<string, Host>()
    for (const { host } of entries.values()) if (host && protocols.find(host.protocol) && !hosts.has(key(host))) hosts.set(key(host), host)
    const detailed = new Set([...hosts.values()].filter(host => host.defaultPath).map(server))
    return [...hosts.values()].filter(host => host.defaultPath || !detailed.has(server(host)))
  }
  const change = (update: () => void, candidate?: Host) => {
    const before = visible()
    update()
    const after = visible()
    if (JSON.stringify(before) === JSON.stringify(after)) return
    const isCandidate = (host: Host) => candidate !== undefined && key(host) === key(candidate)
    notify(before.some(isCandidate) ? undefined : after.find(isCandidate))
  }

  /** Prefers the announced name, which certificates and known hosts refer to. Not every system can resolve `.local` names. */
  const reachable = async (host: Host, fallback: string | undefined): Promise<Host> => {
    if (!fallback) return host
    let timeout: NodeJS.Timeout | undefined
    const expired = new Promise<boolean>(done => { timeout = setTimeout(() => done(false), RESOLVE_TIMEOUT) })
    // One at a time: failing lookups are slow and would occupy all threads that also read files.
    const resolved = lookups.run(() => resolve(host.hostname)).then(() => true, () => false)
    const found = await Promise.race([resolved, expired])
    clearTimeout(timeout)
    return found ? host : { ...host, hostname: fallback }
  }

  const up = async (source: string, type: string, service: Service) => {
    const host = toHost({ type, fqdn: service.fqdn, target: service.host, port: service.port, txt: service.txt ?? {} })
    if (!host) return
    const address = service.addresses?.find(a => /^\d+(\.\d+){3}$/.test(a))
    const announced = JSON.stringify([host, address])
    const known = entries.get(host.uuid)
    if (!known && entries.size >= MAX_SERVICES) return
    const entry: Entry = known ?? { announced: '', sources: new Set() }
    entry.sources.add(source)
    entries.set(host.uuid, entry)
    if (entry.announced === announced) return
    entry.announced = announced
    const checked = await reachable(host, address)
    // The service may have disappeared or changed in the meantime.
    if (entries.get(host.uuid) === entry && entry.announced === announced) change(() => { entry.host = checked }, checked)
  }
  const forget = (source: string, matches: (uuid: string) => boolean) => change(() => {
    for (const [uuid, entry] of entries) {
      if (matches(uuid) && entry.sources.delete(source) && entry.sources.size === 0) entries.delete(uuid)
    }
  })

  const open = (source: string) => {
    browsers.set(source, browseInterface(source, Object.keys(SERVICE_TYPES), network, {
      up: (type, service) => void up(source, type, service),
      down(type, service) { const id = serviceId(type, service.fqdn); forget(source, uuid => uuid === id) },
      failed() { failures.set(source, Date.now()); forget(source, () => true) },
    }, log))
  }
  const close = (source: string) => {
    browsers.get(source)?.close()
    browsers.delete(source)
    failures.delete(source)
    forget(source, () => true)
  }

  const check = () => {
    const now = Date.now()
    // After a long pause the computer was asleep, and the network may be another one behind the same address.
    if (now - checked > interval + 60_000) for (const source of [...browsers.keys()]) close(source)
    checked = now
    for (const [source, time] of failures) if (now - time > RETRY_FAILED) close(source)
    const current = new Set(network.interfaces())
    for (const source of [...browsers.keys()]) if (!current.has(source)) close(source)
    const added = [...current].filter(source => !browsers.has(source))
    for (const source of added) open(source)
    if (added.length > 0) query = { at: now + FIRST_QUERY, delay: FIRST_QUERY }
    const due = now >= query.at
    if (due) { const delay = Math.min(query.delay * 2, LAST_QUERY); query = { at: now + delay, delay } }
    for (const [source, browser] of browsers) if (!added.includes(source)) browser.refresh(due)
  }
  const resume = () => {
    if (timer) return
    checked = Date.now()
    timer = setInterval(check, interval)
    timer.unref()
    check()
  }
  const suspend = () => {
    clearInterval(timer)
    timer = undefined
    for (const browser of browsers.values()) browser.close()
    browsers.clear()
    failures.clear()
    entries.clear()
  }
  const enabled = () => preferences.getBoolean(PREFERENCE, true)

  return {
    start() {
      if (unsubscribe) return
      unsubscribe = preferences.onChange(key => {
        if (key !== PREFERENCE) return
        if (enabled()) return resume()
        const shown = visible().length > 0
        suspend()
        if (shown) notify()
      })
      if (enabled()) resume()
    },
    stop() { unsubscribe?.(); unsubscribe = undefined; suspend() },
    list: () => visible().map(host => ({ ...host })),
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
