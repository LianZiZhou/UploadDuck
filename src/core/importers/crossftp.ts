import { below, firstExisting, parseXmlFile, readText, type ImporterDefinition } from './definition.ts'
import type { ImportProtocol } from './site.ts'
import { collectSites } from './tree.ts'
import { xmlTree } from './xmltree.ts'

/** Names in the order of the vendor's command line tool; site files hold the position, starting with 1. */
const PROTOCOLS: [string, ImportProtocol][] = [
  ['ftp', 'ftp'], ['ftps_ssl_implicit', 'ftps'], ['ftps_ssl', 'ftps'], ['ftps', 'ftps'], ['sftp', 'sftp'],
  ['webdav_http', 'dav'], ['webdav', 'davs'], ['s3_http', 's3'], ['s3', 's3'], ['gs_http', 'googlestorage'], ['gs', 'googlestorage'],
  ['glacier_http', 's3'], ['glacier', 's3'],
]

export const crossftp: ImporterDefinition = {
  id: 'crossftp',
  name: 'CrossFTP',
  locate: env => firstExisting(below(env.home, '.crossftp', 'sites.xml')),
  async read(path) {
    // Passwords in this file are always encrypted.
    return collectSites(xmlTree(parseXmlFile(await readText(path))), {
      protocols: Object.fromEntries(PROTOCOLS.flatMap(([name, protocol], i) => [[name, protocol], [String(i + 1), protocol]])),
    })
  },
}
