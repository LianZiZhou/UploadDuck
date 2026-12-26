import { readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { AppPaths } from '../contracts/services.ts'

export interface AppPathsOptions extends Partial<AppPaths> { platform?: NodeJS.Platform; env?: Record<string, string | undefined>; home?: string }

/**
 * Folder layout of the current user. Single folders can be replaced through the options; `support` moves the folders below it as well.
 * `UPLOADDUCK_HOME` replaces the support folder for portable installations. Does not create anything.
 */
export function createAppPaths(options: AppPathsOptions = {}): AppPaths {
  const { platform = process.platform, env = process.env, home = homedir(), ...overrides } = options
  const { join, resolve } = platform === 'win32' ? win32 : posix
  const xdg = (name: string, fallback: string) => env[name]?.startsWith('/') ? env[name] : join(home, fallback)
  const portable = overrides.support ?? env.UPLOADDUCK_HOME
  // Processes that share the folder have different current folders.
  const support = portable ? resolve(portable) : (
    platform === 'win32' ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'UploadDuck')
    : platform === 'darwin' ? join(home, 'Library', 'Application Support', 'UploadDuck')
    : join(xdg('XDG_CONFIG_HOME', '.config'), 'uploadduck'))
  const logs = portable || platform === 'win32' ? join(support, 'Logs')
    : platform === 'darwin' ? join(home, 'Library', 'Logs', 'UploadDuck')
    : join(xdg('XDG_STATE_HOME', '.local/state'), 'uploadduck', 'logs')
  // The temporary folder is shared by all users on Linux.
  const temp = platform === 'win32' || platform === 'darwin' ? join(tmpdir(), 'UploadDuck') : join(xdg('XDG_CACHE_HOME', '.cache'), 'uploadduck', 'temp')
  return {
    support,
    bookmarks: join(support, 'Bookmarks'), history: join(support, 'History'), profiles: join(support, 'Profiles'),
    sessions: join(support, 'Sessions'), transfers: join(support, 'Transfers'),
    logs, temp,
    downloads: (platform === 'linux' ? xdgDownloads(join(xdg('XDG_CONFIG_HOME', '.config'), 'user-dirs.dirs'), home) : undefined) ?? join(home, 'Downloads'),
    ...overrides,
  }
}

/** `XDG_DOWNLOAD_DIR="$HOME/Downloads"` in `user-dirs.dirs`; the name is localised. */
function xdgDownloads(file: string, home: string): string | undefined {
  try {
    const value = /^\s*XDG_DOWNLOAD_DIR="(.*)"\s*$/m.exec(readFileSync(file, 'utf8'))?.[1]?.replace(/^\$HOME(?=\/|$)/, home)
    return value?.startsWith('/') && value !== home + '/' ? value : undefined
  } catch { return undefined }
}
