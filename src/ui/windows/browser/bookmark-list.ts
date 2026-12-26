import type { Host, ProtocolDescriptor } from '../../../core/contracts/index.ts'
import { globToRegExp } from '../../../core/util/glob.ts'

export type BookmarkSize = 16 | 32 | 64
export const bookmarkSize = (value: string): BookmarkSize => value === '16' ? 16 : value === '64' ? 64 : 32
export const ROW_HEIGHT: Record<BookmarkSize, number> = { 16: 18, 32: 44, 64: 72 }

export function hostTitle(host: Host, descriptors: readonly ProtocolDescriptor[] = []): string {
  return host.nickname || (host.hostname && (host.hostname !== descriptorOf(host, descriptors)?.defaultHostname || !host.username) ? host.hostname : '')
    || descriptorOf(host, descriptors)?.defaultNickname || descriptorOf(host, descriptors)?.name || host.hostname || host.protocol
}
export function descriptorOf(host: Host, descriptors: readonly ProtocolDescriptor[]): ProtocolDescriptor | undefined {
  return descriptors.find(d => d.id === host.protocol && d.vendor === host.vendor) ?? descriptors.find(d => d.id === host.protocol)
}
/** Address line of a bookmark. Never contains a password. */
export function hostAddress(host: Host, descriptors: readonly ProtocolDescriptor[] = []): string {
  const d = descriptorOf(host, descriptors)
  const user = host.username && !host.anonymous ? encodeURIComponent(host.username).replace(/%40/g, '@') + '@' : ''
  const port = d && host.port === d.defaultPort ? '' : `:${host.port}`
  const path = host.defaultPath ? (host.defaultPath.startsWith('/') ? '' : '/') + host.defaultPath : ''
  return `${d?.schemes[0] ?? host.protocol}://${user}${host.hostname}${port}${path}`
}

/** By nickname, server, user, comment and labels, ignoring case. */
export function filterHosts(hosts: readonly Host[], text: string, descriptors: readonly ProtocolDescriptor[] = []): Host[] {
  if (!text.trim()) return [...hosts]
  const pattern = globToRegExp(text.trim())
  return hosts.filter(h => [hostTitle(h, descriptors), h.hostname, h.username, h.comment, ...(h.labels ?? [])].some(x => x && pattern.test(x)))
}

/** New order after dropping `keys` in front of `before` (undefined = at the end). */
export function reorder(order: readonly string[], keys: readonly string[], before: string | undefined): string[] {
  const moved = order.filter(k => keys.includes(k))
  // The drop position may be one of the dragged rows: continue with the next row that stays.
  let anchor = before === undefined ? order.length : order.indexOf(before)
  if (anchor < 0) anchor = order.length
  while (anchor < order.length && keys.includes(order[anchor]!)) anchor++
  const rest = order.filter(k => !keys.includes(k))
  const at = anchor >= order.length ? rest.length : rest.indexOf(order[anchor]!)
  return [...rest.slice(0, at), ...moved, ...rest.slice(at)]
}

/** Groups for the bookmark menu; hosts without labels come last and ungrouped. */
export function groupByLabel(hosts: readonly Host[]): { labels: { label: string; hosts: Host[] }[]; rest: Host[] } {
  const labels = [...new Set(hosts.flatMap(h => h.labels ?? []))].sort((a, b) => a.localeCompare(b))
  return { labels: labels.map(label => ({ label, hosts: hosts.filter(h => h.labels?.includes(label)) })), rest: hosts.filter(h => !h.labels?.length) }
}

/** Completes typed text to the first address or name that starts with it. Nothing is added while text is being deleted. */
export function appendCompletion(typed: string, previous: string, hosts: readonly Host[], descriptors: readonly ProtocolDescriptor[]): string {
  if (!typed || typed.length <= previous.length || !typed.startsWith(previous)) return typed
  const start = typed.toLowerCase()
  for (const h of hosts) {
    const hit = [hostTitle(h, descriptors), h.hostname, hostAddress(h, descriptors)].find(x => x.toLowerCase().startsWith(start))
    if (hit) return typed + hit.slice(typed.length)
  }
  return typed
}

/** Quick connect: bookmarks whose nickname, address or server start with or contain the text; prefix matches first. */
export function completions(hosts: readonly Host[], text: string, descriptors: readonly ProtocolDescriptor[], limit = 12): { value: string; label: string; host: Host }[] {
  const query = text.trim().toLowerCase()
  const seen = new Set<string>()
  const found: { rank: number; value: string; label: string; host: Host }[] = []
  for (const host of hosts) {
    const title = hostTitle(host, descriptors), address = hostAddress(host, descriptors)
    if (seen.has(address)) continue
    const names = [title, host.hostname, address].map(x => x.toLowerCase())
    const rank = !query || names.some(n => n.startsWith(query)) ? 0 : names.some(n => n.includes(query)) ? 1 : -1
    if (rank < 0) continue
    seen.add(address)
    found.push({ rank, value: address, label: title === host.hostname ? address : `${title} (${address})`, host })
  }
  return found.sort((a, b) => a.rank - b.rank).slice(0, limit).map(({ rank: _, ...x }) => x)
}
