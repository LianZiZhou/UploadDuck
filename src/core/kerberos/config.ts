import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { BackendError } from '../errors.ts'
import { SUPPORTED } from './enctypes.ts'
import { expandTokens } from './environment.ts'
import type { Environment } from './environment.ts'

/** The part of krb5.conf that a client with a ticket needs. */
export interface KerberosConfig {
  defaultRealm?: string
  /** `default_ccache_name` */
  cacheName?: string
  /** Addresses as written in the configuration, by realm. */
  kdcs: Map<string, string[]>
  /** Realms by host name, or by domain with a leading dot. */
  domains: Map<string, string>
  dnsLookupKdc: boolean
  dnsLookupRealm: boolean
  /**
   * Replace the host name with the one that DNS returns: always, never, or when the KDC does not know it as entered. Whoever controls
   * the network can then choose the service, so that it has to be configured, unlike in MIT Kerberos.
   */
  canonicalize: 'always' | 'never' | 'fallback'
  /** Canonical names come from the address of the host. */
  reverseLookup: boolean
  enctypes: readonly number[]
  /** Longer requests go over TCP first. */
  udpLimit: number
}

/** Values by path, e.g. `realms`, `EXAMPLE.NET`, `kdc`, in the order of the files. */
interface Section { values: Map<string, string[]>; sections: Map<string, Section> }
const newSection = (): Section => ({ values: new Map(), sections: new Map() })
const MAX_INCLUDES = 100

/** Default files; all that exist are merged and the first value counts. */
export function configFiles(e: Environment): string[] {
  const v = e.variables, windows = e.platform === 'win32'
  if (v.KRB5_CONFIG) return v.KRB5_CONFIG.split(windows ? ';' : ':').filter(Boolean)
  // Every user may create folders in ProgramData, so that only the one of an installed MIT Kerberos can be trusted.
  if (windows) return [v.APPDATA && win32.join(v.APPDATA, 'MIT/Kerberos5/krb5.ini'), v.ProgramData && hasMitKerberos(e) && win32.join(v.ProgramData, 'MIT/Kerberos5/krb5.ini'), v.SystemRoot && win32.join(v.SystemRoot, 'krb5.ini')].filter(f => !!f) as string[]
  if (e.platform === 'darwin') return [posix.join(v.HOME ?? homedir(), 'Library/Preferences/edu.mit.Kerberos'), '/Library/Preferences/edu.mit.Kerberos', '/etc/krb5.conf']
  return ['/etc/krb5.conf', '/usr/local/etc/krb5.conf']
}

/** MIT Kerberos for Windows is installed. */
export const hasMitKerberos = ({ variables: { ProgramFiles } }: Environment): boolean => !!ProgramFiles && existsSync(win32.join(ProgramFiles, 'MIT/Kerberos'))

export async function loadConfig(e: Environment): Promise<KerberosConfig> {
  const root = newSection()
  const state = { includes: 0 }
  for (const file of configFiles(e)) await readConfigFile(file, root, e, state, true)
  const defaults = root.sections.get('libdefaults') ?? newSection()
  const value = (name: string) => defaults.values.get(name)?.[0]
  const flag = (name: string, fallback: boolean) => { const v = value(name); return v === undefined ? fallback : isTrue(v) }
  const defaultRealm = value('default_realm'), cacheName = value('default_ccache_name'), canonicalize = value('dns_canonicalize_hostname')
  const permitted = enctypes(value('permitted_enctypes')), requested = enctypes(value('default_tgs_enctypes') ?? value('permitted_enctypes'))
  return {
    ...(defaultRealm && { defaultRealm }), ...(cacheName && { cacheName: expandTokens(cacheName, e) }),
    kdcs: new Map([...root.sections.get('realms')?.sections ?? []].flatMap(([realm, s]) => { const kdcs = s.values.get('kdc'); return kdcs ? [[realm, kdcs]] : [] })),
    domains: new Map([...root.sections.get('domain_realm')?.values ?? []].map(([domain, [realm]]) => [domain.toLowerCase(), realm!])),
    dnsLookupKdc: flag('dns_lookup_kdc', flag('dns_fallback', true)), dnsLookupRealm: flag('dns_lookup_realm', flag('dns_fallback', false)),
    canonicalize: canonicalize === undefined ? 'never' : canonicalize.toLowerCase() === 'fallback' ? 'fallback' : isTrue(canonicalize) ? 'always' : 'never',
    reverseLookup: flag('rdns', true),
    enctypes: requested.filter(t => permitted.includes(t)),
    udpLimit: Number(value('udp_preference_limit') ?? 1465) || 0,
  }
}

const isTrue = (text: string): boolean => /^(y|yes|t|true|1|on)$/i.test(text)

const ENCTYPES: Record<string, readonly number[]> = {
  default: SUPPORTED, aes: SUPPORTED,
  'aes256-cts-hmac-sha1-96': [18], 'aes256-cts': [18], 'aes256-sha1': [18], 'aes128-cts-hmac-sha1-96': [17], 'aes128-cts': [17], 'aes128-sha1': [17],
  'aes256-cts-hmac-sha384-192': [20], 'aes256-sha2': [20], 'aes128-cts-hmac-sha256-128': [19], 'aes128-sha2': [19],
}
/** Outdated types in the list are ignored. */
function enctypes(list: string | undefined): readonly number[] {
  if (list === undefined) return SUPPORTED
  const types = new Set<number>()
  for (const item of list.toLowerCase().split(/[\s,]+/)) {
    const [, sign, name] = /^([+-]?)(.*)$/.exec(item)!
    for (const type of ENCTYPES[name!] ?? []) { if (sign === '-') types.delete(type); else types.add(type) }
  }
  return [...types]
}

async function readConfigFile(file: string, root: Section, e: Environment, state: { includes: number }, optional = false): Promise<void> {
  if (state.includes++ > MAX_INCLUDES) throw new BackendError('invalid-argument', 'The Kerberos configuration includes too many files')
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (cause) {
    if (optional && ['ENOENT', 'ENOTDIR'].includes((cause as NodeJS.ErrnoException).code ?? '')) return
    throw new BackendError('local-io', `The Kerberos configuration ${file} cannot be read`, { path: file, cause })
  }
  /** Open sections, innermost last. */
  let open: Section[] = []
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const include = /^(include|includedir)\s+(.+)$/.exec(line)
    if (include && !raw.startsWith(' ') && !raw.startsWith('\t')) {
      const path = expandTokens(include[2]!, e)
      const files = include[1] === 'include' ? [path] : await configFolder(path)
      for (const f of files) await readConfigFile(f, root, e, state)
      continue
    }
    const header = /^\[([^\]]+)\]\*?$/.exec(line)
    if (header) { open = [subsection(root, header[1]!)]; continue }
    if (/^module\s/.test(line)) continue
    if (/^\}\*?$/.test(line) && open.length > 1) { open.pop(); continue }
    const relation = /^([^=\s]+?)\*?\s*=\s*(.*)$/.exec(line)
    if (!relation || !open.length) throw new BackendError('invalid-argument', `The Kerberos configuration ${file} is not valid in line ${index + 1}`, { path: file })
    const [, name, value] = relation as unknown as [string, string, string]
    const section = open.at(-1)!
    if (value === '{') { open.push(subsection(section, name)); continue }
    const list = section.values.get(name) ?? []
    list.push(unquote(value))
    section.values.set(name, list)
  }
}
function subsection(parent: Section, name: string): Section {
  let section = parent.sections.get(name)
  if (!section) parent.sections.set(name, section = newSection())
  return section
}
const unquote = (value: string): string => /^".*"$/.test(value) ? value.slice(1, -1).replace(/\\(.)/g, (_, c: string) => ({ n: '\n', t: '\t', b: '\b' })[c] ?? c) : value

/** Files that packages leave behind (`.rpmsave`, `~`) are not read. */
async function configFolder(folder: string): Promise<string[]> {
  const names = await readdir(folder).catch((cause: unknown) => { throw new BackendError('local-io', `The folder ${folder} of the Kerberos configuration cannot be read`, { path: folder, cause }) })
  return names.filter(n => /^[\w-]+$/.test(n) || /^[^.].*\.conf$/.test(n)).sort().map(n => posix.join(folder, n))
}

/** Realm that the configuration assigns to a host. */
export function realmOfHost(config: KerberosConfig, host: string): string | undefined {
  for (let name = host; name; name = name.startsWith('.') ? name.slice(1) : /\..*$/.exec(name)?.[0] ?? '') {
    const realm = config.domains.get(name)
    if (realm) return realm
  }
  return undefined
}
