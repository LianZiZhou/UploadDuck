/** Pure operations on the host that is edited in the bookmark window and the connection dialog. */
import type { Host, ProtocolDescriptor } from '../../../core/contracts/index.ts'

/** Sets optional members; empty strings and undefined remove them. */
export function patchHost(host: Host, change: { [K in keyof Host]?: Host[K] | undefined }): Host {
  const next = { ...host, ...change } as Record<string, unknown>
  for (const key of Object.keys(change)) if (key !== 'hostname' && (next[key] === undefined || next[key] === '')) delete next[key]
  return next as unknown as Host
}

/** Defaults of a protocol. Known at once, so that nothing the user types meanwhile gets lost or mixed up. */
export function blankHost(d: ProtocolDescriptor, username = ''): Host {
  return patchHost({ uuid: '', protocol: d.id, hostname: d.defaultHostname ?? '', port: d.defaultPort }, { vendor: d.vendor, defaultPath: d.defaultPath, username: d.usernameConfigurable ? username : undefined })
}

/** Keeps what the user entered as far as the new protocol lets it be edited. `blank` is a new host of the new protocol. */
export function switchProtocol(host: Host, from: ProtocolDescriptor | undefined, to: ProtocolDescriptor, blank: Host): Host {
  const ownHostname = to.hostnameConfigurable && host.hostname !== '' && host.hostname !== from?.defaultHostname
  const ownPath = to.pathConfigurable && host.defaultPath !== undefined && host.defaultPath !== from?.defaultPath
  const ownPort = to.portConfigurable && from !== undefined && host.port !== from.defaultPort
  const { vendor: _vendor, region: _region, ftpConnectMode, encoding, timezone, identityFile, clientCertificate, kerberosRealm, role, webUrl, username, anonymous, ...common } = host
  return patchHost({ ...common, protocol: to.id, hostname: ownHostname ? host.hostname : blank.hostname, port: ownPort ? host.port : blank.port }, {
    vendor: to.vendor, region: blank.region, defaultPath: ownPath ? host.defaultPath : blank.defaultPath,
    username: to.usernameConfigurable && !(anonymous && !to.anonymousConfigurable) ? username ?? blank.username : blank.username,
    anonymous: to.anonymousConfigurable && anonymous ? true : undefined,
    ftpConnectMode: to.ftpModeConfigurable ? ftpConnectMode : undefined, encoding: to.encodingConfigurable ? encoding : undefined,
    timezone: to.timezoneConfigurable ? timezone : undefined, identityFile: to.identityConfigurable ? identityFile : undefined,
    clientCertificate: to.certificateConfigurable ? clientCertificate : undefined, kerberosRealm: to.kerberosConfigurable ? kerberosRealm : undefined,
    role: to.roleConfigurable ? role : undefined, webUrl: to.webUrlConfigurable ? webUrl : undefined,
  })
}

const URL_PARTS = /^\s*(?:([a-z][a-z0-9+.-]*):\/\/)?(?:([^/@]*)@)?(\[[^\]]*\]|[^/:@]*)(?::(\d+))?(\/.*)?$/i

/** More than a host name: has a scheme, user name, port or path. */
export function isUrl(text: string): boolean {
  const m = URL_PARTS.exec(text)
  return Boolean(m?.[3] && (m[1] || m[2] || m[4] || m[5]))
}

/** Host name or IP address. Anything else is not stored while it is typed, since it may be a URL with a password. */
export function isPlainHostname(text: string): boolean {
  return !/[/@:\s]/.test(text) || /^\[?[0-9a-f]*:[0-9a-f.]*:[0-9a-f:.]*(%\w+)?\]?$/i.test(text)
}

/** A complete URL arrived with one change (paste or drop), as opposed to being typed. */
export function isPastedUrl(before: string, after: string): boolean {
  return after.length - before.length > 1 && /^\s*[a-z][a-z0-9+.-]*:\/\/[^/\s]/i.test(after) && isUrl(after)
}

/** Takes the password out of `scheme://user:password@host`. */
export function splitPassword(url: string): { url: string; password?: string } {
  const m = /^(\s*(?:[a-z][a-z0-9+.-]*:\/\/)?[^/@:]*):([^/]*)@(?=[^/@]*(?:\/|$))/i.exec(url)
  if (!m) return { url }
  let password = m[2]!
  try { password = decodeURIComponent(password) } catch { /* contains a literal percent sign */ }
  return { url: `${m[1]}@${url.slice(m[0].length)}`, password }
}

/** Applies a parsed URL. The current protocol is kept when the URL has no scheme or one that the protocol understands. */
export function applyUrl(host: Host, current: ProtocolDescriptor, url: string, parsed: Host, parsedDescriptor: ProtocolDescriptor | undefined, blank: Host): Host {
  const [, scheme, user, , port, path] = URL_PARTS.exec(url) ?? []
  const keep = !scheme || !parsedDescriptor || current.schemes.includes(scheme.toLowerCase())
  const descriptor = keep ? current : parsedDescriptor
  const base = keep ? host : switchProtocol(host, current, descriptor, blank)
  return patchHost(base, {
    hostname: descriptor.hostnameConfigurable ? parsed.hostname : base.hostname,
    port: descriptor.portConfigurable && port ? Number(port) : base.port,
    ...(user && descriptor.usernameConfigurable && { username: parsed.username, anonymous: parsed.anonymous }),
    ...(path && path !== '/' && descriptor.pathConfigurable && { defaultPath: parsed.defaultPath ?? path }),
  })
}

/** Why the host cannot be used yet, as source text for `t()`. */
export function problemOf(host: Host, d: ProtocolDescriptor): string | undefined {
  if (d.hostnameConfigurable && !host.hostname.trim() && !d.defaultHostname && d.category !== 'local') return 'Enter the name of the server.'
  if (/[\s/]/.test(host.hostname.trim())) return 'The server name contains invalid characters.'
  if (d.portConfigurable && !(Number.isInteger(host.port) && host.port > 0 && host.port < 65_536)) return 'The port must be a number between 1 and 65535.'
  return undefined
}

/** How the browser login relates to the other credentials the protocol accepts, as source text for `t()`. */
export function oauthHint(d: ProtocolDescriptor): string | undefined {
  if (!d.oauth) return undefined
  if (d.usernameConfigurable && d.passwordConfigurable) return 'Leave the username empty to log in with your web browser.'
  if (d.identityConfigurable) return 'You log in with your web browser unless you choose a private key.'
  return 'You log in with your web browser when connecting.'
}

export function parseLabels(text: string): string[] | undefined {
  const labels = [...new Set(text.split(',').map(l => l.trim()).filter(Boolean))]
  return labels.length ? labels : undefined
}

export const ENCODINGS = [
  'UTF-8', 'US-ASCII', 'ISO-8859-1', 'ISO-8859-2', 'ISO-8859-3', 'ISO-8859-4', 'ISO-8859-5', 'ISO-8859-6', 'ISO-8859-7', 'ISO-8859-8', 'ISO-8859-9', 'ISO-8859-13', 'ISO-8859-15',
  'windows-1250', 'windows-1251', 'windows-1252', 'windows-1253', 'windows-1254', 'windows-1255', 'windows-1256', 'windows-1257', 'windows-1258',
  'IBM437', 'IBM850', 'IBM852', 'IBM866', 'KOI8-R', 'KOI8-U', 'macintosh', 'GB18030', 'GBK', 'GB2312', 'Big5', 'Shift_JIS', 'EUC-JP', 'EUC-KR', 'windows-874',
]
