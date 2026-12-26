import { child, textOf, type XmlNode } from '../net/xml.ts'
import { BackendError } from '../errors.ts'
import { below, firstExisting, parseXmlFile, readText, type ImporterDefinition } from './definition.ts'
import { createSite, pick, type ImportedSite, type ImportProtocol, type Skip } from './site.ts'

/** `Protocol` element. Web, Storj and Azure Files entries have no counterpart. */
const PROTOCOLS: Record<string, ImportProtocol> = {
  0: 'ftp', 1: 'sftp', 3: 'ftps', 4: 'ftps', 6: 'ftp', 7: 's3', 9: 'davs', 11: 'azure', 12: 'swift', 13: 'googlestorage', 14: 'googledrive',
  15: 'dropbox', 16: 'onedrive', 17: 'b2', 18: 'box', 19: 'dav', 20: 'swift', 22: 's3', 23: 'googlestorage', 24: 's3',
}
/** `Protocol` elements for FTP over TLS. */
const TLS: Record<string, 'implicit' | 'explicit'> = { 3: 'implicit', 4: 'explicit' }
const LOGON = { anonymous: '0', keyFile: '5' }

/** `<type> <prefix length>[ <prefix>]( <length> <segment>)*`, e.g. `1 0 4 home 7 my site`. */
export function parseRemoteDir(text: string): string | undefined {
  // Lengths count UTF-16 units on Windows and characters elsewhere.
  return parseSegments(text.split('')) ?? parseSegments([...text])
}
function parseSegments(units: string[]): string | undefined {
  let at = 0
  const number = (): number => {
    let digits = ''
    while (at < units.length && units[at] !== ' ') digits += units[at++]
    at++
    return /^\d+$/.test(digits) ? Number(digits) : NaN
  }
  const take = (length: number): string | undefined => {
    const value = units.slice(at, at + length)
    at += length
    if (value.length !== length || at < units.length && units[at] !== ' ') return undefined
    at++
    return value.join('')
  }
  if (Number.isNaN(number())) return undefined
  const prefixLength = number()
  if (Number.isNaN(prefixLength)) return undefined
  const prefix = prefixLength > 0 ? take(prefixLength) : ''
  if (prefix === undefined) return undefined
  const segments: string[] = []
  while (at < units.length) {
    const segment = take(number())
    if (segment === undefined) return undefined
    segments.push(segment)
  }
  return prefix + '/' + segments.join('/')
}

/** Minutes added to the times of the server. Only whole hours have a named zone, whose sign is inverted. */
function timezone(minutes: number): string | undefined {
  const hours = minutes / 60
  if (!Number.isInteger(hours) || hours === 0 || hours < -14 || hours > 12) return undefined
  return `Etc/GMT${hours > 0 ? '+' : ''}${hours}`
}

function password(server: XmlNode): string | undefined {
  const pass = child(server, 'Pass')
  switch (pass?.attrs['encoding']) {
    case undefined: return pass?.text
    case 'base64': return Buffer.from(pass!.text, 'base64').toString('utf8')
    // `crypt` needs the master password.
    default: return undefined
  }
}

function read(server: XmlNode, labels: string[], skip: Skip): ImportedSite | undefined {
  const get = (name: string) => textOf(server, name)?.trim() || undefined
  const type = get('Protocol') ?? '0'
  const protocol = pick(PROTOCOLS, type)
  const tls = pick(TLS, type)
  const ftp = protocol === 'ftp' || protocol === 'ftps'
  const logon = get('Logontype')
  const mode = get('PasvMode')
  const encoding = get('EncodingType')
  return createSite({
    protocol, labels,
    hostname: get('Host'), port: get('Port'), implicit: tls && tls === 'implicit',
    username: get('User'), password: password(server),
    anonymous: ftp && logon === LOGON.anonymous,
    nickname: get('Name') ?? server.text.trim(),
    comment: get('Comments'),
    defaultPath: parseRemoteDir(get('RemoteDir') ?? ''),
    downloadFolder: get('LocalDir'),
    identityFile: protocol === 'sftp' && logon === LOGON.keyFile ? get('Keyfile') : undefined,
    ftpConnectMode: !ftp ? undefined : mode === 'MODE_ACTIVE' ? 'active' : mode === 'MODE_PASSIVE' ? 'passive' : undefined,
    encoding: encoding === 'UTF-8' ? encoding : encoding === 'Custom' ? get('CustomEncoding') : undefined,
    timezone: ftp ? timezone(Number(get('TimezoneOffset') ?? 0)) : undefined,
    // A server limited to one connection cannot open another one for transfers.
    transferMode: get('MaximumMultipleConnections') === '1' ? 'browser' : undefined,
  }, skip)
}

export const filezilla: ImporterDefinition = {
  id: 'filezilla',
  name: 'FileZilla',
  locate: env => firstExisting(
    below(env.appData, 'FileZilla', 'sitemanager.xml'),
    below(env.config, 'filezilla', 'sitemanager.xml'),
    below(env.home, '.config', 'filezilla', 'sitemanager.xml'),
    below(env.home, '.filezilla', 'sitemanager.xml'),
    below(env.home, '.var', 'app', 'org.filezillaproject.Filezilla', 'config', 'filezilla', 'sitemanager.xml'),
  ),
  async read(path, _env, skip) {
    const root = parseXmlFile(await readText(path))
    if (!root.name.startsWith('FileZilla')) throw new BackendError('interoperability', 'The file is not a FileZilla site list')
    const sites: ImportedSite[] = []
    const visit = (node: XmlNode, labels: string[]): void => {
      for (const entry of node.children) {
        if (entry.name === 'Folder') visit(entry, [...labels, entry.text.trim()])
        if (entry.name !== 'Server') continue
        const site = read(entry, labels, skip)
        if (site) sites.push(site)
      }
    }
    visit(child(root, 'Servers') ?? root, [])
    return sites
  },
}
