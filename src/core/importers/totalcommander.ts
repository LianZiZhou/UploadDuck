import { win32 } from 'node:path'
import type { ImportEnvironment } from './environment.ts'
import { below, firstExisting, readText, type ImporterDefinition } from './definition.ts'
import { createSite, parseServer, protocolByName, protocolByPort, type ImportedSite, type Skip } from './site.ts'
import { decodeText, hexBytes, parseIni, plausible, type IniSection } from './text.ts'

/** Linear congruential generator of Delphi's `Random`. */
function random(seed: number): (limit: number) => number {
  let state = BigInt(seed)
  return limit => {
    state = (state * 0x8088405n + 1n) & 0xffffffffn
    return Number(state * BigInt(limit) >> 32n)
  }
}

/** Reverts the disguise of the `password` value; the last four bytes are a checksum. */
export function revealBytes(value: string): Uint8Array | undefined {
  const data = hexBytes(value)
  if (!data || data.length <= 4) return undefined
  const out = data.subarray(0, -4)
  let next = random(849521)
  out.forEach((byte, i) => { const n = next(8); out[i] = byte << n | byte >> 8 - n })
  next = random(12345)
  for (let i = 0; i < 256; i++) {
    const a = next(out.length)
    const b = next(out.length)
    const swap = out[a]!
    out[a] = out[b]!
    out[b] = swap
  }
  next = random(42340)
  out.forEach((byte, i) => { out[i] = byte ^ next(256) })
  next = random(54321)
  out.forEach((byte, i) => { out[i] = byte - next(256) })
  return out
}

function read(section: IniSection, skip: Skip): ImportedSite | undefined {
  const server = parseServer(section.get('host') ?? '')
  // Connections in sub folders of the dialog carry the folder in their name.
  const labels = section.name.split('\\')
  const nickname = labels.pop()
  const mode = section.get('pasvmode')
  // `!` stands for a password that is protected with the master password.
  const secret = revealBytes(section.get('password') ?? '')
  return createSite({
    protocol: protocolByName(server?.scheme) ?? protocolByPort(server?.port),
    hostname: section.get('host'), nickname, labels,
    username: section.get('username'), password: secret && plausible(decodeText(secret)),
    anonymous: section.get('anonymous') === '1',
    defaultPath: section.get('directory'), downloadFolder: section.get('localdir'),
    ftpConnectMode: mode === '1' ? 'passive' : mode === '0' ? 'active' : undefined,
  }, skip)
}

/** The location can be changed in the registry and may contain environment variables. */
async function configured(env: ImportEnvironment): Promise<string | undefined> {
  for (const hive of ['HKEY_CURRENT_USER', 'HKEY_LOCAL_MACHINE']) {
    const values = (await env.registry(`${hive}\\Software\\Ghisler\\Total Commander`))?.values
    const path = values?.get('ftpininame')
    if (typeof path !== 'string' || path === '') continue
    const variables: Record<string, string | undefined> = {
      appdata: env.appData, localappdata: env.localAppData, programdata: env.programData, userprofile: env.home,
      windir: env.windows, systemroot: env.windows, commander_path: values?.get('installdir')?.toString(),
    }
    const expanded = path.replace(/%([^%]+)%/g, (all, name: string) => variables[name.toLowerCase()] ?? all)
    return win32.isAbsolute(expanded) ? expanded : below(env.windows, expanded)
  }
  return undefined
}

const OTHER_SECTIONS = /^(general|default|firewall|connections|oldconnections)$/i

export const totalCommander: ImporterDefinition = {
  id: 'totalcommander',
  name: 'Total Commander',
  locate: async env => await firstExisting(await configured(env), below(env.appData, 'GHISLER', 'wcx_ftp.ini'), below(env.windows, 'wcx_ftp.ini')),
  async read(path, _env, skip) {
    const sections = parseIni(await readText(path))
    // Sections that are not in this list are settings.
    const connections = new Set(sections.find(section => /^connections$/i.test(section.name))?.values.values())
    return sections.filter(section => !OTHER_SECTIONS.test(section.name))
      .map(section => read(section, (name, reason) => { if (connections.has(section.name)) skip(name, reason) })).filter(site => site !== undefined)
  },
}
