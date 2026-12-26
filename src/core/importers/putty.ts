import { basename } from 'node:path'
import { below, filesBelow, firstExisting, readText, type ImporterDefinition } from './definition.ts'
import { findKey, isRegistryPath, parseRegistryExport, type RegistryKey } from './registry.ts'
import { createSite, type ImportedSite } from './site.ts'
import { percentDecode } from './text.ts'

const KEY = 'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions'

/** Only SSH sessions can be used for file transfers. */
function read(name: string, get: (key: string) => string | number | undefined): ImportedSite | undefined {
  const nickname = percentDecode(name)
  const hostname = get('hostname')
  if (nickname === 'Default Settings' || !hostname || (get('protocol') ?? 'ssh') !== 'ssh') return undefined
  return createSite({
    protocol: 'sftp', nickname, hostname: String(hostname), port: get('portnumber'),
    username: get('username')?.toString(), identityFile: get('publickeyfile')?.toString(),
  })
}

function fromRegistry(sessions: RegistryKey | undefined): ImportedSite[] {
  return [...sessions?.keys.values() ?? []].map(key => read(key.name, name => key.values.get(name))).filter(site => site !== undefined)
}

export const putty: ImporterDefinition = {
  id: 'putty',
  name: 'PuTTY',
  locate: async env => await firstExisting(below(env.home, '.putty', 'sessions'), below(env.config, 'putty', 'sessions'))
    ?? (await env.registry(KEY) ? KEY : undefined),
  async read(path, env) {
    if (isRegistryPath(path)) return fromRegistry(await env.registry(path))
    const sites: ImportedSite[] = []
    for (const file of await filesBelow(path, /./)) {
      const text = await readText(file.path)
      if (/^\s*(Windows Registry Editor|REGEDIT4)/.test(text)) { sites.push(...fromRegistry(findKey(parseRegistryExport(text), KEY))); continue }
      const values = new Map(text.split(/\r?\n/).filter(line => line.includes('=')).map(line => {
        const i = line.indexOf('=')
        return [line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]
      }))
      const site = read(basename(file.path), name => values.get(name) || undefined)
      if (site) sites.push(site)
    }
    return sites
  },
}
