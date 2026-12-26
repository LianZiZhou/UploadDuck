import { createDecipheriv } from 'node:crypto'
import { below, filesBelow, firstExisting, readEach, readText, type ImporterDefinition } from './definition.ts'
import { createSite, protocolByPort, toPort, type ImportedSite, type ImportProtocol, type Skip } from './site.ts'
import { decodeAnsi, hexBytes, parseIni, plausible, type IniSection } from './text.ts'

const KEY = Buffer.from('e1f0c3d2a5b4879669784b5a2d3c0f1e34127856ab90efcd', 'hex')
const SALT_LENGTH = 32

function decrypt(value: string): string | undefined {
  const data = Buffer.from(value, 'base64')
  if (data.length === 0 || data.length % 8 !== 0) return undefined
  const cipher = createDecipheriv('des-ede3-cbc', KEY, KEY.subarray(16)).setAutoPadding(false)
  const plain = Buffer.concat([cipher.update(data), cipher.final()])
  // The text ends with a zero; what follows is padding.
  const end = plain.indexOf(0)
  return plain.toString('utf8', 0, end < 0 ? plain.length : end)
}

/** Three generations: `_` + Triple DES (version 12), `V` + salt + shifted characters (version 6), shifted characters. */
export function revealPassword(value: string): string | undefined {
  if (value.startsWith('_')) return plausible(decrypt(value.slice(1)))
  const salted = value.startsWith('V')
  const salt = salted ? value.slice(1, 1 + SALT_LENGTH) : ''
  const data = hexBytes(value.slice(salted ? 1 + SALT_LENGTH : 0))
  if (!data || salted && !/^[0-9a-f]{32}$/i.test(salt)) return undefined
  const shift = (i: number) => salted ? i + 1 + (47 + parseInt(salt[i % SALT_LENGTH]!, 16)) % 57 : i
  return plausible(decodeAnsi(data.map((byte, i) => byte - shift(i))))
}

function protocolOf(section: IniSection): ImportProtocol {
  switch (section.get('conntype')) {
    case '4': return 'sftp'
    case '5': return 'ftps'
    default: return protocolByPort(toPort(section.get('port')))
  }
}

function read(section: IniSection, folders: string[], skip: Skip): ImportedSite | undefined {
  const mode = section.get('pasvmode')
  return section.name.toLowerCase() === '_config_' ? undefined : createSite({
    protocol: protocolOf(section), hostname: section.get('host'), port: section.get('port'), nickname: section.name, labels: folders,
    username: section.get('uid'), password: revealPassword(section.get('pwd') ?? ''),
    defaultPath: section.get('dir'), downloadFolder: section.get('locdir'), comment: section.get('comment'),
    ftpConnectMode: mode === '1' ? 'passive' : mode === '0' ? 'active' : undefined,
  }, skip)
}

export const wsftp: ImporterDefinition = {
  id: 'wsftp',
  name: 'WS_FTP',
  locate: env => firstExisting(...['WS_FTP', 'WS_FTP Professional', 'WS_FTP Home'].map(name => below(env.appData, 'Ipswitch', name, 'Sites'))),
  async read(path, _env, skip) {
    return await readEach(await filesBelow(path, /\.ini$/i, skip), skip, async file =>
      parseIni(await readText(file.path)).map(section => read(section, file.folders, skip)).filter(site => site !== undefined))
  },
}
