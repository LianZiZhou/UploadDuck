import { below, firstExisting, readText, type ImporterDefinition } from './definition.ts'
import { parseLiteral } from './literal.ts'
import { collectSites } from './tree.ts'

/** Newest version first. Version 7 still uses the file of version 6. */
const FILES = ['expandrive6.favorites.js', 'expandrive5.favorites.js', 'expandrive4.favorites.js', 'favorites.js']

export const expandrive: ImporterDefinition = {
  id: 'expandrive',
  name: 'ExpanDrive',
  locate: env => firstExisting(
    ...[env.appData, env.localAppData, below(env.home, 'Library', 'Application Support'), env.config].flatMap(root => FILES.map(file => below(root, 'ExpanDrive', file)))),
  // Passwords are kept in the credential store of the system.
  async read(path, _env, skip) { return collectSites(parseLiteral(await readText(path)), { skip }) },
}
