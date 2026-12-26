import { homedir } from 'node:os'
import { join } from 'node:path'
import { queryRegistry, type RegistryKey } from './registry.ts'

/** Where other applications keep their configuration. Tests inject their own folders and registry. */
export interface ImportEnvironment {
  home: string
  /** `%APPDATA%`, undefined outside Windows. */
  appData?: string
  /** `%LOCALAPPDATA%` */
  localAppData?: string
  /** `%PROGRAMDATA%` */
  programData?: string
  /** `%WINDIR%` */
  windows?: string
  /** Installation roots searched for portable configurations. */
  programFiles: string[]
  /** `$XDG_CONFIG_HOME` */
  config: string
  /** Reads a registry key with everything below it; undefined when it does not exist. */
  registry(key: string): Promise<RegistryKey | undefined>
}

export function systemEnvironment(): ImportEnvironment {
  const env = process.env
  const home = homedir()
  const config = env['XDG_CONFIG_HOME'] || join(home, '.config')
  if (process.platform !== 'win32') return { home, config, programFiles: [], registry: async () => undefined }
  return {
    home, config,
    appData: env['APPDATA'] || join(home, 'AppData', 'Roaming'),
    localAppData: env['LOCALAPPDATA'] || join(home, 'AppData', 'Local'),
    programData: env['PROGRAMDATA'] || 'C:\\ProgramData',
    windows: env['WINDIR'] || 'C:\\Windows',
    programFiles: [env['ProgramFiles'], env['ProgramFiles(x86)']].filter(p => p !== undefined),
    registry: queryRegistry,
  }
}
