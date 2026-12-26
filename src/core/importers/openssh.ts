import { join, relative } from 'node:path'
import { listHostAliases, resolveHostConfig } from '../../protocols/sftp/config.ts'
import { below, firstExisting, readText, type ImporterDefinition } from './definition.ts'
import { createSite, type ImportedSite } from './site.ts'

export const openssh: ImporterDefinition = {
  id: 'openssh',
  name: 'OpenSSH',
  locate: env => firstExisting(below(env.home, '.ssh', 'config')),
  async read(path, env) {
    // The parser treats a missing file as an empty one.
    await readText(path)
    // Connections look up aliases in the default file, which also covers options without a bookmark field such as ProxyJump.
    const standard = relative(join(env.home, '.ssh', 'config'), path) === ''
    const sites: ImportedSite[] = []
    for (const alias of await listHostAliases(path)) {
      const config = await resolveHostConfig(alias, { file: path })
      const site = createSite({
        protocol: 'sftp', hostname: standard ? alias : config.hostname, nickname: alias,
        port: config.port, username: config.user, identityFile: config.identityFiles[0],
      })
      if (site) sites.push(site)
    }
    return sites
  },
}
