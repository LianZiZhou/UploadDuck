import type { Host, ProtocolDescriptor, UrlEntry } from '../../core/contracts/index.ts'
import { encodePath, isDescendant, normalizePath } from '../../core/util/paths.ts'

export function fileUrls(host: Host, descriptor: ProtocolDescriptor, home: string, path: string): UrlEntry[] {
  const name = host.hostname.includes(':') ? `[${host.hostname}]` : host.hostname
  const user = host.username && !host.anonymous ? `${encodeURIComponent(host.username)}@` : ''
  const port = host.port === descriptor.defaultPort ? '' : `:${host.port}`
  const scheme = descriptor.schemes[0]!
  const web = host.webUrl?.trim() || name
  const base = (/^[a-z][a-z\d+.-]*:\/\//i.test(web) ? web : `http://${web}`).replace(/\/+$/, '')
  return [
    { kind: 'provider', url: `${scheme}://${user}${name}${port}${encodePath(path)}`, label: `${scheme.toUpperCase()} URL` },
    { kind: 'web', url: base + encodePath(webPath(host, home, path)), label: 'HTTP URL' },
  ]
}

/** The default path of the bookmark is the document root of the web server. */
function webPath(host: Host, home: string, path: string): string {
  const folder = host.defaultPath?.trim()
  if (!folder) return path
  const root = normalizePath(folder.startsWith('/') ? folder : `${home}/${folder.replace(/^~(?=\/|$)/, '')}`)
  if (path === root) return '/'
  return isDescendant(path, root) && root !== '/' ? path.slice(root.length) : path
}
