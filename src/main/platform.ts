import { app, BrowserWindow, nativeImage, Notification, powerSaveBlocker, safeStorage, session, shell } from 'electron'
import { lstat, stat } from 'node:fs/promises'
import { isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Logger, OptionReader, PlatformServices } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import type { PlatformMethods } from '../engine/messages.ts'
import { t, tn } from '../shared/i18n.ts'
import { isProgram } from './programs.ts'
import { OAUTH_SCHEME } from './targets.ts'

/** Opens a link in the web browser. Other schemes could start arbitrary programs with arguments chosen by a server. */
export async function openLink(url: string): Promise<void> {
  const { protocol, href } = parseUrl(url)
  if (!['http:', 'https:', 'mailto:'].includes(protocol)) throw new BackendError('invalid-argument', `Links of the type ${protocol} are not opened`)
  await shell.openExternal(href)
}

/** Opens a file or folder. Files come from servers: programs are shown in their folder, not started. */
export async function openPath(path: string): Promise<void> {
  if (await isProgram(path)) { shell.showItemInFolder(path); return }
  // Asked for the folder `photos`, Windows would rather start `photos.exe` beside it.
  const folder = !path.endsWith(sep) && await stat(path).then(s => s.isDirectory(), () => false)
  const problem = await shell.openPath(folder ? path + sep : path)
  if (problem) throw new BackendError('local-io', problem, { path })
}

function parseUrl(url: string): URL {
  try { return new URL(url) } catch { throw new BackendError('invalid-argument', 'This is not a valid link') }
}

export interface PlatformOptions {
  dist: string
  prefs: OptionReader
  log: Logger
  /** Custom schemes for which a login in the browser is under way. */
  oauthSchemes: Set<string>
  /** After a click on a notification, for one of a transfer or of a window. */
  show(transfer: boolean): void
}
export interface Platform extends PlatformMethods, Required<Pick<PlatformServices, 'trash'>> {
  /** Transfers that are running now. */
  readonly active: number
}

/** Services that need Electron, called by the engine. */
export function createPlatform(options: PlatformOptions): Platform {
  const { prefs, log, oauthSchemes } = options
  const notifications = new Set<Notification>()
  let active = 0
  let blocker: number | undefined
  let badge = ''

  /** The redirect of an OAuth login can only return to this application when its scheme is registered. */
  function prepareRedirect(url: URL): void {
    const redirect = url.searchParams.get('redirect_uri') ?? ''
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(redirect)?.[1]?.toLowerCase()
    // Private-use schemes contain a period (RFC 8252) or follow the `x-...-action` convention.
    if (!scheme || !/^x-[a-z0-9-]+-action$|\./.test(scheme)) return
    oauthSchemes.add(scheme)
    if (app.isDefaultProtocolClient(scheme, ...launchArguments())) return
    const other = app.getApplicationNameForProtocol(`${scheme}:`)
    if (other && scheme !== OAUTH_SCHEME) log.warn('Login redirects of this scheme go to another application', { scheme, application: other })
    else if (!app.setAsDefaultProtocolClient(scheme, ...launchArguments())) log.warn('Could not register the login redirect', { scheme })
  }

  function showBadge(): void {
    const count = prefs.getBoolean('queue.dock.badge', false) ? active : 0
    if (process.platform !== 'win32') { app.setBadgeCount(count); return }
    const windows = BrowserWindow.getAllWindows()
    const state = `${count}/${windows.map(w => w.id).join()}`
    if (state === badge) return
    badge = state
    const image = count ? nativeImage.createFromPath(join(options.dist, 'resources', 'badges', `${Math.min(count, 10)}.png`)) : null
    for (const w of windows) w.setOverlayIcon(image, count ? tn(count, '1 active transfer', '{0} active transfers') : '')
  }

  return {
    get active() { return active },
    async openExternal(url) {
      const parsed = parseUrl(url)
      if (parsed.protocol === 'file:') { await openPath(fileURLToPath(parsed)); return }
      prepareRedirect(parsed)
      await openLink(url)
    },
    async notify(title, body, { transferId } = {}) {
      if (BrowserWindow.getFocusedWindow() || !Notification.isSupported()) return
      // Texts of the engine are English. A body of one or two words is the name of a file or server.
      const n = new Notification({ title: t(title), body: /\S\s+\S+\s+\S/.test(body) ? t(body) : body })
      // Without a reference it would be collected before the click.
      notifications.add(n)
      n.on('click', () => { notifications.delete(n); options.show(transferId !== undefined) })
      n.on('close', () => { notifications.delete(n) })
      n.on('failed', (_, error) => { notifications.delete(n); log.warn('Notification failed', { error }) })
      n.show()
    },
    // `PROXY a:1; SOCKS5 b:2; DIRECT`: the first entry is the preferred one.
    resolveSystemProxy: async url => (await session.defaultSession.resolveProxy(url)).split(';')[0]!.trim() || 'DIRECT',
    async setProgress(fraction, activeTransfers) {
      active = activeTransfers
      for (const w of BrowserWindow.getAllWindows()) {
        if (!active) w.setProgressBar(-1)
        else if (fraction === undefined) w.setProgressBar(process.platform === 'win32' ? 2 : 0, { mode: 'indeterminate' })
        else w.setProgressBar(fraction, { mode: 'normal' })
      }
      showBadge()
      const awake = active > 0 && prefs.getBoolean('queue.sleep.prevent', true)
      if (awake && blocker === undefined) blocker = powerSaveBlocker.start('prevent-app-suspension')
      if (!awake && blocker !== undefined) { powerSaveBlocker.stop(blocker); blocker = undefined }
    },
    async trash(path) {
      // `\\folder` counts as absolute on Windows although its drive depends on the process.
      if (!isAbsolute(path) || resolve(path) !== normalize(path)) throw new BackendError('invalid-argument', undefined, { path })
      // Not `stat`: a link is moved itself, whatever it points to.
      await lstat(path).catch(e => { throw toBackendError(e, { path }) })
      try { await shell.trashItem(path) } catch (e) { throw new BackendError('local-io', 'The file could not be moved to the trash', { path, cause: e }) }
    },
    async encrypt(plain) {
      await requireUserKey()
      return (await safeStorage.encryptStringAsync(plain)).toString('base64')
    },
    async decrypt(cipher) {
      await requireUserKey()
      return (await safeStorage.decryptStringAsync(Buffer.from(cipher, 'base64'))).result
    },
  }
}

async function requireUserKey(): Promise<void> {
  // `basic_text` would encrypt with a key that everybody knows.
  const real = process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
  if (!real || !await safeStorage.isAsyncEncryptionAvailable()) throw new BackendError('unsupported', 'This system offers no key to encrypt with')
}

/** Unpackaged, the executable is Electron itself and needs the application folder as its argument. */
export function launchArguments(): [path?: string, args?: string[]] {
  return app.isPackaged ? (process.env.PORTABLE_EXECUTABLE_FILE ? [process.env.PORTABLE_EXECUTABLE_FILE, []] : []) : [process.execPath, [app.getAppPath()]]
}
