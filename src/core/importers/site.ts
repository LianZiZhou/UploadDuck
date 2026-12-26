import type { Host } from '../contracts/host.ts'
import { stableUuid } from './uuid.ts'

export interface ImportedSite { host: Host; password?: string }
/** Learns about an entry or file that is not imported. */
export type Skip = (name: string | undefined, reason: string) => void
export const NO_SERVER = 'The entry has no server name'
export const NO_PROTOCOL = 'The protocol is not supported'

/** Looks up a value from a file, which could also be the name of an object member such as `constructor`. */
export function pick<T>(table: Record<string, T>, key: string | undefined): T | undefined { return key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined }

interface ProtocolDefaults { port: number; hostname?: string }
/** Protocols other applications can refer to, with what they leave out. */
export const PROTOCOLS = {
  ftp: { port: 21 }, ftps: { port: 21 }, sftp: { port: 22 }, dav: { port: 80 }, davs: { port: 443 },
  s3: { port: 443, hostname: 's3.amazonaws.com' }, googlestorage: { port: 443, hostname: 'storage.googleapis.com' },
  swift: { port: 443 }, azure: { port: 443 }, b2: { port: 443, hostname: 'api.backblazeb2.com' },
  googledrive: { port: 443, hostname: 'www.googleapis.com' }, dropbox: { port: 443, hostname: 'api.dropboxapi.com' },
  onedrive: { port: 443, hostname: 'graph.microsoft.com' }, box: { port: 443, hostname: 'api.box.com' },
  nextcloud: { port: 443 }, owncloud: { port: 443 }, smb: { port: 445 },
} satisfies Record<string, ProtocolDefaults>
export type ImportProtocol = keyof typeof PROTOCOLS
const AZURE_SUFFIX = 'blob.core.windows.net'

/** Checked in order; the names are what applications show in their protocol menus or write to their files. */
const NAMES: [RegExp, ImportProtocol][] = [
  [/sftp|ssh|scp/, 'sftp'],
  [/ftp.*(tls|ssl|secure|implicit|explicit)|ftps|ftpes|(tls|ssl).*ftp/, 'ftps'],
  [/ftp/, 'ftp'],
  [/nextcloud/, 'nextcloud'], [/owncloud/, 'owncloud'],
  [/davs|dav.*(https|ssl|tls|secure)|https.*dav|^https$/, 'davs'],
  [/dav|^http$/, 'dav'],
  [/dropbox/, 'dropbox'], [/onedrive|skydrive|sharepoint/, 'onedrive'],
  [/googledrive|gdrive|^drive$/, 'googledrive'],
  [/google|gcs|^gs(http)?$/, 'googlestorage'],
  [/backblaze|^b2$/, 'b2'], [/azure|windowsblob/, 'azure'],
  [/swift|openstack|rackspace|cloudfiles/, 'swift'],
  [/s3|amazon|glacier|^aws$/, 's3'],
  [/^box|boxcom|boxnet/, 'box'], [/smb|cifs|samba/, 'smb'],
]
export function protocolByName(name: string | undefined): ImportProtocol | undefined {
  const key = name?.toLowerCase().replace(/[^a-z0-9]/g, '')
  return key ? NAMES.find(([pattern]) => pattern.test(key))?.[1] : undefined
}

/** For applications that do not tell the protocol of a server. */
export function protocolByPort(port: number | undefined): ImportProtocol {
  return port === 22 ? 'sftp' : port === 990 ? 'ftps' : 'ftp'
}

export function toPort(value: string | number | bigint | undefined): number | undefined {
  const port = typeof value === 'string' && !/^\s*\d+\s*$/.test(value) ? NaN : Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined
}

function decode(text: string): string { try { return decodeURIComponent(text) } catch { return text } }

export interface ServerAddress { scheme?: string; username?: string; password?: string; hostname: string; port?: number; path?: string }
/** Splits what people type into a server field: a host name, `host:port`, an IPv6 address or a complete URL. */
export function parseServer(text: string): ServerAddress | undefined {
  const m = /^(?:([a-z][\w+.-]*):\/\/)?(?:([^/]*)@)?([^/?#]*)([/?#].*)?$/i.exec(text.trim())
  if (!m) return undefined
  const [, scheme, login, authority = '', path] = m
  // More than one colon without brackets is an IPv6 address.
  const split = /^(\[[^\]]+\]|[^:]+):(\d*)$/.exec(authority)
  const port = toPort(split?.[2])
  const hostname = (split?.[1] ?? authority).replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '')
  if (!hostname || /[\s\x00-\x1f\\/<>"@]/.test(hostname)) return undefined
  const colon = login?.indexOf(':') ?? -1
  const name = login === undefined ? undefined : scheme ? decode(colon < 0 ? login : login.slice(0, colon)) : login
  return {
    hostname,
    ...(scheme && { scheme: scheme.toLowerCase() }),
    ...(name && { username: name }),
    ...(scheme && login && colon >= 0 && { password: decode(login.slice(colon + 1)) }),
    ...(port !== undefined && { port }),
    ...(path && path.length > 1 && path.startsWith('/') && { path: scheme ? decode(path) : path }),
  }
}

export interface SiteFields extends Partial<Omit<Host, 'uuid' | 'protocol' | 'port'>> {
  protocol: ImportProtocol
  port?: number | string | undefined
  password?: string | undefined
  /** FTPS that starts with TLS instead of asking for it. */
  implicit?: boolean
}
type Loose<T> = { [K in keyof T]: T[K] | undefined }

const IMPLICIT_PORT = 990

/** Creates a bookmark from the fields of another application. Without a protocol or server there is none, and `skip` learns why. */
export function createSite(fields: Loose<SiteFields>, skip?: Skip): ImportedSite | undefined {
  const { protocol, hostname, port, password, username, nickname, defaultPath, labels, implicit, ...rest } = fields
  const name = [...labels ?? [], nickname ?? hostname ?? username ?? ''].map(part => part.trim()).filter(Boolean).join('/') || undefined
  if (!protocol) { skip?.(name, NO_PROTOCOL); return undefined }
  const defaults: ProtocolDefaults = PROTOCOLS[protocol]
  let address = hostname?.trim() || defaults.hostname || ''
  // Azure addresses a storage account by its own host name.
  if (protocol === 'azure' && username && (address === '' || address === AZURE_SUFFIX)) address = `${username.trim()}.${AZURE_SUFFIX}`
  const server = parseServer(address)
  if (!server) { skip?.(name, NO_SERVER); return undefined }
  const user = username?.trim() || server.username
  const anonymous = rest.anonymous || (protocol === 'ftp' || protocol === 'ftps') && user?.toLowerCase() === 'anonymous'
  const path = (defaultPath?.trim() || server.path)?.replaceAll('\\', '/')
  const title = nickname?.trim()
  const groups = [...new Set((labels ?? []).map(label => label.trim()).filter(Boolean))]
  const host: Host = {
    uuid: '', protocol, hostname: server.hostname, port: toPort(port) ?? server.port ?? (implicit ? IMPLICIT_PORT : defaults.port),
  }
  // Otherwise the port tells which kind it is.
  if (protocol === 'ftps' && implicit !== undefined && implicit !== (host.port === IMPLICIT_PORT)) host.custom = { 'ftp.tls.implicit': String(implicit) }
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined && value !== '') Object.assign(host, { [key]: value })
  }
  delete host.anonymous
  if (anonymous) host.anonymous = true
  else if (user) host.username = user
  if (title && title !== server.hostname) host.nickname = title
  if (path) host.defaultPath = path
  if (groups.length > 0) host.labels = groups
  const secret = anonymous ? undefined : password || server.password
  return { host, ...(secret && { password: secret }) }
}

/** The same site always gets the same id, so that a repeated import is recognised. */
export function assignIds(importer: string, sites: ImportedSite[]): ImportedSite[] {
  const seen = new Map<string, number>()
  for (const { host } of sites) {
    if (host.uuid) continue
    const key = JSON.stringify([importer, host.protocol, host.hostname, host.port, host.username, host.defaultPath, host.nickname, host.labels])
    const count = seen.get(key) ?? 0
    seen.set(key, count + 1)
    host.uuid = stableUuid(`${key}#${count}`)
  }
  return sites
}
