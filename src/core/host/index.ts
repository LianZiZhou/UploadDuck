import { randomUUID } from 'node:crypto'
import { isIPv6 } from 'node:net'
import type { Host, ProtocolDescriptor } from '../contracts/host.ts'
import type { PreferenceStore, ProfileRegistry } from '../contracts/services.ts'
import { BackendError } from '../errors.ts'
import { encodePath, encodeRfc3986, isDescendant, normalizePath } from '../util/paths.ts'

export interface HostReference {
  host: Host
  /** Password given in the URL (`user:password@host`). */
  password?: string
  /** Path as given: absolute (`/a/b`) or relative to the home directory (`~/a/b`). Undefined when the input has none. */
  path?: string
  /** The path ends with a slash and denotes a folder. */
  folder: boolean
}

const invalid = (message: string) => new BackendError('invalid-argument', message)

/** A new bookmark with the defaults of the protocol. */
export function newHost(descriptor: ProtocolDescriptor): Host {
  return {
    uuid: randomUUID(), protocol: descriptor.id, ...(descriptor.vendor && { vendor: descriptor.vendor }),
    ...(descriptor.defaultNickname && { nickname: descriptor.defaultNickname }),
    hostname: descriptor.defaultHostname ?? '', port: descriptor.defaultPort,
    ...(descriptor.defaultPath && { defaultPath: descriptor.defaultPath }),
  }
}

/**
 * Accepts `host`, `user@host:port/path`, and the URI forms of the command line client:
 * - `scheme://user:password@host:port/path` for every protocol with an editable server
 * - `scheme:/absolute` and `scheme:user@relative` for protocols with a default server
 * - `scheme://relative/path` for protocols with a fixed server
 * Percent-encoding is optional. `descriptor` replaces the scheme (`--profile`).
 */
export function parseHostReference(input: string, registry: ProfileRegistry, preferences: PreferenceStore, options: { descriptor?: ProtocolDescriptor } = {}): HostReference {
  const trimmed = input.trim().replace(/^<(.*)>$/, '$1')
  const text = trimmed.startsWith('\\\\') ? 'smb:' + trimmed.replaceAll('\\', '/') : trimmed
  if (!text) throw invalid('Enter a server name or URL')
  const [, scheme, tail] = /^([a-z][a-z0-9+.-]*):([\s\S]*)$/i.exec(text) ?? []
  const named = scheme === undefined ? undefined : registry.forScheme(scheme.toLowerCase())[0]
  if (scheme !== undefined && !named && tail!.startsWith('//') && !options.descriptor) throw new BackendError('unsupported', `No protocol is available for ${scheme}: URLs`)
  const descriptor = options.descriptor ?? named ?? defaultProtocol(registry, preferences)
  // With an explicit profile the scheme is optional, but must not end up in the path.
  const hasScheme = named !== undefined || (scheme !== undefined && tail!.startsWith('//'))
  const parts = hasScheme || options.descriptor ? parseReference(hasScheme ? tail! : text, descriptor) : parseAuthority(text, true)

  const host = newHost(descriptor)
  if (parts.hostname) host.hostname = parts.hostname
  if (!host.hostname && descriptor.category !== 'local') throw invalid('The server name is missing')
  if (parts.port !== undefined) host.port = parts.port
  const username = parts.username ?? (descriptor.usernameConfigurable ? preferences.getString('connection.login.name', '') : '')
  if (username === 'anonymous' && descriptor.anonymousConfigurable) host.anonymous = true
  else if (username) host.username = username

  const path = resolveGiven(parts.path, descriptor)
  if (path !== undefined) host.defaultPath = path
  return {
    host, folder: parts.path === undefined || /(^|\/)~?$/.test(parts.path),
    ...(parts.password !== undefined && { password: parts.password }), ...(path !== undefined && { path }),
  }
}

/** Like `parseHostReference`; the path becomes `defaultPath` and a password is dropped. */
export function parseHostInput(input: string, registry: ProfileRegistry, preferences: PreferenceStore): Host {
  return parseHostReference(input, registry, preferences).host
}

/** The preference holds a protocol, or the identifier of a profile (`s3-wasabi`). */
function defaultProtocol(registry: ProfileRegistry, preferences: PreferenceStore): ProtocolDescriptor {
  const id = preferences.getString('connection.protocol.default', 'ftp')
  const all = registry.descriptors()
  const descriptor = registry.find(id) ?? all.find(d => d.vendor && `${d.id}-${d.vendor}` === id) ?? all.find(d => d.category === 'server') ?? all[0]
  if (!descriptor) throw new BackendError('unsupported', 'No protocol is available')
  return descriptor
}

interface Parts { username?: string; password?: string; hostname?: string; port?: number; path?: string }

/** Everything after `scheme:`. */
function parseReference(text: string, descriptor: ProtocolDescriptor): Parts {
  if (descriptor.category === 'local') return { path: text.replace(/^\/\/(?:localhost(?=\/|$))?/i, '').replaceAll('\\', '/') }
  const qualified = text.startsWith('//')
  // Without a default server there is nothing a path could refer to: `smb:/server/share`.
  if (!descriptor.defaultHostname) return parseAuthority(text.replace(/^\/{1,2}/, ''))
  if (qualified) {
    const parts = parseAuthority(text.slice(2))
    if (descriptor.hostnameConfigurable || parts.hostname?.toLowerCase() === descriptor.defaultHostname.toLowerCase()) return parts
  }
  const { rest, ...user } = splitUser(qualified ? text.slice(2) : text)
  return { ...user, ...(rest && { path: rest }) }
}

/** `user:password@host:port/path`. `loose` also accepts the notation of scp, `host:path`. */
function parseAuthority(text: string, loose = false): Parts {
  const { rest, ...user } = splitUser(text)
  const slash = rest.indexOf('/')
  let server = slash < 0 ? rest : rest.slice(0, slash)
  let path = slash < 0 ? undefined : rest.slice(slash)
  let port: number | undefined
  const bracketed = /^\[([^\]]+)\](?::(.*))?$/.exec(server)
  if (bracketed || !isIPv6(server)) {
    const colon = server.indexOf(':')
    const suffix = bracketed ? bracketed[2] : colon < 0 ? undefined : server.slice(colon + 1)
    server = bracketed ? bracketed[1]! : colon < 0 ? server : server.slice(0, colon)
    if (suffix && /^\d+$/.test(suffix)) port = Number(suffix)
    else if (suffix && loose) path = suffix + (path ?? '')
    else if (suffix) throw invalid(`Invalid port ${suffix}`)
  }
  if (port !== undefined && (port < 1 || port > 65535)) throw invalid(`Invalid port ${port}`)
  const hostname = decode(server)
  if (/[\s/\\@]/.test(hostname)) throw invalid(`Invalid server name ${hostname}`)
  return { ...user, hostname, ...(port !== undefined && { port }), ...(path !== undefined && { path }) }
}

/** The user name may be an e-mail address: the last `@` before the first slash counts. */
function splitUser(text: string): { username?: string; password?: string; rest: string } {
  const slash = text.indexOf('/')
  const at = text.lastIndexOf('@', slash < 0 ? text.length : slash)
  if (at < 0) return { rest: text }
  const info = text.slice(0, at)
  const colon = info.indexOf(':')
  return {
    rest: text.slice(at + 1),
    ...(info && { username: decode(colon < 0 ? info : info.slice(0, colon)) }),
    ...(colon >= 0 && { password: decode(info.slice(colon + 1)) }),
  }
}

/** Input is typed by people: a percent sign that is not part of a valid sequence stands for itself. */
function decode(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, sequence => { try { return decodeURIComponent(sequence) } catch { return sequence } })
}

/** Absolute, or starting with `~` when relative to the home directory. */
function resolveGiven(given: string | undefined, descriptor: ProtocolDescriptor): string | undefined {
  if (!given) return undefined
  const path = decode(given)
  // A fixed path of the profile is a prefix of everything.
  if (!descriptor.pathConfigurable && descriptor.defaultPath?.startsWith('/')) return normalizePath(`${descriptor.defaultPath}/${path.replace(/^\/?~(?=\/|$)/, '')}`)
  const relative = /^\/?~(?:\/([\s\S]*))?$/.exec(path)
  if (!relative && path.startsWith('/')) return normalizePath(path)
  const inside = normalizePath(relative ? relative[1] ?? '' : path)
  return inside === '/' ? '~' : '~' + inside
}

/** URL without password. `path` defaults to the default path of the bookmark. */
export function hostToUrl(host: Host, descriptor: ProtocolDescriptor, path: string | undefined = host.defaultPath): string {
  const scheme = descriptor.schemes[0] ?? descriptor.id
  const username = host.anonymous ? 'anonymous' : host.username
  const hostname = host.hostname || descriptor.defaultHostname || ''
  const server = isIPv6(hostname.replace(/%.*$/, '')) ? `[${hostname.replace('%', '%25')}]` : hostname
  const port = host.port === descriptor.defaultPort || descriptor.category === 'local' ? '' : `:${host.port}`
  return `${scheme}://${username ? encodeRfc3986(username) + '@' : ''}${server}${port}${path ? encodePath(urlPath(path, descriptor)) : ''}`
}

function urlPath(path: string, descriptor: ProtocolDescriptor): string {
  if (!path.startsWith('/')) return path === '~' || path.startsWith('~/') ? '/' + path : '/~/' + path
  const prefix = descriptor.pathConfigurable || !descriptor.defaultPath?.startsWith('/') ? '/' : normalizePath(descriptor.defaultPath)
  return prefix === '/' ? path : path === prefix ? '/' : isDescendant(path, prefix) ? path.slice(prefix.length) : path
}

/** Resolves `Host.defaultPath` (absolute, `~`, `~/x` or relative) against the home directory of the server. */
export function resolvePath(home: string, path: string | undefined): string {
  if (!path) return normalizePath(home)
  if (path.startsWith('/')) return normalizePath(path)
  return normalizePath(`${home}/${path.replace(/^~(?=\/|$)/, '')}`)
}
