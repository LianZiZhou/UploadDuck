import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { open, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BackendError } from '../errors.ts'
import type { KerberosConfig } from './config.ts'
import type { Environment } from './environment.ts'
import type { EncryptionKey } from './enctypes.ts'
import type { Credential, Principal } from './messages.ts'

/** Tickets of one user, as `kinit` stores them. */
export interface CredentialCache {
  name: string
  principal: Principal
  credentials: Credential[]
  /** Milliseconds that the clock of the KDC was ahead when the user logged in. */
  offset: number
}

const MAX_SIZE = 16 * 1024 * 1024
/** Kinds of caches that only the libraries of the system can read. */
const SYSTEM_CACHES: Record<string, string> = { KEYRING: 'the Linux kernel', KCM: 'a system service', API: 'the memory of the system', MSLSA: 'the Windows logon session', MEMORY: 'the memory of another program' }

/** Credential cache FILE format, versions 3 and 4. */
export function parseCache(data: Buffer, name: string): CredentialCache {
  const damaged = (cause?: unknown) => new BackendError('local-io', `The Kerberos credential cache ${name} is damaged`, { cause })
  if (data[0] !== 5) throw damaged()
  const version = data[1]
  if (version !== 3 && version !== 4) throw new BackendError('unsupported', `The format of the Kerberos credential cache ${name} is not supported`)
  let at = 2
  const u16 = () => { at += 2; return data.readUInt16BE(at - 2) }
  const u32 = () => { at += 4; return data.readUInt32BE(at - 4) }
  // Copied, as one ticket may be kept much longer than the file.
  const bytes = (length: number) => { if (length > data.length - at) throw new RangeError('Truncated'); at += length; return Buffer.from(data.subarray(at - length, at)) }
  const text = () => bytes(u32()).toString('utf8')
  // Every entry takes some bytes, so that a wrong count ends with the file.
  const list = <T>(read: () => T): T[] => { const items: T[] = []; for (let n = u32(); n > 0; n--) items.push(read()); return items }
  const readPrincipal = (): Principal => {
    const type = u32()
    let count = u32()
    const realm = text()
    const parts: string[] = []
    for (; count > 0; count--) parts.push(text())
    return { type, realm, name: parts }
  }
  const readKey = (): EncryptionKey => {
    const type = u16()
    if (version === 3) u16()
    return { type, value: bytes(u32()) }
  }
  const tagged = () => list(() => { u16(); bytes(u32()) })
  try {
    let offset = 0
    if (version === 4) {
      const end = u16() + at
      while (at < end) {
        const tag = u16(), value = bytes(u16())
        if (tag === 1 && value.length === 8) offset = value.readInt32BE(0) * 1000 + Math.trunc(value.readInt32BE(4) / 1000)
      }
      if (at !== end) throw new RangeError('Bad header')
    }
    const principal = readPrincipal()
    const credentials: Credential[] = []
    while (at < data.length) {
      const client = readPrincipal(), server = readPrincipal(), key = readKey()
      const authTime = u32(), startTime = u32(), endTime = u32(), renewTill = u32()
      const userToUser = bytes(1)[0] !== 0
      const flags = u32()
      tagged()
      tagged()
      const ticket = bytes(u32())
      bytes(u32())
      // Settings of the libraries are stored like tickets.
      if (server.realm !== 'X-CACHECONF:' && !userToUser) credentials.push({ client, server, key, flags, authTime, startTime: startTime || authTime, endTime, renewTill, ticket })
    }
    return { name, principal, credentials, offset }
  } catch (e) {
    throw damaged(e)
  }
}

async function readCacheFile(path: string, name = `FILE:${path}`): Promise<CredentialCache | undefined> {
  try {
    const file = await open(path)
    try {
      if ((await file.stat()).size > MAX_SIZE) throw new BackendError('unsupported', `${path} is too large for a Kerberos credential cache`)
      return parseCache(await file.readFile(), name)
    } finally { await file.close() }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    if (cause instanceof BackendError) throw cause
    throw new BackendError('local-access-denied', `The Kerberos credential cache ${path} cannot be read`, { path, cause })
  }
}

/** Caches of a `DIR:` collection, the primary one first. */
async function readFolder(folder: string): Promise<CredentialCache[]> {
  const primary = (await readFile(join(folder, 'primary'), 'utf8').catch(() => 'tkt')).trim()
  const names = (await readdir(folder).catch(() => [])).filter(n => n.startsWith('tkt')).sort((a, b) => Number(b === primary) - Number(a === primary))
  const caches = await Promise.all(names.map(n => readCacheFile(join(folder, n), `DIR::${join(folder, n)}`)))
  return caches.filter(c => c !== undefined)
}

/** Reads the cache with this name, e.g. `/tmp/krb5cc_1000` or `DIR:/run/user/1000/krb5cc`. */
async function readNamed(name: string): Promise<CredentialCache[]> {
  // A single letter is a drive.
  const [, type, rest] = /^([A-Za-z]{2,}):(.*)$/s.exec(name) ?? [undefined, 'FILE', name]
  const kind = type!.toUpperCase()
  if (kind === 'DIR' && !rest!.startsWith(':')) return readFolder(rest!)
  if (kind !== 'FILE' && kind !== 'DIR') {
    const place = SYSTEM_CACHES[kind]
    throw new BackendError('unsupported', `The Kerberos credential cache ${name} is not supported${place ? `, because its tickets are in ${place}` : ''}. Set KRB5CCNAME to a file and log in again with kinit.`)
  }
  const cache = await readCacheFile(kind === 'DIR' ? rest!.slice(1) : rest!, name)
  return cache ? [cache] : []
}

/** All caches where tickets of the user are expected, the default one first. */
export async function readCaches(config: KerberosConfig, e: Environment): Promise<CredentialCache[]> {
  const configured = e.variables.KRB5CCNAME || config.cacheName || (e.platform === 'win32' ? await windowsSetting(e) : undefined)
  if (configured) return readNamed(configured)
  // `kinit` of MIT Kerberos and of Java, respectively.
  const files = e.platform === 'win32' ? [join(e.temporary, 'krb5cc'), join(e.variables.USERPROFILE ?? homedir(), `krb5cc_${e.username}`)] : [`/tmp/krb5cc_${e.uid}`]
  return (await Promise.all(files.map(f => readCacheFile(f)))).filter(c => c !== undefined)
}

/** Default cache selected in the ticket manager of MIT Kerberos for Windows. */
async function windowsSetting(e: Environment): Promise<string | undefined> {
  const { ProgramFiles, SystemRoot } = e.variables
  if (!ProgramFiles || !SystemRoot || !existsSync(join(ProgramFiles, 'MIT/Kerberos'))) return undefined
  for (const hive of ['HKCU', 'HKLM']) {
    const output = await new Promise<string>(resolve => { execFile(join(SystemRoot, 'System32/reg.exe'), ['query', `${hive}\\Software\\MIT\\Kerberos5`, '/v', 'ccname'], { windowsHide: true, timeout: 5000 }, (_, stdout) => resolve(stdout)) })
    const name = /^\s*ccname\s+REG_SZ\s+(.+?)\s*$/m.exec(output)?.[1]
    if (name) return name
  }
  return undefined
}
