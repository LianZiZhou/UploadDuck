import type { ImportEnvironment } from './environment.ts'
import { BackendError } from '../errors.ts'
import { below, firstExisting, readText, type ImporterDefinition } from './definition.ts'
import { findKey, isRegistryPath, parseRegistryExport, type RegistryKey } from './registry.ts'
import { createSite, type ImportedSite, type ImportProtocol, type Skip } from './site.ts'
import { hexBytes, parseIni, percentDecode, plausible } from './text.ts'

const KEY = 'HKEY_CURRENT_USER\\Software\\Martin Prikryl\\WinSCP 2'
/** `Ftps` value; others are 0 for none, and 2 and 3 for SSL and TLS on request. */
const IMPLICIT_TLS = '1'
interface Session { name: string; get(key: string): string | undefined }
interface Configuration { sessions: Session[]; masterPassword: boolean }

function fromRegistry(root: RegistryKey | undefined): Configuration {
  const get = (key: RegistryKey, name: string): string | undefined => {
    const value = key.values.get(name.toLowerCase())
    if (value === undefined || value === '') return undefined
    // The registry holds plain text except for local paths and texts outside the ANSI code page.
    return /^%EF%BB%BF|%5C/i.test(String(value)) ? percentDecode(String(value)) : String(value)
  }
  const security = root?.keys.get('configuration')?.keys.get('security')
  return {
    sessions: [...root?.keys.get('sessions')?.keys.values() ?? []].map(key => ({ name: key.name, get: name => get(key, name) })),
    masterPassword: security?.values.get('usemasterpassword') === 1,
  }
}

function fromIni(text: string): Configuration {
  const sections = parseIni(text)
  if (!sections.some(s => /^(configuration|sessions)(\\|$)/i.test(s.name))) throw new BackendError('interoperability', 'The file is not a WinSCP configuration')
  return {
    sessions: sections.filter(s => /^sessions\\/i.test(s.name)).map(s => ({
      name: s.name.slice('sessions\\'.length),
      get: name => { const value = s.values.get(name.toLowerCase()); return value && percentDecode(value) },
    })),
    masterPassword: sections.some(s => s.name.toLowerCase() === 'configuration\\security' && s.get('UseMasterPassword') === '1'),
  }
}

async function load(path: string, env: ImportEnvironment): Promise<Configuration> {
  if (isRegistryPath(path)) return fromRegistry(await env.registry(path))
  const text = await readText(path)
  if (/^\s*(Windows Registry Editor|REGEDIT4)/.test(text)) return fromRegistry(findKey(parseRegistryExport(text), KEY))
  return fromIni(text)
}

/**
 * Removes the obfuscation of the `Password` value. Every byte is inverted and combined with 0xA3. The record holds a marker,
 * a version, the length, the number of filler bytes, the filler, and user name + host name + password.
 */
export function revealPassword(value: string, login: string): string | undefined {
  const data = Buffer.from(hexBytes(value)?.map(byte => ~(byte ^ 0xa3)) ?? [])
  if (data.length < 3) return undefined
  let at = 0
  let length = data[at++]!
  const marked = length === 0xff
  if (marked) {
    const version = data[at++]
    // Version 1 is encrypted with the master password.
    if (version !== 0 && version !== 2) return undefined
    length = data[at++] ?? 0
    if (version === 2) length = length << 8 | (data[at++] ?? 0)
  }
  at += 1 + (data[at] ?? 0)
  const text = data.toString('utf8', at, at + length)
  if (at + length > data.length) return undefined
  if (!marked) return plausible(text)
  return text.startsWith(login) ? plausible(text.slice(login.length)) : undefined
}

function protocolOf(session: Session): ImportProtocol | undefined {
  const tls = (session.get('Ftps') ?? '0') !== '0'
  switch (session.get('FSProtocol') ?? '1') {
    case '0': case '1': case '2': return 'sftp'
    case '5': return tls ? 'ftps' : 'ftp'
    case '6': return tls ? 'davs' : 'dav'
    case '7': return 's3'
    default: return undefined
  }
}

function read(session: Session, masterPassword: boolean, skip: Skip): ImportedSite | undefined {
  const get = session.get
  const protocol = protocolOf(session)
  const path = percentDecode(session.name).split('/')
  const nickname = path.pop()
  if (nickname === 'Default Settings' || get('IsWorkspace') === '1') return undefined
  const hostname = get('HostName')
  const username = get('UserName')
  const hidden = get('Password')
  const ftp = protocol === 'ftp' || protocol === 'ftps'
  return createSite({
    protocol, hostname, username, nickname, labels: path, port: get('PortNumber'), implicit: get('Ftps') === IMPLICIT_TLS,
    password: masterPassword ? undefined : hidden ? revealPassword(hidden, (username ?? '') + (hostname ?? '')) : get('PasswordPlain'),
    defaultPath: get('RemoteDirectory'),
    downloadFolder: get('LocalDirectory'),
    identityFile: protocol === 'sftp' ? get('PublicKeyFile') : undefined,
    clientCertificate: protocol === 'davs' || protocol === 'ftps' ? get('TlsCertificateFile') : undefined,
    ftpConnectMode: ftp && get('FtpPasvMode') === '0' ? 'active' : undefined,
    encoding: ftp && get('Utf') === '1' ? 'UTF-8' : undefined,
    region: protocol === 's3' ? get('S3DefaultRegion') : undefined,
    role: protocol === 's3' ? get('S3RoleArn') : undefined,
    comment: get('Note'),
  }, skip)
}

export const winscp: ImporterDefinition = {
  id: 'winscp',
  name: 'WinSCP',
  // The application itself also prefers a file next to the program, then the roaming one, and the registry last.
  locate: async env => await firstExisting(
    ...env.programFiles.map(root => below(root, 'WinSCP', 'WinSCP.ini')),
    below(env.localAppData, 'Programs', 'WinSCP', 'WinSCP.ini'),
    below(env.appData, 'WinSCP.ini'),
  ) ?? ((await env.registry(KEY))?.keys.has('sessions') ? KEY : undefined),
  async read(path, env, skip) {
    const { sessions, masterPassword } = await load(path, env)
    return sessions.map(session => read(session, masterPassword, skip)).filter(site => site !== undefined)
  },
}
