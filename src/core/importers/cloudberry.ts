import { below, firstExisting, parseXmlFile, readText, type ImporterDefinition } from './definition.ts'
import type { ImportProtocol } from './site.ts'
import { collectSites } from './tree.ts'
import { xmlTree } from './xmltree.ts'

/** AWS secret access keys have a fixed form, which tells them from encrypted values. */
function isSecretKey(value: string): boolean { return /^[A-Za-z0-9/+]{40}$/.test(value) }

function explorer(id: string, service: string, fallback: ImportProtocol, folders: string[]): ImporterDefinition {
  return {
    id,
    name: `CloudBerry Explorer for ${service}`,
    locate: env => firstExisting(...folders.map(folder => below(env.localAppData, 'CloudBerryLab', folder, 'settings.list'))),
    async read(path, _env, skip) {
      return collectSites(xmlTree(parseXmlFile(await readText(path))), { fallback, password: isSecretKey, skip })
    },
  }
}

export const cloudberry: ImporterDefinition[] = [
  explorer('cloudberry-s3', 'Amazon S3', 's3', ['CloudBerry Explorer for Amazon S3', 'CloudBerry S3 Explorer PRO', 'CloudBerry Explorer PRO for Amazon S3']),
  explorer('cloudberry-google', 'Google Storage', 'googlestorage', ['CloudBerry Explorer for Google Storage']),
  explorer('cloudberry-azure', 'Azure Blob Storage', 'azure', ['CloudBerry Explorer for Azure Blob Storage']),
]
