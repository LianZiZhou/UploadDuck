import { createHash } from 'node:crypto'
import type { Host, PreferenceStore, ProfileRegistry, ProtocolDescriptor } from '../core/contracts/index.ts'
import { toBackendError } from '../core/errors.ts'
import { parseHostReference } from '../core/host/index.ts'
import { UsageError } from './arguments.ts'
import { hasWildcard, LITERAL_QUESTION, LITERAL_STAR, unescapeLiterals } from './glob.ts'

/** A URL of the command line. */
export interface Target {
  host: Host
  descriptor: ProtocolDescriptor
  /** The user name was given in the URL. */
  named: boolean
  password?: string
  /** Absolute, or relative to the home folder when it starts with `~`. Undefined when the URL has none. */
  path?: string
  /** Path with wildcards, see `glob.ts`. */
  pattern?: string
  /** The path ends with a slash. */
  folder: boolean
  /** Path of the bookmark for this server: the folder that its web address stands for. */
  documentRoot?: string
}

/** `C:\\folder`, `C:` and `\\\\server\\share`: a scheme has at least two letters. */
export const isWindowsPath = (text: string) => /^[a-z]:(?![^\\/])/i.test(text) || text.startsWith('\\\\')
export const schemeOf = (text: string) => /^([a-z][a-z0-9+.-]+):/i.exec(text)?.[1]?.toLowerCase()
/** Error messages must not show a password, not even a part of one. */
const withoutPassword = (text: string) => text.replace(/:[^:@]*@/, ':********@')

/** `parseHostReference` is made for input fields: it drops spaces around the address, which can be a part of the name here. */
function literally(input: string, local: boolean): string {
  const text = input.replace(/^\s+|\s+$/g, spaces => encodeURIComponent(spaces))
  // A drive letter after `file:` would be taken for a folder in the home folder.
  return local ? text.replace(/^(file:(?:\/\/)?)(?=[a-z]:(?:[\\/]|$))/i, '$1/') : text
}

export interface TargetContext {
  profiles: ProfileRegistry
  preferences: PreferenceStore
  bookmarks: Host[]
  /** Protocol given with `--profile`, for URLs without a scheme or with one of its own. */
  descriptor?: ProtocolDescriptor
  /** User name for URLs without one. */
  username?: string
}

export function parseTarget(input: string, { profiles, preferences, bookmarks, descriptor: chosen, username }: TargetContext): Target {
  const shown = withoutPassword(input)
  if (isWindowsPath(input)) throw new UsageError(`${input} is a local path. The remote file comes first, as a URL such as ${input.startsWith('\\\\') ? `smb:${input.replaceAll('\\', '/')}` : 'sftp://server/folder/'}`)
  const scheme = schemeOf(input), known = scheme === undefined ? [] : profiles.forScheme(scheme)
  const profile = !known.length || chosen?.schemes.includes(scheme!) || chosen?.vendor?.toLowerCase() === scheme ? chosen : undefined
  if (!profile && !scheme) throw new UsageError(`${shown} is not a URL. It has to start with a protocol, such as sftp://server/folder/`)
  if (!profile && !known.length) throw new UsageError(`There is no protocol for ${scheme}: URLs. uduck --help lists all protocols`)
  // The preferred user name is only a last resort, and a bookmark knows better.
  const unnamed: PreferenceStore = { ...preferences, getString: (key, fallback) => key === 'connection.login.name' ? '' : preferences.getString(key, fallback) }
  let reference
  try {
    reference = parseHostReference(literally(input, (profile ?? known[0]!).category === 'local').replace(/%2A/gi, LITERAL_STAR).replace(/%3F/gi, LITERAL_QUESTION), profiles, unnamed, profile ? { descriptor: profile } : {})
  } catch (e) {
    if (shown !== input) throw new UsageError(`${shown} is not a valid URL. Special characters in passwords have to be written in percent-encoding, such as %2F for /`)
    throw new UsageError(toBackendError(e).message)
  }
  const { path, folder, password } = reference
  const { username: own, defaultPath, ...server } = reference.host
  const descriptor = profile ?? profiles.find(server.protocol, server.vendor)!
  const named = own !== undefined || server.anonymous === true
  const user = own !== undefined ? unescapeLiterals(own) : named ? undefined : username
  const { host, documentRoot } = withBookmark({
    ...server, ...(user === 'anonymous' && descriptor.anonymousConfigurable ? { anonymous: true } : user && { username: user }),
    ...(defaultPath !== undefined && { defaultPath: unescapeLiterals(defaultPath) }),
  }, bookmarks)
  const preferred = preferences.getString('connection.login.name', '')
  if (!host.username && !host.anonymous && preferred && descriptor.usernameConfigurable) host.username = preferred
  return {
    host, descriptor, named, folder, ...(documentRoot !== undefined && { documentRoot }), ...(password !== undefined && { password: unescapeLiterals(password) }),
    ...(path !== undefined && { path: unescapeLiterals(path), ...(hasWildcard(path) && { pattern: path }) }),
  }
}

/** Settings of the bookmark for this server and user, such as the private key or the character set. */
function withBookmark(host: Host, bookmarks: Host[]): Pick<Target, 'host' | 'documentRoot'> {
  const user = (h: Host) => h.anonymous ? 'anonymous' : h.username
  const matches = bookmarks.filter(b => b.protocol === host.protocol && b.vendor === host.vendor && b.hostname.toLowerCase() === host.hostname.toLowerCase() && b.port === host.port
    && (user(host) === undefined || user(b) === user(host)))
  const [first] = matches
  // Several accounts: only the user knows which one is meant.
  if (!first || (matches.length > 1 && (user(first) === undefined || matches.some(b => user(b) !== user(first))))) return { host: { ...host, uuid: stableId(host) } }
  const { defaultPath: documentRoot, ...bookmark } = first
  return { host: { ...bookmark, ...(host.defaultPath !== undefined && { defaultPath: host.defaultPath }) }, ...(documentRoot !== undefined && { documentRoot }) }
}

/** Tokens of accounts without user name are stored under the identifier, so it has to be the same in every run. */
function stableId({ protocol, vendor, hostname, port, username }: Host): string {
  const hex = createHash('sha256').update(JSON.stringify(['uduck', protocol, vendor, hostname.toLowerCase(), port, username])).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
