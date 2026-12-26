import type { Host, ProtocolDescriptor, RemoteItem, Session, UrlEntry } from '../core/contracts/index.ts'
import { hostToUrl, resolvePath } from '../core/host/index.ts'
import { encodePath, isDescendant, normalizePath } from '../core/util/paths.ts'

/** Path below the document root, which is the default path of the bookmark. Undefined for files outside of it. */
function webPath(host: Host, home: string, path: string): string | undefined {
  if (!host.defaultPath) return path
  const root = resolvePath(home, host.defaultPath)
  return path === root ? '/' : isDescendant(path, root) ? path.slice(root === '/' ? 0 : root.length) : undefined
}

/** Where a web server that shares its files with this server publishes `path`. */
export function webUrl(host: Host, descriptor: ProtocolDescriptor, home: string, path: string): string | undefined {
  if (!host.webUrl && !descriptor.webUrlConfigurable) return undefined
  const base = host.webUrl?.trim() || `http://${host.hostname.includes(':') ? `[${host.hostname}]` : host.hostname}`
  const file = webPath(host, home, path)
  if (file === undefined) return undefined
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(base) ? base : 'http://' + base)
    return url.origin + encodePath(normalizePath(decodeURIComponent(url.pathname) + file))
  } catch { return undefined }
}

const schemeLabel = (url: string) => `${url.slice(0, url.indexOf(':')).toUpperCase()} URL`

/** Links of the protocol, completed by the web and provider URLs that follow from the bookmark. */
export async function urlsOf(session: Session, host: Host, home: string, item: RemoteItem, signal: AbortSignal): Promise<UrlEntry[]> {
  const { features, descriptor } = session
  const own = await features.urls?.(item, { signal }) ?? []
  const provider = hostToUrl(host, descriptor, item.path)
  const web = webUrl(host, descriptor, home, item.path)
  const all: UrlEntry[] = [
    ...(own.some(u => u.kind === 'provider') ? [] : [{ kind: 'provider' as const, url: provider, label: schemeLabel(provider) }]),
    ...(web && !own.some(u => u.kind === 'web') ? [{ kind: 'web' as const, url: web, label: schemeLabel(web) }] : []),
    ...own,
    ...(item.attributes.link ? [{ kind: 'web' as const, url: item.attributes.link, label: schemeLabel(item.attributes.link) }] : []),
  ]
  return [...new Map(all.reverse().map(u => [u.url, u])).values()].reverse()
}
