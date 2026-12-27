import { app } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AppUpdater } from 'electron-updater'
import type { Logger, OptionReader } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { LINKS } from '../shared/links.ts'
import { insecureFeed, plainText } from './update-feed.ts'

export interface UpdateInfo {
  available: boolean
  version?: string
  notes?: string
  /** Where to download the new version, for a copy that cannot replace itself. */
  page?: string
}
export interface Updates {
  check(): Promise<UpdateInfo>
  /** Downloads the update found by `check`, then quits like the user would and installs it. */
  install(onProgress: (fraction: number | undefined) => void): Promise<void>
  /** Checks at the interval chosen in the preferences. */
  schedule(onAvailable: (version: string) => void): void
}

const HOUR = 3_600_000
/** Start-up has priority over looking for updates. */
const FIRST_CHECK = 20_000

/** `endWith` quits and calls its argument when everything is saved. */
export function createUpdates(prefs: OptionReader, support: string, log: Logger, endWith: (run: () => boolean) => void): Updates {
  const stamp = join(support, 'update-check.json')
  let updater: AppUpdater | undefined

  /** Why this copy cannot update itself. */
  function obstacle(): string | undefined {
    // electron-builder writes this file from the `publish` setting in electron-builder.yml.
    const config = app.isPackaged && read(join(process.resourcesPath, 'app-update.yml'))
    if (!config) return 'No update server is configured in this version.'
    // Checksums come from the same server, so they do not replace the encryption.
    if (insecureFeed(config)) return 'The update server does not use an encrypted connection.'
    return undefined
  }

  function load(): AppUpdater {
    const reason = obstacle()
    if (reason) throw new BackendError('unsupported', reason, { title: 'Update' })
    if (!updater) {
      // Loaded on demand because it slows down the start. `import()` does not see its lazily defined export.
      updater = (require('electron-updater') as typeof import('electron-updater')).autoUpdater
      updater.logger = log
      updater.autoDownload = false
      updater.autoInstallOnAppQuit = false
      // Otherwise it does not look for updates in the unpacked archive for Linux, and reports that there are none.
      updater.forceDevUpdateConfig = true
    }
    const instance = updater
    const feed = prefs.getString('update.feed', 'release')
    instance.channel = feed === 'release' ? 'latest' : feed
    instance.allowPrerelease = feed !== 'release'
    // Setting a channel turns this on.
    instance.allowDowngrade = false
    return instance
  }

  async function check(): Promise<UpdateInfo> {
    const instance = load()
    try {
      const result = await instance.checkForUpdates().catch((e: Error & { code?: string }) => {
        // GitHub is asked for snapshot builds only. Without any, the newest other version is offered.
        if (instance.channel !== 'nightly' || e.code !== 'ERR_UPDATER_NO_PUBLISHED_VERSIONS') throw e
        instance.channel = 'beta'
        return instance.checkForUpdates()
      })
      await writeFile(stamp, JSON.stringify({ checked: Date.now() })).catch(() => {})
      if (!result?.isUpdateAvailable) return { available: false }
      const { version, releaseNotes } = result.updateInfo
      const notes = plainText(typeof releaseNotes === 'string' ? releaseNotes : releaseNotes?.map(n => `${n.version}\n${n.note ?? ''}`).join('\n\n') ?? '')
      return { available: true, version, ...(notes && { notes }), ...(!await replaceable() && { page: `${LINKS.releases}/tag/v${version}` }) }
    } catch (e) { throw failure(e) }
  }

  return {
    check,
    async install(onProgress) {
      const instance = load()
      const progress = ({ percent }: { percent: number }) => onProgress(percent / 100)
      instance.on('download-progress', progress)
      try { await instance.downloadUpdate() } catch (e) { throw failure(e) } finally { instance.off('download-progress', progress); onProgress(undefined) }
      // The installer ends whatever is still running, so transfers and edited files come first.
      endWith(() => {
        instance.once('error', () => app.exit(1))
        instance.quitAndInstall()
        return true
      })
    },
    schedule(onAvailable) {
      if (obstacle()) return
      const run = () => {
        if (!prefs.getBoolean('update.check', true) || Date.now() - lastCheck(stamp) < prefs.getNumber('update.check.interval', 86_400) * 1000) return
        check().then(({ version }) => { if (version) onAvailable(version) }, (e: Error) => log.warn('Automatic update check failed', { message: e.message }))
      }
      setTimeout(run, FIRST_CHECK)
      setInterval(run, HOUR)
    },
  }
}

/** Whether the updater can replace this copy: installed on Windows, signed on macOS, an AppImage or a deb or rpm package on Linux. */
async function replaceable(): Promise<boolean> {
  // Neither the portable version nor the archive has an uninstaller.
  if (process.platform === 'win32') return existsSync(join(dirname(process.execPath), 'Uninstall UploadDuck.exe'))
  // Archives are packed after the packages and may contain their marker.
  if (process.platform === 'linux') return Boolean(process.env.APPIMAGE) || (process.execPath.startsWith('/opt/') && existsSync(join(process.resourcesPath, 'package-type')))
  // macOS compares the signatures of both versions. An ad-hoc signature names no team.
  return new Promise(done => execFile('/usr/bin/codesign', ['--display', '--verbose=2', process.execPath], (e, _, output) => done(!e && /^TeamIdentifier=(?!not set)/m.test(output))))
}

function read(file: string): string | undefined { try { return readFileSync(file, 'utf8') } catch { return undefined } }

function lastCheck(stamp: string): number {
  let checked = 0
  try { checked = Number((JSON.parse(readFileSync(stamp, 'utf8')) as { checked: number }).checked) || 0 } catch { /* never checked */ }
  // The clock may have been wrong then.
  return checked > Date.now() ? 0 : checked
}

/** The library reports whole HTTP responses; the first line says enough. */
function failure(e: unknown): BackendError {
  const { code, message } = toBackendError(e, { fallback: 'connection-refused' })
  return new BackendError(code, `The update server could not be used: ${message.split('\n')[0]}`, { title: 'Update', cause: e })
}
