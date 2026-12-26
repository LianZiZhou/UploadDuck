import { basename, dirname } from 'node:path'
import type { AppPaths, PlatformServices } from '../core/contracts/index.ts'
import { createBookmarks, createHistory } from '../core/bookmarks/index.ts'
import { createCredentialStore } from '../core/credentials/index.ts'
import { createDiscovery } from '../core/discovery/index.ts'
import { importers } from '../core/importers/index.ts'
import { createFileLogger, parseLogLevel } from '../core/logging/index.ts'
import type { FileLogger } from '../core/logging/index.ts'
import { createPreferences } from '../core/preferences/index.ts'
import { createProfileRegistry } from '../core/profiles/index.ts'
import type { EngineDeps } from './engine.ts'

/** The services of the desktop application. */
export async function createServices(paths: AppPaths, platform: PlatformServices): Promise<EngineDeps & { log: FileLogger }> {
  const preferences = createPreferences(paths)
  const log = createFileLogger({ directory: paths.logs, level: parseLogLevel(preferences.get('logging.level')) })
  preferences.onChange(key => { if (key === 'logging.level') log.level = parseLogLevel(preferences.get(key)) })
  const bookmarks = createBookmarks(paths, {
    log, onDamaged: path => platform.notify('Damaged bookmark', `${basename(path)} cannot be read. The file is kept in ${dirname(path)}`),
  })
  const history = createHistory(paths, { log })
  const profiles = createProfileRegistry({ paths, preferences, bookmarks, log })
  // The registry looks at the bookmarks to find the profiles in use.
  await Promise.all([bookmarks.load(), history.load()])
  await profiles.load()
  return {
    paths, preferences, bookmarks, history, profiles, importers, platform, log,
    credentials: createCredentialStore({ paths, preferences, platform, log }),
    discovery: createDiscovery({ preferences, protocols: profiles, log }),
  }
}
