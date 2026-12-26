import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORK } from './folders.ts'

/** Folders of one simulated user. */
export interface Profile {
  folder: string
  /** Bookmarks, settings and logs of the application. */
  support: string
  home: string
  downloads: string
  /** Entries of the credential store: `<target>\n<account>` and the secret. */
  secrets(): Record<string, string>
  /** Variables for the application and its child processes. */
  env: Record<string, string>
  /** Creates an empty folder of the test, e.g. for a server. */
  make(name: string): string
  /** Text of the log files. */
  logs(): string
  remove(): void
}

/** Variables that programs need to run at all. Nothing else of the user is passed on. */
const KEPT = [
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'LANG', 'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
]

/** What every test starts with: English, and nothing that looks for other computers, web sites or the SSH agent of the user. */
const SETTINGS = {
  'application.language': 'en', 'rendezvous.enable': 'false', 'bookmark.favicon.download': 'false', 'update.check': 'false',
  'ssh.authentication.agent.enable': 'false', 'connection.proxy.enable': 'false',
}

/** Chromium puts a socket there, whose path may have about 100 characters only. Windows has no such limit. */
const temporary = (make: Profile['make']) => process.platform === 'win32' ? make('home/AppData/Local/Temp') : mkdtempSync('/tmp/uploadduck-e2e-')

export function createProfile(name: string, settings: Record<string, string> = {}): Profile {
  const folder = join(WORK, 'runs', `${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 24)}-${randomUUID().slice(0, 6)}`)
  const make = (path: string) => { const p = join(folder, path); mkdirSync(p, { recursive: true }); return p }
  const support = make('support'), home = make('home'), roaming = make('home/AppData/Roaming'), local = make('home/AppData/Local'), temp = temporary(make)
  const downloads = make('home/Downloads'), shared = make('shared')
  writeFileSync(join(support, 'preferences.json'), JSON.stringify({ ...SETTINGS, ...settings }))
  const keyring = join(folder, 'keyring.json')
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  return {
    folder, support, home, downloads, make,
    env: {
      ...Object.fromEntries(KEPT.flatMap(k => process.env[k] === undefined ? [] : [[k, process.env[k]!]])),
      PATH: process.platform === 'win32' ? `${root}\\System32;${root}` : process.env.PATH ?? '',
      HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local, TEMP: temp, TMP: temp, TMPDIR: temp, ProgramData: shared, ALLUSERSPROFILE: shared,
      XDG_CONFIG_HOME: join(home, '.config'), XDG_STATE_HOME: join(home, '.local/state'), XDG_CACHE_HOME: join(home, '.cache'),
      UPLOADDUCK_HOME: support, UPLOADDUCK_E2E_KEYRING: keyring, UPLOADDUCK_E2E_FOLDER: folder, UPLOADDUCK_E2E_TEMP: temp,
    },
    secrets: () => existsSync(keyring) ? JSON.parse(readFileSync(keyring, 'utf8')) as Record<string, string> : {},
    logs() {
      const logs = join(support, 'Logs')
      return existsSync(logs) ? readdirSync(logs).map(f => readFileSync(join(logs, f), 'utf8')).join('\n') : ''
    },
    remove() { for (const path of [temp, folder]) rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) },
  }
}
