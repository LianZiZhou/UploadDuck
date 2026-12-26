import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { FtpConnectMode, Host, TransferConnectionMode } from '../contracts/host.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { builtinDescriptors } from '../../protocols/index.ts'
import { buildPlist, isPlistDict, parsePlist } from '../plist/index.ts'
import type { PlistDict, PlistValue } from '../plist/index.ts'
import { readSmallFile, writeFileAtomic } from '../preferences/files.ts'

/** Vendor that Cyberduck writes for the protocols it ships with. */
const DEFAULT_VENDOR = 'iterate GmbH'
const ANONYMOUS = 'anonymous'

interface Field {
  /** Dictionary keys that belong to the members read by `read`. */
  keys: string[]
  read: (dict: PlistDict) => Partial<Host>
  write: (host: Host) => Record<string, PlistValue | undefined>
}

/** Numbers and booleans are written as strings by Cyberduck, but other tools use the native types. */
function text(value: PlistValue | undefined): string | undefined {
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  return typeof value === 'string' && value !== '' ? value : undefined
}

function field(key: string, member: keyof Host): Field {
  return {
    keys: [key],
    read: dict => ({ [member]: text(dict[key]) }),
    write: host => ({ [key]: host[member] === undefined || host[member] === '' ? undefined : String(host[member]) }),
  }
}

/** Local files are stored relative to the home folder, so that bookmarks work on other computers. */
const expand = (path: string | undefined) => path && /^~(?=$|[\\/])/.test(path) ? join(homedir(), path.slice(1)) : path
function abbreviate(path: string): string {
  const home = homedir()
  return path === home || path.startsWith(home + sep) ? '~' + path.slice(home.length).replaceAll('\\', '/') : path
}

/** File references; the dictionary variant additionally carries a macOS security-scoped bookmark. */
function localFile(key: string, member: 'identityFile' | 'downloadFolder' | 'clientCertificate'): Field {
  const extended = `${key} Dictionary`
  return {
    keys: [key, extended],
    read(dict) {
      const nested = dict[extended]
      return { [member]: expand(text(dict[key]) ?? (isPlistDict(nested) ? text(nested.Path) : undefined)) }
    },
    write: host => ({ [key]: host[member] && abbreviate(host[member]) || undefined }),
  }
}

const TRANSFER: Record<TransferConnectionMode, string> = { browser: 'browser', single: 'newconnection', multiple: 'concurrent' }
const transferModes = new Map<string | undefined, TransferConnectionMode>([['browser', 'browser'], ['newconnection', 'single'], ['concurrent', 'multiple']])
const connectModes = new Map<string | undefined, FtpConnectMode>([['active', 'active'], ['port', 'active'], ['passive', 'passive'], ['pasv', 'passive']])

const FIELDS: Field[] = [
  field('Protocol', 'protocol'),
  {
    keys: ['Provider'],
    read: dict => { const vendor = text(dict.Provider); return { vendor: vendor === DEFAULT_VENDOR ? undefined : vendor } },
    write: host => ({ Provider: host.vendor || undefined }),
  },
  field('UUID', 'uuid'),
  field('Nickname', 'nickname'),
  { keys: ['Hostname'], read: dict => ({ hostname: text(dict.Hostname) ?? '' }), write: host => ({ Hostname: host.hostname }) },
  {
    keys: ['Port'],
    read: dict => { const port = Number(text(dict.Port)); return { port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined } },
    write: host => ({ Port: String(host.port) }),
  },
  {
    keys: ['Username'],
    read: dict => { const username = text(dict.Username); return username === ANONYMOUS ? { anonymous: true } : { username } },
    write: host => ({ Username: host.anonymous ? ANONYMOUS : host.username || undefined }),
  },
  field('Path', 'defaultPath'),
  localFile('Private Key File', 'identityFile'),
  localFile('Client Certificate', 'clientCertificate'),
  field('Web URL', 'webUrl'),
  localFile('Download Folder', 'downloadFolder'),
  {
    keys: ['Transfer Connection', 'Maximum Connections'],
    read(dict) {
      // Old versions stored the number of connections instead.
      const mode = transferModes.get(text(dict['Transfer Connection'])) ?? (text(dict['Maximum Connections']) === '1' ? 'single' : undefined)
      return { transferMode: mode }
    },
    write: host => ({ 'Transfer Connection': host.transferMode && TRANSFER[host.transferMode] }),
  },
  {
    keys: ['FTP Connect Mode'],
    read: dict => ({ ftpConnectMode: connectModes.get(text(dict['FTP Connect Mode'])?.toLowerCase()) }),
    write: host => ({ 'FTP Connect Mode': host.ftpConnectMode === 'default' ? undefined : host.ftpConnectMode }),
  },
  field('Encoding', 'encoding'),
  field('Timezone', 'timezone'),
  field('Region', 'region'),
  field('Kerberos Realm', 'kerberosRealm'),
  {
    keys: ['Labels'],
    read: dict => { const labels = Array.isArray(dict.Labels) ? dict.Labels.map(text).filter(l => l !== undefined) : []; return { labels: labels.length ? labels : undefined } },
    write: host => ({ Labels: host.labels?.length ? host.labels : undefined }),
  },
  field('Comment', 'comment'),
  {
    keys: ['Workdir Dictionary', 'Workdir'],
    read: dict => ({ workdir: isPlistDict(dict['Workdir Dictionary']) ? text(dict['Workdir Dictionary'].Remote) : text(dict.Workdir) }),
    write: host => ({ 'Workdir Dictionary': host.workdir ? { Type: '[directory]', Remote: host.workdir } : undefined }),
  },
  {
    keys: ['Access Timestamp'],
    read: dict => { const time = Number(text(dict['Access Timestamp'])); return { lastAccessed: Number.isFinite(time) ? time : undefined } },
    write: host => ({ 'Access Timestamp': host.lastAccessed === undefined ? undefined : String(Math.round(host.lastAccessed)) }),
  },
  { keys: ['Readonly'], read: dict => ({ readOnly: text(dict.Readonly) === 'true' || undefined }), write: host => ({ Readonly: host.readOnly ? 'true' : undefined }) },
  {
    // The role has no key of its own: profiles and bookmarks share the option `role_arn`.
    keys: ['Custom'],
    read(dict) {
      const { role_arn, ...custom } = Object.fromEntries(Object.entries(isPlistDict(dict.Custom) ? dict.Custom : {}).map(([k, v]) => [k, typeof v === 'string' ? v : text(v)]).filter((e): e is [string, string] => e[1] !== undefined))
      return { role: role_arn || undefined, custom: Object.keys(custom).length ? custom : undefined }
    },
    write(host) {
      const custom = { ...host.custom, ...(host.role && { role_arn: host.role }) }
      return { Custom: Object.keys(custom).length ? custom : undefined }
    },
  },
]

const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T

/**
 * Bookmark dictionary (`.duck`) to host. `uuid` is empty when the dictionary has none; a missing port becomes the
 * default of the protocol. Rejects dictionaries without a protocol.
 */
export function parseDuck(dict: PlistDict): Host {
  const host = defined<Partial<Host>>(Object.assign({}, ...FIELDS.map(f => f.read(dict))))
  const { protocol } = host
  if (!protocol) throw new BackendError('invalid-argument', 'Bookmark without protocol')
  const port = host.port ?? builtinDescriptors.find(d => d.id === protocol || d.schemes.includes(protocol))?.defaultPort ?? 443
  return { uuid: '', hostname: '', ...host, protocol, port }
}

/** Host to bookmark dictionary. Entries of `original` that are unknown or unchanged are kept as they are. */
export function buildDuck(host: Host, original: PlistDict = {}): PlistDict {
  const dict = { ...original }
  const wanted = defined(host)
  for (const { keys, read, write } of FIELDS) {
    const entries = defined(write(wanted)) as PlistDict
    if (isDeepStrictEqual(defined(read(original)), defined(read(entries)))) continue
    for (const key of keys) delete dict[key]
    Object.assign(dict, entries)
  }
  return dict
}

const MAX_SIZE = 1024 * 1024

/** Raw dictionary of a bookmark file. */
export async function readDuckDict(path: string): Promise<PlistDict> {
  const data = await readSmallFile(path, MAX_SIZE)
  let value: PlistValue
  try { value = parsePlist(data) } catch (e) { throw new BackendError('invalid-argument', `${basename(path)} is not a valid bookmark file`, { path, cause: e }) }
  if (!isPlistDict(value) || !text(value.Protocol)) throw new BackendError('invalid-argument', `${basename(path)} is not a bookmark file`, { path })
  return value
}

/** Reads one bookmark; a missing identifier is replaced by a new one. */
export async function readDuckFile(path: string): Promise<Host> {
  const host = parseDuck(await readDuckDict(path))
  return { ...host, uuid: host.uuid || randomUUID() }
}

/** Atomic write. Unknown entries of an existing file are kept; a damaged one is not replaced. */
export async function writeDuckFile(path: string, host: Host): Promise<void> {
  const original = await readDuckDict(path).catch(e => { if (toBackendError(e).code !== 'local-not-found') throw e; return undefined })
  await writeFileAtomic(path, buildPlist(buildDuck(host, original)))
}
