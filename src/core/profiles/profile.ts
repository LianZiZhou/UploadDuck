import type { OAuthConfig, ProtocolDescriptor } from '../contracts/host.ts'
import { BackendError } from '../errors.ts'
import { buildPlist, isPlistDict, parsePlist } from '../plist/index.ts'
import type { PlistDict, PlistValue } from '../plist/index.ts'

/** What a connection profile changes in the descriptor of its protocol. Also the format of `resources/profiles/*.json`. */
export interface ProfileData extends Partial<Omit<ProtocolDescriptor, 'id' | 'oauth'>> {
  protocol: string
  vendor: string
  description: string
  oauth?: Partial<OAuthConfig>
}

const TEXTS: Record<string, keyof ProtocolDescriptor> = {
  'Vendor': 'vendor', 'Description': 'description', 'Name': 'name', 'Default Nickname': 'defaultNickname',
  'Default Hostname': 'defaultHostname', 'Hostname Placeholder': 'hostnamePlaceholder', 'Default Path': 'defaultPath',
  'Username Placeholder': 'usernamePlaceholder', 'Password Placeholder': 'passwordPlaceholder',
  'Context': 'context', 'Region': 'region', 'Authorization': 'authorization', 'Help': 'help',
}
const FLAGS: Record<string, keyof ProtocolDescriptor> = {
  'Hostname Configurable': 'hostnameConfigurable', 'Port Configurable': 'portConfigurable', 'Path Configurable': 'pathConfigurable',
  'Username Configurable': 'usernameConfigurable', 'Password Configurable': 'passwordConfigurable',
  'Anonymous Configurable': 'anonymousConfigurable', 'Certificate Configurable': 'certificateConfigurable',
  'Private Key Configurable': 'identityConfigurable', 'Kerberos Configurable': 'kerberosConfigurable', 'Role Configurable': 'roleConfigurable',
  'Encoding Configurable': 'encodingConfigurable', 'Timezone Configurable': 'timezoneConfigurable',
}
const LISTS: Record<string, keyof ProtocolDescriptor> = { 'Schemes': 'schemes', 'Regions': 'regions' }
const OAUTH: Record<string, keyof OAuthConfig> = {
  'OAuth Client ID': 'clientId', 'OAuth Client Secret': 'clientSecret', 'OAuth Redirect Url': 'redirectUri',
  'OAuth Authorization Url': 'authorizationUrl', 'OAuth Token Url': 'tokenUrl', 'OAuth PKCE': 'pkce', 'Scopes': 'scopes',
}
/** Resolves the documented placeholder of the scheme, and leaves the port of a loopback address open like the documentation demands. */
const redirect = (url: string | undefined) => url?.replace('${oauth.handler.scheme}', 'x-uploadduck-action').replace(/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?=\/|$)/i, '$&:0')
/** Keys that sessions read as options. Other unknown keys become options under their own name. */
const OPTIONS: Record<string, string> = { 'STS Endpoint': 's3.sts.endpoint', 'Multi Factor Configurable': 's3.mfa.configurable' }
/** Whether these are encrypted follows from the protocol itself. */
const OWN_TRANSPORT = ['ftp', 'ftps', 'sftp', 'smb', 'irods', 'file']
/** `Scheme` names the transport of the connection. */
const SECURE = /^(https|ftps|sftp|davs)$/i
const PLAIN = /^(http|ftp|dav)$/i
/** Images are Mac disk icons in TIFF format, which browsers cannot show: the icon of the protocol is used. */
const IGNORED = new Set(['Disk', 'Icon', 'Bundled'])

const text = (value: PlistValue): string | undefined => ['string', 'number', 'bigint', 'boolean'].includes(typeof value) ? String(value).trim() : undefined
const flag = (value: PlistValue): boolean => /^(true|yes|1)$/i.test(text(value) ?? '')
const list = (value: PlistValue): string[] => (Array.isArray(value) ? value : [value]).map(text).filter((v): v is string => !!v)

/** Reads the content of a `.cyberduckprofile` file. Rejects with `invalid-argument` when required keys are missing. */
export function parseProfile(content: Uint8Array | string): ProfileData {
  const dict = parsePlist(content)
  if (!isPlistDict(dict)) throw new BackendError('invalid-argument', 'Not a connection profile')
  const [protocol, vendor, description] = ['Protocol', 'Vendor', 'Description'].map(key => {
    const value = dict[key] === undefined ? undefined : text(dict[key])
    if (!value) throw new BackendError('invalid-argument', `The connection profile has no ${key}`)
    return value
  }) as [string, string, string]

  const data: Record<string, unknown> = {}
  const oauth: Record<string, unknown> = {}
  const properties: Record<string, string> = {}
  for (const [key, value] of Object.entries(dict)) {
    const plain = text(value)
    if (IGNORED.has(key) || key === 'Protocol') continue
    else if (key === 'Properties') Object.assign(properties, parseOptions(value))
    else if (key === 'Scheme') { if (SECURE.test(plain ?? '')) data.secure = true; else if (PLAIN.test(plain ?? '')) data.secure = false }
    else if (key === 'Default Port') { const port = Number(plain); if (plain && Number.isInteger(port) && port > 0 && port <= 65535) data.defaultPort = port }
    else if (Object.hasOwn(TEXTS, key)) { if (plain) data[TEXTS[key]!] = plain }
    else if (Object.hasOwn(FLAGS, key)) data[FLAGS[key]!] = flag(value)
    else if (Object.hasOwn(LISTS, key)) data[LISTS[key]!] = list(value)
    // An empty client secret is meaningful: the server expects none.
    else if (Object.hasOwn(OAUTH, key)) oauth[OAUTH[key]!] = key === 'Scopes' ? list(value) : key === 'OAuth PKCE' ? flag(value) : key === 'OAuth Redirect Url' ? redirect(plain) : plain
    else if (plain) properties[Object.hasOwn(OPTIONS, key) ? OPTIONS[key]! : key] = plain
  }
  return {
    ...data, protocol, vendor, description,
    ...(Object.keys(oauth).length && { oauth }), ...(Object.keys(properties).length && { properties }),
  }
}

/** The embedded disk images make up almost all of a profile file. */
export function withoutImages(content: Uint8Array): Uint8Array {
  const { Disk: _, Icon: __, ...dict } = parsePlist(content) as PlistDict
  return Buffer.from(buildPlist(dict))
}

/** A dictionary, or an array of `key=value` strings. */
function parseOptions(value: PlistValue): Record<string, string> {
  const entries: [string, string | undefined][] = isPlistDict(value)
    ? Object.entries<PlistValue>(value satisfies PlistDict).map(([k, v]) => [k, text(v)])
    : list(value).map(line => { const i = line.indexOf('='); return i < 0 ? [line, ''] : [line.slice(0, i).trim(), line.slice(i + 1).trim()] })
  return Object.fromEntries(entries.filter((e): e is [string, string] => e[0] !== '' && e[1] !== undefined))
}

/**
 * Specialises the descriptor of a protocol. Schemes of the profile come first, so that its URLs lead back to it. An empty
 * `defaultHostname` removes the one of the protocol. OAuth addresses may be empty: some servers announce them at login.
 */
export function applyProfile(parent: ProtocolDescriptor, profile: ProfileData): ProtocolDescriptor {
  const { protocol: _, oauth, properties, schemes = [], defaultHostname, secure = parent.secure, ...rest } = profile
  const { oauth: inherited, ...base } = parent
  if (defaultHostname !== undefined && defaultHostname !== parent.defaultHostname) {
    // The regions of the protocol are those of its own server.
    delete base.regions
    delete base.region
    delete base.defaultHostname
  }
  return {
    // Sessions of a profile with this flag assume a role, so it is never inherited.
    ...base, bundled: false, roleConfigurable: false, ...rest, id: parent.id, secure: OWN_TRANSPORT.includes(parent.id) ? parent.secure : secure, ...(defaultHostname && { defaultHostname }),
    schemes: [...new Set([...schemes.map(s => s.toLowerCase()), ...parent.schemes])],
    ...((inherited || oauth?.authorizationUrl || oauth?.tokenUrl || oauth?.clientId) && {
      oauth: { authorizationUrl: '', tokenUrl: '', redirectUri: 'http://127.0.0.1:0/callback', scopes: [], ...inherited, ...oauth },
    }),
    ...((parent.properties || properties) && { properties: { ...parent.properties, ...properties } }),
  }
}
