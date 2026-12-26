import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { textOf, type XmlNode } from '../net/xml.ts'
import { below, filesBelow, firstExisting, parseXmlFile, readEach, readText, type ImporterDefinition } from './definition.ts'
import { createSite, NO_SERVER, protocolByName, protocolByPort, toPort, type ImportedSite, type ImportProtocol } from './site.ts'
import { hexBytes, plausible } from './text.ts'

/** Not taken from the platform because Electron's crypto library may lack it. */
function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const state = Uint8Array.from({ length: 256 }, (_, i) => i)
  const swap = (a: number, b: number) => { const v = state[a]!; state[a] = state[b]!; state[b] = v }
  for (let i = 0, j = 0; i < 256; i++) { j = j + state[i]! + key[i % key.length]! & 255; swap(i, j) }
  let i = 0
  let j = 0
  return data.map(byte => {
    i = i + 1 & 255
    j = j + state[i]! & 255
    swap(i, j)
    return byte ^ state[state[i]! + state[j]! & 255]!
  })
}

/** Passwords are encrypted with a key derived from the name of the application. */
export function decryptPassword(value: string): string | undefined {
  const data = hexBytes(value.trim())
  if (!data) return undefined
  const key = createHash('md5').update(Buffer.from('SmartFTP', 'utf16le')).digest()
  return plausible(Buffer.from(rc4(key, data)).toString('utf16le').replace(/\0+$/, ''))
}

/** Numbering differs between versions: old ones use 1 for implicit TLS, which only makes sense on port 990. */
function protocolOf(value: string | undefined, port: number | undefined): ImportProtocol {
  switch (value) {
    case undefined: return protocolByPort(port)
    case '0': case '1': return protocolByPort(port)
    case '2': case '3': return 'ftps'
    case '4': return 'sftp'
    default: return protocolByName(value) ?? protocolByPort(port)
  }
}

function read(item: XmlNode, labels: string[]): ImportedSite | undefined {
  const get = (name: string) => textOf(item, name)?.trim() || undefined
  const hostname = get('Host')
  return hostname ? createSite({
    protocol: protocolOf(get('Protocol'), toPort(get('Port'))), hostname, labels, port: get('Port'),
    username: get('User'), password: decryptPassword(get('Password') ?? ''),
    nickname: get('Name'), defaultPath: get('Path'), comment: get('Description'),
  }) : undefined
}

export const smartftp: ImporterDefinition = {
  id: 'smartftp',
  name: 'SmartFTP',
  locate: env => firstExisting(below(env.appData, 'SmartFTP', 'Client 2.0', 'Favorites'), below(env.appData, 'SmartFTP', 'Client', 'Favorites')),
  async read(path, _env, skip) {
    const files = (await filesBelow(path, /\.xml$/i, skip)).filter(file => file.folders[0] !== 'Predefined Favorites')
    return await readEach(files, skip, async file => {
      const sites: ImportedSite[] = []
      const visit = (node: XmlNode): void => {
        const site = read(node, file.folders)
        if (site) sites.push(site)
        else node.children.forEach(visit)
      }
      visit(parseXmlFile(await readText(file.path)))
      if (sites.length === 0) skip([...file.folders, basename(file.path)].join('/'), NO_SERVER)
      return sites
    })
  },
}
