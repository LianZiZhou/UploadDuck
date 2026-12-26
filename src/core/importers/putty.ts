import { basename } from 'node:path'
import { below, filesBelow, firstExisting, readEach, readText, type ImporterDefinition } from './definition.ts'
import { findKey, isRegistryPath, parseRegistryExport, type RegistryKey } from './registry.ts'
import { createSite, type ImportedSite, type Skip } from './site.ts'
import { percentDecode } from './text.ts'

const KEY = 'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions'

function read(name: string, get: (key: string) => string | number | undefined, skip: Skip): ImportedSite | undefined {
  const nickname = percentDecode(name)
  const hostname = get('hostname')
  if (nickname === 'Default Settings') return undefined
  if ((get('protocol') ?? 'ssh') !== 'ssh') { skip(nickname, 'Only SSH sessions can transfer files'); return undefined }
  return createSite({
    protocol: 'sftp', nickname, hostname: hostname?.toString(), port: get('portnumber'),
    username: get('username')?.toString(), identityFile: get('publickeyfile')?.toString(),
  }, skip)
}

function fromRegistry(sessions: RegistryKey | undefined, skip: Skip): ImportedSite[] {
  return [...sessions?.keys.values() ?? []].map(key => read(key.name, name => key.values.get(name) || undefined, skip)).filter(site => site !== undefined)
}

export const putty: ImporterDefinition = {
  id: 'putty',
  name: 'PuTTY',
  locate: async env => await firstExisting(below(env.home, '.putty', 'sessions'), below(env.config, 'putty', 'sessions'))
    ?? (await env.registry(KEY) ? KEY : undefined),
  async read(path, env, skip) {
    if (isRegistryPath(path)) return fromRegistry(await env.registry(path), skip)
    return await readEach(await filesBelow(path, /./, skip), skip, async file => {
      const text = await readText(file.path)
      if (/^\s*(Windows Registry Editor|REGEDIT4)/.test(text)) return fromRegistry(findKey(parseRegistryExport(text), KEY), skip)
      const values = new Map(text.split(/\r?\n/).filter(line => line.includes('=')).map(line => {
        const i = line.indexOf('=')
        return [line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]
      }))
      const site = read(basename(file.path), name => values.get(name) || undefined, skip)
      return site ? [site] : []
    })
  },
}
