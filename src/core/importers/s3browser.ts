import { below, firstExisting, parseXmlFile, readText, type ImporterDefinition } from './definition.ts'
import { isSecretKey } from './cloudberry.ts'
import { parseIni } from './text.ts'
import { collectSites } from './tree.ts'
import { xmlTree } from './xmltree.ts'

const FILES = ['accounts.ini', 'accounts.xml', 'settings.ini']

export const s3browser: ImporterDefinition = {
  id: 's3browser',
  name: 'S3 Browser',
  locate: env => firstExisting(...FILES.map(file => below(env.appData, 'S3Browser', file))),
  async read(path) {
    const text = await readText(path)
    const tree = /^\s*</.test(text)
      ? xmlTree(parseXmlFile(text))
      : parseIni(text).filter(section => /^account/i.test(section.name)).map(section => Object.fromEntries(section.values))
    return collectSites(tree, { fallback: 's3', password: isSecretKey })
  },
}
