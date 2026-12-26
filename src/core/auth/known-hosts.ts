import { createHash, createHmac, randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { domainToASCII } from 'node:url'
import type { HostKeyCallback, Logger, OptionReader } from '../contracts/context.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { locked } from '../preferences/files.ts'
import { readOptional, replaceFile } from './files.ts'
import type { Prompts } from './prompts.ts'
import { createSingleFlight } from './single-flight.ts'
import { keyType, parseHostCertificate } from './ssh-certificate.ts'

export interface KnownHostEntry {
  /** Comma separated patterns, or one hashed name. */
  names: string
  marker?: 'cert-authority' | 'revoked'
  type: string
  /** Base64 key blob. */
  key: string
}

/** Undefined for comments, blank and malformed lines, and for keys of SSH 1. */
export function parseKnownHostsLine(line: string): KnownHostEntry | undefined {
  const [, marker, names, type, key] = /^\s*(?:@(\S+)\s+)?([^\s#@]\S*)\s+([a-z]\S*)\s+([A-Za-z0-9+/]+=*)(?:\s|$)/.exec(line) ?? []
  if (!names || !type || !key || (marker !== undefined && marker !== 'cert-authority' && marker !== 'revoked')) return undefined
  return { names, type, key, ...(marker && { marker }) }
}

/** Name used in the file: the port is only written when it is not 22. */
export function knownHostsName(hostname: string, port: number): string {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const host = /[^\x00-\x7f]/.test(name) ? domainToASCII(name) || name : name
  return port === 22 ? host : `[${host}]:${port}`
}

export function hashKnownHostsName(name: string, salt: Uint8Array = randomBytes(20)): string {
  return `|1|${Buffer.from(salt).toString('base64')}|${createHmac('sha1', salt).update(name).digest('base64')}`
}

export function matchesKnownHost(entry: KnownHostEntry, name: string): boolean {
  if (entry.names.startsWith('|')) {
    const [, version, salt = ''] = entry.names.split('|')
    return version === '1' && hashKnownHostsName(name, Buffer.from(salt, 'base64')) === entry.names
  }
  let matched = false
  for (const pattern of entry.names.toLowerCase().split(',')) {
    const negated = pattern.startsWith('!')
    if (!wildcard(negated ? pattern.slice(1) : pattern).test(name)) continue
    if (negated) return false
    matched = true
  }
  return matched
}

function wildcard(pattern: string): RegExp {
  return new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
}

/** `SHA256:...` as printed by `ssh-keygen -l`. */
export function hostKeyFingerprint(blob: Uint8Array): string {
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
}

/** Adds a key and drops outdated keys of the same type, which may share a line with other hosts. */
export function updateKnownHosts(content: string, name: string, type: string, key: string, hashed = false): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split(/\r?\n/).flatMap(line => {
    const entry = parseKnownHostsLine(line)
    if (!entry || entry.marker || entry.type !== type || !matchesKnownHost(entry, name)) return [line]
    const names = entry.names.startsWith('|') ? [] : entry.names.split(',')
    const others = names.filter(n => n.toLowerCase() !== name)
    // Patterns stay: they also stand for other hosts.
    if (others.length === names.length && names.length) return [line]
    return others.length ? [line.replace(entry.names, () => others.join(','))] : []
  })
  while (lines.length && lines.at(-1) === '') lines.pop()
  return [...lines, `${hashed ? hashKnownHostsName(name) : name} ${type} ${key}`, ''].join(eol)
}

/** Host key decisions shared by all sessions; the prompts differ by window. */
export interface KnownHosts {
  verify(prompts: Prompts, host: { hostname: string; port: number }, blob: Uint8Array): Promise<boolean>
  knownTypes(host: { hostname: string; port: number }): Promise<string[]>
}

export interface KnownHostsOptions {
  /** `ssh.knownhosts` (file) and `ssh.knownhosts.hostname.hash`. */
  preferences: OptionReader
  log: Logger
  /** Read-only files of the system. */
  global?: string[]
  platform?: NodeJS.Platform
}

export function createKnownHosts(o: KnownHostsOptions): KnownHosts {
  const { preferences, log, platform = process.platform, global = systemFiles(platform) } = o
  /** Accepted until the application quits. */
  const session = new Set<string>()
  const flight = createSingleFlight()
  /** Keeps the bytes of comments, whatever their encoding is. */
  const encoding = 'latin1'
  const file = () => preferences.getString('ssh.knownhosts', '~/.ssh/known_hosts').replace(/^~(?=$|[\\/])/, os.homedir())

  async function entries(): Promise<KnownHostEntry[]> {
    const read = async (f: string) => {
      const content = await readOptional(f, encoding).catch((e: unknown) => { log.warn('Cannot read known hosts', { file: f, error: e }); return undefined })
      return (content ?? '').split(/\r?\n/).flatMap(line => parseKnownHostsLine(line) ?? [])
    }
    const [own, ...others] = await Promise.all([file(), ...global].map(read))
    // Every user may create folders in ProgramData, so that file must not make a server trusted. A revocation does no harm.
    return [...own!, ...others.flat().filter(e => platform !== 'win32' || e.marker === 'revoked')]
  }
  /** Entries for the port, and those recorded without port, which hold for the whole machine. */
  async function lookup(host: { hostname: string; port: number }): Promise<{ own: KnownHostEntry[]; general: KnownHostEntry[] }> {
    const all = await entries()
    const find = (port: number) => all.filter(e => matchesKnownHost(e, knownHostsName(host.hostname, port)))
    return { own: find(host.port), general: host.port === 22 ? [] : find(22) }
  }

  async function check(prompts: Prompts, host: { hostname: string; port: number }, blob: Uint8Array): Promise<boolean> {
    const name = knownHostsName(host.hostname, host.port)
    // It would be a pattern, a list or another line in the file.
    if (!name || /[\s,*?!|#@]/.test(name)) throw new BackendError('invalid-argument', 'The server name is not valid')
    const { own, general } = await lookup(host)
    const matching = [...own, ...general]
    const certificate = parseHostCertificate(blob)
    const key = Buffer.from(certificate?.key ?? blob)
    const encoded = key.toString('base64')
    const revoked = new Set(matching.filter(e => e.marker === 'revoked').map(e => e.key))
    if (revoked.has(encoded) || (certificate && revoked.has(certificate.authority.toString('base64')))) {
      throw new BackendError('host-key-rejected', `The host key of ${host.hostname} is marked as revoked. The server may be compromised.`)
    }
    if (certificate) {
      const authority = certificate.authority.toString('base64')
      const problem = !matching.some(e => e.marker === 'cert-authority' && e.key === authority) ? 'unknown authority' : certificateProblem(certificate, host.hostname)
      if (!problem) return true
      // Like OpenSSH: go on with the certified key as if it were an ordinary one.
      log.info('Host certificate is not usable', { host: name, problem })
    }
    const keys = own.filter(e => !e.marker)
    if (keys.some(e => e.key === encoded) || session.has(`${name} ${encoded}`)) return true
    if (!keys.length && general.some(e => !e.marker && e.key === encoded)) return true

    const type = keyType(key)
    if (!/^[\w.@-]+$/.test(type)) throw new BackendError('interoperability', 'The server sent an invalid host key')
    // `knownTypes` makes the server offer a known type first, so another type means that the known key is gone.
    const changed = keys.length > 0
    const { accept, always } = await prompts.ask({ kind: 'host-key', hostname: host.hostname, port: host.port, type, fingerprint: hostKeyFingerprint(key), changed })
    if (!accept) return false
    session.add(`${name} ${encoded}`)
    if (always) {
      // The application and the command line client may save at the same time.
      await locked(file(), async () => replaceFile(file(), updateKnownHosts(await readOptional(file(), encoding) ?? '', name, type, encoded, preferences.getBoolean('ssh.knownhosts.hostname.hash', false)), encoding))
        .catch((e: unknown) => log.warn('Cannot save the host key', { file: file(), error: e }))
    }
    return true
  }

  return {
    // Parallel connections meet the same key: ask once. The window withdraws the question when the connection is canceled.
    verify: (prompts, host, blob) => flight(`${knownHostsName(host.hostname, host.port)} ${Buffer.from(blob).toString('base64')}`, undefined, () => check(prompts, host, blob), prompts)
      .catch((e: unknown) => { throw toBackendError(e, { fallback: 'interoperability' }) }),
    async knownTypes(host) {
      const { own, general } = await lookup(host)
      const usable = own.some(e => !e.marker) ? own : [...own, ...general]
      return [...new Set(usable.filter(e => e.marker !== 'revoked').flatMap(e => e.marker ? CERTIFICATE_TYPES : e.type))]
    },
  }
}

const CERTIFICATE_TYPES = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'].map(t => `${t}-cert-v01@openssh.com`)

function certificateProblem(c: NonNullable<ReturnType<typeof parseHostCertificate>>, hostname: string): string | undefined {
  const now = BigInt(Math.floor(Date.now() / 1000))
  if (!c.signed) return 'invalid signature'
  if (!c.host) return 'not a host certificate'
  if (now < c.validAfter || now >= c.validBefore) return 'expired or not yet valid'
  if (c.criticalOptions) return 'unknown critical option'
  if (c.principals.length && !c.principals.some(p => wildcard(p.toLowerCase()).test(hostname.toLowerCase()))) return 'issued for another host'
  return undefined
}

function systemFiles(platform: NodeJS.Platform): string[] {
  return [platform === 'win32' ? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'ssh', 'ssh_known_hosts') : '/etc/ssh/ssh_known_hosts']
}

export function createHostKeyCallback(knownHosts: KnownHosts, prompts: Prompts): HostKeyCallback {
  return { verify: (host, key) => knownHosts.verify(prompts, host, key.blob), knownTypes: host => knownHosts.knownTypes(host) }
}
