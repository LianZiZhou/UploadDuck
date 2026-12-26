import type { ImportEnvironment } from './environment.ts'
import { childrenOf, type XmlNode } from '../net/xml.ts'
import { BackendError } from '../errors.ts'
import { parsePlist } from '../plist/index.ts'
import { below, filesBelow, firstExisting, parseXmlFile, readData, readEach, readText, type ImporterDefinition } from './definition.ts'
import type { ImportedSite } from './site.ts'
import { collectSites, unarchive, type Dictionary, type TreeOptions } from './tree.ts'

/** Applications for macOS. All of them keep passwords in the keychain. */

const HISTORY = /^(history|recents?|recent ?(connections|servers|items)|bonjour|rendezvous)$/i

async function readPlist(path: string, options: TreeOptions = {}): Promise<ImportedSite[]> {
  return collectSites(unarchive(parsePlist(await readData(path))), { skip: HISTORY, ...options })
}

function plistImporter(id: string, name: string, paths: (env: ImportEnvironment) => (string | undefined)[], options?: TreeOptions): ImporterDefinition {
  return { id, name, locate: env => firstExisting(...paths(env)), read: path => readPlist(path, options) }
}

const support = (env: ImportEnvironment, ...parts: string[]) => below(env.home, 'Library', 'Application Support', ...parts)
const preferences = (env: ImportEnvironment, file: string) => below(env.home, 'Library', 'Preferences', file)

/** Version 4 saves a Core Data store as XML: objects with typed attributes that refer to each other by id. */
function readCoreData(root: XmlNode): ImportedSite[] {
  if (root.name !== 'database') throw new BackendError('interoperability', 'The file is not a list of Transmit favorites')
  const objects = childrenOf(root, 'object').map(object => ({
    id: object.attrs['id'],
    fields: Object.fromEntries(childrenOf(object, 'attribute').map(a => [a.attrs['name'] ?? '', a.text.trim()])),
    parent: childrenOf(object, 'relationship').find(r => /^(collection|parent|folder)$/i.test(r.attrs['name'] ?? ''))?.attrs['idrefs'],
  }))
  const tree = objects.map((object): Dictionary => {
    const folder = objects.find(other => other.id !== undefined && other.id === object.parent)
    return folder ? { name: folder.fields['name'], members: [object.fields] } : object.fields
  })
  return collectSites(tree, { skip: HISTORY })
}

export const transmit: ImporterDefinition = {
  id: 'transmit',
  name: 'Transmit',
  locate: env => firstExisting(
    support(env, 'Transmit', 'Metadata'),
    support(env, 'Transmit', 'Favorites', 'Favorites.xml'),
    below(env.home, 'Library', 'Containers', 'com.panic.transmit.mas', 'Data', 'Library', 'Application Support', 'Transmit', 'Favorites', 'Favorites.xml'),
  ),
  async read(path) {
    if (/\.xml$/i.test(path)) return readCoreData(parseXmlFile(await readText(path)))
    // Version 5 describes every favorite in a property list of its own.
    return await readEach(await filesBelow(path, /\.favoriteMetadata$/i), async file => await readPlist(file.path, { prefix: /^companictransmit/ }))
  },
}

export const macImporters: ImporterDefinition[] = [
  transmit,
  plistImporter('fetch', 'Fetch', env => [preferences(env, 'com.fetchsoftworks.Fetch.Shortcuts.plist')]),
  plistImporter('flow', 'Flow', env => [support(env, 'Flow', 'Bookmarks.plist')]),
  plistImporter('interarchy', 'Interarchy', env => [support(env, 'Interarchy', 'Bookmark.plist'), support(env, 'Interarchy', 'Bookmarks.plist')]),
  plistImporter('cloudmounter', 'CloudMounter', env => [
    preferences(env, 'com.eltima.cloudmounter.plist'),
    below(env.home, 'Library', 'Containers', 'com.eltima.cloudmounter.mas', 'Data', 'Library', 'Preferences', 'com.eltima.cloudmounter.mas.plist'),
  ]),
]
