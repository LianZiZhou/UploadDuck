import { basename, dirname, join } from 'node:path'
import { parseDuck } from '../bookmarks/duck.ts'
import { BackendError } from '../errors.ts'
import { isPlistDict, parsePlist, type PlistDict } from '../plist/index.ts'
import { readSmallFile } from '../preferences/files.ts'
import { below, filesBelow, firstExisting, readEach, type ImporterDefinition } from './definition.ts'
import type { ImportedSite, Skip } from './site.ts'

/** Folder of the edition from the Microsoft Store. */
const PACKAGE = ['Packages', 'iterate.37637C3DE32E5_gr99yradmgg3r', 'LocalCache', 'Roaming', 'Cyberduck']

async function readDictionary(path: string): Promise<PlistDict> {
  const value = parsePlist(await readSmallFile(path))
  if (!isPlistDict(value)) throw new BackendError('interoperability', 'The file is not a dictionary')
  return value
}

/** Accepts the bookmarks folder, the folder around it, or one file. */
async function bookmarks(path: string): Promise<string> { return await firstExisting(join(path, 'Bookmarks')) ?? path }

async function read(path: string, skip: Skip = () => {}): Promise<ImportedSite[]> {
  return await readEach(await filesBelow(await bookmarks(path), /\.duck$/i, skip), skip, async file => [{ host: parseDuck(await readDictionary(file.path)) }])
}

/** Profiles next to the bookmarks folder that a bookmark refers to. Without a damaged one its bookmarks fall back to the plain protocol. */
async function profiles(path: string): Promise<string[]> {
  const source = await bookmarks(path)
  const folder = /\.duck$/i.test(source) ? dirname(source) : source
  const directory = basename(folder) === 'Bookmarks' ? await firstExisting(join(dirname(folder), 'Profiles')) : undefined
  if (!directory) return []
  const id = (protocol: unknown, vendor: unknown) => `${String(protocol)}\0${String(vendor)}`
  const wanted = new Set((await read(path)).filter(({ host }) => host.vendor).map(({ host }) => id(host.protocol, host.vendor)))
  const found: string[] = []
  for (const file of await filesBelow(directory, /\.cyberduckprofile$/i)) {
    const profile = await readDictionary(file.path).catch(() => undefined)
    if (profile && wanted.delete(id(profile['Protocol'], profile['Vendor']))) found.push(file.path)
  }
  return found
}

/** Passwords stay in the credential store of the system. */
export const cyberduck: ImporterDefinition = {
  id: 'cyberduck',
  name: 'Cyberduck',
  locate: env => firstExisting(
    below(env.appData, 'Cyberduck', 'Bookmarks'),
    below(env.localAppData, ...PACKAGE, 'Bookmarks'),
    below(env.home, 'Library', 'Group Containers', 'G69SCX94XU.duck', 'Library', 'Application Support', 'duck', 'Bookmarks'),
    below(env.home, 'Library', 'Application Support', 'Cyberduck', 'Bookmarks'),
    below(env.home, '.duck', 'Bookmarks'),
  ),
  read: (path, _env, skip) => read(path, skip),
  profiles,
}
