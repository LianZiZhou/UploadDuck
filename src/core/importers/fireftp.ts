import { BackendError } from '../errors.ts'
import { below, filesBelow, firstExisting, readEach, readText, type ImporterDefinition } from './definition.ts'
import { parseLiteral, type Literal } from './literal.ts'
import { createSite, type ImportedSite, type ImportProtocol } from './site.ts'

/** `security` field */
const SECURITY: Record<string, ImportProtocol> = { authtls: 'ftps', authssl: 'ftps', ssl: 'ftps', sftp: 'sftp' }

function read(entry: { [key: string]: Literal }, encrypted: boolean): ImportedSite | undefined {
  const get = (key: string) => typeof entry[key] === 'string' || typeof entry[key] === 'number' ? String(entry[key]) : undefined
  const protocol = SECURITY[get('security')?.toLowerCase() ?? ''] ?? 'ftp'
  const ftp = protocol !== 'sftp'
  const hours = Number(entry['timezone'] ?? 0)
  return get('host') ? createSite({
    protocol, hostname: get('host'), port: get('port'), nickname: get('account'), labels: [get('folder') ?? ''],
    username: get('login'), password: encrypted ? undefined : get('password'), anonymous: entry['anonymous'] === true,
    defaultPath: get('remotedir'), downloadFolder: get('localdir'), comment: get('notes'),
    webUrl: get('webhost'),
    identityFile: ftp ? undefined : get('privatekey'),
    encoding: ftp && get('encoding') !== 'UTF-8' ? get('encoding') : undefined,
    timezone: ftp && Number.isInteger(hours) && hours !== 0 && Math.abs(hours) <= 12 ? `Etc/GMT${hours > 0 ? '-' : '+'}${Math.abs(hours)}` : undefined,
    ftpConnectMode: !ftp ? undefined : entry['pasvmode'] === true ? 'passive' : entry['pasvmode'] === false ? 'active' : undefined,
  }) : undefined
}

export const fireftp: ImporterDefinition = {
  id: 'fireftp',
  name: 'FireFTP',
  async locate(env) {
    const profiles = await firstExisting(
      below(env.appData, 'Mozilla', 'Firefox', 'Profiles'),
      below(env.home, 'Library', 'Application Support', 'Firefox', 'Profiles'),
      below(env.home, '.mozilla', 'firefox'),
    )
    return profiles && (await siteFiles(profiles)).length > 0 ? profiles : undefined
  },
  async read(path) {
    return await readEach(await siteFiles(path), async file => {
      const list = parseLiteral(await readText(file.path))
      if (!Array.isArray(list)) throw new BackendError('interoperability', 'The file is not a FireFTP site list')
      const entries = list.filter((entry): entry is { [key: string]: Literal } => typeof entry === 'object' && entry !== null && !Array.isArray(entry))
      // An export that is protected with a password starts with a check value.
      const encrypted = entries.some(entry => 'passcheck' in entry)
      return entries.map(entry => read(entry, encrypted)).filter(site => site !== undefined)
    })
  },
}

/** The list lies directly in a browser profile, whose name means nothing to the user. */
async function siteFiles(path: string) {
  return await filesBelow(path, /^fireFTPsites\.dat$/i, [], 1)
}
