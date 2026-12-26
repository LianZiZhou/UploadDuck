import { childrenOf, textOf, type XmlNode } from '../net/xml.ts'
import { below, firstExisting, parseXmlFile, readText, type ImporterDefinition } from './definition.ts'
import { createSite, protocolByName, protocolByPort, toPort, type ImportedSite, type Skip } from './site.ts'
import { decodeAnsi, hexBytes, parseIni, plausible, type IniSection } from './text.ts'

const DEFAULT_KEY = 'yA36zA48dEhfrvghGRg57h5UlDv3'

/** Each byte is combined with the key and the previous byte. */
function reveal(data: Uint8Array, key: string): string | undefined {
  const pad = Buffer.from(key, 'latin1')
  const out = new Uint8Array(data.length - 1)
  for (let i = 0; i < out.length; i++) {
    const value = (data[i + 1]! ^ pad[i % pad.length]!) - data[i]!
    out[i] = value < 0 ? value + 255 : value
  }
  return plausible(decodeAnsi(out))
}

/** Names with the separator 0x03 serve as the key themselves. */
export function revealPassword(value: string, name: string): string | undefined {
  const data = hexBytes(value)
  if (!data || data.length < 2) return undefined
  return (name.includes('\x03') ? reveal(data, name) : undefined) ?? reveal(data, DEFAULT_KEY)
}

function read(section: IniSection, skip: Skip): ImportedSite | undefined {
  const hostname = section.get('ip')
  // Without a login it is a group.
  if (!hostname && !section.get('user')) return undefined
  // Control characters separate the groups. Unnamed entries start with their creation time instead.
  const labels = section.name.split(/[\x00-\x1f]+/).filter(part => part !== '' && part !== section.get('created'))
  const nickname = labels.pop()
  const port = toPort(section.get('port'))
  return createSite({
    protocol: protocolByName(section.get('protocol')) ?? protocolByPort(port), hostname, port, nickname, labels,
    username: section.get('user'), password: revealPassword(section.get('pass') ?? '', section.name),
    defaultPath: section.get('path') ?? section.get('remotepath'), downloadFolder: section.get('localpath'), comment: section.get('notes'),
  }, skip)
}

/** Export format documented by the vendor. */
function readXml(site: XmlNode, skip: Skip): ImportedSite | undefined {
  const get = (name: string) => textOf(site, name)?.trim() || undefined
  const ssl = get('SSL')?.toUpperCase() ?? ''
  const tls = !['', 'NONE', 'DEFAULT', 'DISABLED', '0'].includes(ssl)
  const protocol = protocolByName(get('PROTOCOL')) ?? protocolByPort(toPort(get('PORT')))
  return createSite({
    protocol: protocol === 'ftp' && tls ? 'ftps' : protocol, hostname: get('ADDRESS'), port: get('PORT'), implicit: ssl ? ssl.includes('IMPLICIT') : undefined,
    username: get('USERNAME'), password: get('PASSWORD'),
    nickname: site.attrs['NAME'], labels: get('GROUP')?.split('\\'),
    defaultPath: get('REMOTEPATH'), downloadFolder: get('LOCALPATH'), comment: get('NOTES'),
  }, skip)
}

export const flashfxp: ImporterDefinition = {
  id: 'flashfxp',
  name: 'FlashFXP',
  locate: env => firstExisting(...['5', '4', '3'].flatMap(version =>
    [env.appData, env.programData, env.localAppData].map(root => below(root, 'FlashFXP', version, 'Sites.dat')))),
  async read(path, _env, skip) {
    const text = await readText(path)
    const sites = /^\ufeff?\s*</.test(text) ? childrenOf(parseXmlFile(text), 'SITE').map(site => readXml(site, skip)) : parseIni(text).map(section => read(section, skip))
    return sites.filter(site => site !== undefined)
  },
}
