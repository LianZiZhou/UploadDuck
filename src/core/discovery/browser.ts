import { networkInterfaces } from 'node:os'
import type { EventEmitter } from 'node:events'
import { Bonjour, type Browser, type Service } from 'bonjour-service'
import type { Logger } from '../contracts/context.ts'

export interface Network {
  port: number
  /** Address of the socket; multicast is only received on the unspecified one, except on Windows. */
  bind: string
  /** IPv4 addresses of the interfaces to search. */
  interfaces(): string[]
}

export const systemNetwork: Network = {
  port: 5353,
  bind: '0.0.0.0',
  interfaces: () => Object.values(networkInterfaces()).flatMap(list => {
    // One membership per interface is enough, whatever the number of its addresses.
    const address = list?.find(entry => entry.family === 'IPv4' && !entry.internal)
    return address ? [address.address] : []
  }),
}

export interface InterfaceBrowser {
  /** Drops expired services and repeats the query when some are about to expire, or when `force` is set. */
  refresh(force: boolean): void
  close(): void
}
export interface BrowserEvents { up(type: string, service: Service): void; down(type: string, service: Service): void; failed(): void }

interface Packet { answers: ResourceRecord[]; additionals: ResourceRecord[] }
interface ResourceRecord { type: string; ttl?: number; data: unknown }

/** Any device can announce services; a flood of them must not fill the menu or the memory. */
export const MAX_SERVICES = 200
/** Leaves room for unusable announcements, which the library cannot tell from others. */
const MAX_REMEMBERED = 2 * MAX_SERVICES

/** Parts of a lifetime after which RFC 6762 asks for the first and for further queries. */
const RENEWAL = { first: 0.8, next: 0.05 }

/** Searches one network interface. The library sends queries to the default interface only, so there is one instance for each. */
export function browseInterface(address: string, types: string[], network: Network, events: BrowserEvents, log: Logger): InterfaceBrowser {
  const bonjour = new Bonjour({ port: network.port, interface: address, bind: network.bind } as object)
  // Without a listener a socket error, e.g. a port in exclusive use, would end the process.
  const { mdns } = (bonjour as unknown as { server: { mdns: EventEmitter } }).server
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    for (const { browser } of browsers) browser.stop()
    bonjour.destroy()
  }
  mdns.on('error', (e: Error) => {
    // Reported twice when the port cannot be opened.
    if (closed) return
    log.warn('Service discovery is not available on this interface', { address, error: e.message })
    close()
    events.failed()
  })
  const browsers = types.map((type): { browser: Browser; queried: number } => {
    const browser = bonjour.find({ type, protocol: 'tcp' })
    browser.on('up', service => {
      if (closed) return
      if (browser.services.length <= MAX_REMEMBERED) return events.up(type, service)
      // The library has just added it to the end of both of its lists.
      browser.services.pop()
      delete (browser as unknown as { serviceMap: Record<string, boolean> }).serviceMap[service.fqdn]
    })
    browser.on('srv-update', service => { if (!closed) events.up(type, service) })
    browser.on('txt-update', service => { if (!closed) events.up(type, service) })
    browser.on('down', service => { if (!closed) events.down(type, service) })
    return { browser, queried: Date.now() }
  })
  // The library keeps the time of the first announcement, which would expire services that are still there.
  mdns.on('response', (packet: Packet) => {
    for (const { type, ttl, data } of [...packet.answers, ...packet.additionals]) {
      if (type !== 'PTR' || !ttl) continue
      for (const { browser } of browsers) for (const service of browser.services) {
        if (service.fqdn.toLowerCase() === String(data).toLowerCase()) Object.assign(service, { lastSeen: Date.now(), ttl })
      }
    }
  })
  return {
    close,
    refresh(force) {
      if (closed) return
      const now = Date.now()
      for (const entry of browsers) {
        entry.browser.expire()
        const stale = entry.browser.services.some(({ ttl, lastSeen }) => {
          if (!ttl || lastSeen === undefined) return false
          return now > lastSeen + ttl * 1000 * RENEWAL.first && now > entry.queried + ttl * 1000 * RENEWAL.next
        })
        if (!force && !stale) continue
        entry.browser.update()
        entry.queried = now
      }
    },
  }
}
