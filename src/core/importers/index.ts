import { basename } from 'node:path'
import type { BookmarkImporter } from '../contracts/services.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { cloudberry } from './cloudberry.ts'
import { crossftp } from './crossftp.ts'
import { cyberduck } from './cyberduck.ts'
import type { ImporterDefinition } from './definition.ts'
import { systemEnvironment, type ImportEnvironment } from './environment.ts'
import { expandrive } from './expandrive.ts'
import { filezilla } from './filezilla.ts'
import { fireftp } from './fireftp.ts'
import { flashfxp } from './flashfxp.ts'
import { macImporters } from './mac.ts'
import { openssh } from './openssh.ts'
import { putty } from './putty.ts'
import { assignIds } from './site.ts'
import { smartftp } from './smartftp.ts'
import { totalCommander } from './totalcommander.ts'
import { winscp } from './winscp.ts'
import { wsftp } from './wsftp.ts'

export type { ImportEnvironment } from './environment.ts'

const definitions: ImporterDefinition[] = [
  cyberduck, filezilla, winscp, totalCommander, smartftp, flashfxp, wsftp, crossftp, fireftp, putty, openssh,
  ...cloudberry, expandrive, ...macImporters,
]

function createImporter(definition: ImporterDefinition, env: () => ImportEnvironment): BookmarkImporter {
  const { id, name } = definition
  const locate = async () => await definition.locate(env()).catch(() => undefined)
  const run = async <T>(path: string | undefined, fn: (path: string) => Promise<T>): Promise<T> => {
    const source = path ?? await locate()
    if (source === undefined) throw new BackendError('local-not-found', `No bookmarks of ${name} were found on this computer`)
    try {
      return await fn(source)
    } catch (e) {
      const error = toBackendError(e, { fallback: 'interoperability' })
      const code = error.code === 'invalid-argument' ? 'interoperability' : error.code
      throw new BackendError(code, `Cannot import bookmarks of ${name}: ${error.message}`, { path: source, cause: e })
    }
  }
  return {
    id, name, locate,
    read: (path, onSkipped) => run(path, async source => {
      let skipped = 0
      const sites = await definition.read(source, env(), (name, reason) => { skipped++; onSkipped?.({ name: name ?? basename(source), reason }) })
      // Either the list is empty or the application has changed its format.
      if (sites.length === 0 && skipped === 0) onSkipped?.({ name: basename(source), reason: 'No servers were found in this file' })
      return assignIds(id, sites)
    }),
    ...(definition.profiles && { profiles: path => run(path, source => definition.profiles!(source)) }),
  }
}

export function createImporters(env: ImportEnvironment): BookmarkImporter[] {
  return definitions.map(definition => createImporter(definition, () => env))
}

/** Importers for the applications of the current user. Nothing is read before `locate` or `read` is called. */
export const importers: BookmarkImporter[] = definitions.map(definition => createImporter(definition, systemEnvironment))
