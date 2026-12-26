import { app, clipboard, dialog, nativeImage, shell } from 'electron'
import type { OpenDialogOptions } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { AppPaths, Host, OptionReader } from '../core/contracts/index.ts'
import { privateFolder } from '../core/editor/private-folder.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import type { FileFilter, ShellMethods, WindowKind, WindowParams } from '../shared/api.ts'
import { bool, integer, list, optional, record, text } from './arguments.ts'
import { launchArguments, openLink, openPath } from './platform.ts'
import { printHtml } from './print.ts'
import { SCRIPT, terminalCommand } from './terminal.ts'
import type { Updates } from './updates.ts'
import type { ShellWindow, WindowManager } from './windows.ts'

export interface ShellOptions {
  dist: string
  paths: AppPaths
  prefs: OptionReader
  windows: WindowManager
  updates: Updates
  locale: string
  locales: string[]
  relaunch(): void
}

const KINDS: WindowKind[] = ['browser', 'transfers', 'info', 'preferences', 'bookmark', 'activity', 'about']
/** Schemes this application can be made the system's handler for. */
const HANDLED = ['ftp', 'ftps', 'sftp', 'dav', 'davs', 's3']

/** Everything a page may ask of the main process. Arguments come from a page and are checked before use. */
export function createShell(options: ShellOptions): (w: ShellWindow) => ShellMethods {
  const { paths, prefs, windows, updates } = options

  return w => ({
    'app.info': async () => ({
      name: app.getName(), version: app.getVersion(), platform: process.platform as 'win32' | 'darwin' | 'linux', locale: options.locale, locales: options.locales,
      electron: process.versions.electron!, node: process.versions.node, supportFolder: paths.support, logFile: join(paths.logs, 'uploadduck.log'), hostname: hostname(), username: userInfo().username,
    }),
    'app.quit': async () => app.quit(),
    'app.relaunch': async () => options.relaunch(),
    'window.params': async () => {
      // The page has its bridge now, so events that waited for it can go out after this answer.
      setImmediate(() => w.pageReady())
      return { kind: w.kind, id: w.id, params: w.params }
    },
    'window.open': async (kind, params) => windows.open(windowKind(kind), windowParams(params)).id,
    'window.notify': async (kind, params) => windows.notify(windowKind(kind), windowParams(params)),
    'window.control': async action => {
      switch (action) {
        case 'minimize': return w.win.minimize()
        case 'maximize': return w.win.maximize()
        case 'restore': return w.win.isMinimized() ? w.win.restore() : w.win.unmaximize()
        case 'focus': return w.win.focus()
        // After the answer has been sent, because closing ends the page.
        case 'close': return void setImmediate(() => { if (!w.win.isDestroyed()) w.win.close() })
        default: throw new BackendError('invalid-argument')
      }
    },
    'window.setTitle': async title => w.setTitle(text(title)),
    'window.setBounds': async size => {
      const { width, height } = record(size)
      const now = w.win.getBounds()
      const [minWidth = 0, minHeight = 0] = w.win.getMinimumSize()
      w.win.setBounds({ ...now, width: Math.max(minWidth, integer(width ?? now.width)), height: Math.max(minHeight, integer(height ?? now.height)) })
    },
    'dialog.open': async o => {
      const { files, directories, multiple } = record(o)
      // Only macOS has a dialog for both; elsewhere asking for both would hide the files.
      const folders = bool(directories) && (process.platform === 'darwin' || !bool(files))
      const properties: OpenDialogOptions['properties'] = ['showHiddenFiles', 'createDirectory']
      if (bool(files) || !folders) properties.push('openFile')
      if (folders) properties.push('openDirectory')
      if (bool(multiple)) properties.push('multiSelections')
      const { canceled, filePaths } = await dialog.showOpenDialog(w.win, { ...dialogOptions(o), properties })
      return canceled ? [] : filePaths
    },
    'dialog.save': async o => {
      const { canceled, filePath } = await dialog.showSaveDialog(w.win, { ...dialogOptions(o), properties: ['showHiddenFiles', 'createDirectory', 'showOverwriteConfirmation'] })
      return canceled || !filePath ? undefined : filePath
    },
    'shell.openExternal': url => openLink(text(url)),
    'shell.openPath': async path => openPath(localPath(path)),
    'shell.showItem': async path => shell.showItemInFolder(localPath(path)),
    'shell.quickLook': async path => {
      if (process.platform !== 'darwin') throw new BackendError('unsupported', 'Quick Look is part of macOS')
      w.win.previewFile(localPath(path))
    },
    'shell.openTerminal': (host, directory) => openTerminal(host, text(directory)),
    'clipboard.writeText': value => clipboard.writeText(text(value)),
    'clipboard.readFiles': async () => {
      for (const item of await clipboard.read()) {
        if (!item.types.includes('text/uri-list')) continue
        const uris = await (await item.getType('text/uri-list')).text()
        return uris.split(/\r?\n/).filter(u => /^file:/i.test(u)).map(u => fileURLToPath(u))
      }
      return []
    },
    'drag.start': async value => {
      const files = list(value).map(localPath)
      const missing = files.find(f => !existsSync(f))
      if (!files[0] || missing) throw new BackendError('local-not-found', undefined, { ...(missing && { path: missing }) })
      const icon = await app.getFileIcon(files[0]).catch(() => nativeImage.createEmpty())
      // Files may have to be downloaded first. Without a pressed button the system's drag loop would block this process, or drop at once.
      if (!w.pressed) throw new BackendError('canceled')
      w.pressed = false
      w.win.webContents.startDrag({ file: files[0], files, icon: icon.isEmpty() ? nativeImage.createFromPath(join(options.dist, 'resources', 'icons', '32x32.png')) : icon })
    },
    'fs.stat': async path => {
      const s = await stat(localPath(path)).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return undefined; throw toBackendError(e) })
      return { exists: !!s, directory: s?.isDirectory() ?? false, size: s?.size ?? 0, modified: s?.mtimeMs ?? 0 }
    },
    'print.listing': html => printHtml(text(html), w.win),
    'handler.isDefault': async scheme => app.isDefaultProtocolClient(handledScheme(scheme), ...launchArguments()),
    'handler.setDefault': async (scheme, enabled) => {
      const name = handledScheme(scheme)
      const done = bool(enabled) ? app.setAsDefaultProtocolClient(name, ...launchArguments()) : app.removeAsDefaultProtocolClient(name, ...launchArguments())
      if (!done) throw new BackendError('local-access-denied', 'The system did not accept the change. Choose the default application in the settings of the system.')
    },
    'updates.check': () => updates.check(),
    'updates.install': () => updates.install(f => { if (!w.win.isDestroyed()) w.win.setProgressBar(f ?? -1) }),
  })

  async function openTerminal(value: Host, directory: string): Promise<void> {
    const h = record(value)
    const username = optional(text, h.username)
    const identityFile = optional(text, h.identityFile)
    const host: Host = { uuid: '', protocol: text(h.protocol), hostname: text(h.hostname), port: integer(h.port), ...(username && { username }), ...(identityFile && { identityFile }) }
    const command = terminalCommand(process.platform, host, directory, {
      command: prefs.getString('terminal.command.ssh', ''), bundle: prefs.getString('terminal.bundle.identifier', ''),
      openssh: prefs.getBoolean('terminal.openssh.enable', true), home: homedir(), find: findProgram, ...(process.env.TERMINAL && { preferred: process.env.TERMINAL }),
    })
    let { args } = command
    let script: string | undefined
    if (command.script) {
      await removeScripts(await privateFolder(paths.temp))
      const file = script = join(paths.temp, `${SCRIPT_PREFIX}${randomUUID()}${command.script.extension}`)
      await writeFile(file, command.script.content, { mode: 0o700, flag: 'wx' })
      args = args.map(a => a === SCRIPT ? file : a)
    }
    const child = spawn(command.file, args, { detached: true, stdio: 'ignore', env: { ...process.env, ...command.env }, ...(command.verbatim && { windowsVerbatimArguments: true }) })
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', e => reject(toBackendError(e))) })
    child.unref()
    // On macOS the script deletes itself: `open` has ended before Terminal reads it.
    if (script && process.platform === 'win32') child.once('exit', () => { void rm(script, { force: true }).catch(() => {}) })
  }
}

const SCRIPT_PREFIX = 'terminal-'
/** Scripts of terminals that were still open when the application ended. */
async function removeScripts(folder: string): Promise<void> {
  for (const name of await readdir(folder)) {
    if (!name.startsWith(SCRIPT_PREFIX)) continue
    const file = join(folder, name)
    const age = Date.now() - ((await stat(file).catch(() => undefined))?.mtimeMs ?? Infinity)
    if (age > 86_400_000) await rm(file, { force: true }).catch(() => {})
  }
}

function findProgram(name: string): string | undefined {
  if (isAbsolute(name)) return existsSync(name) ? name : undefined
  const folders = (process.env.PATH ?? '').split(delimiter)
  if (process.platform === 'win32') folders.unshift(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH'))
  return folders.filter(isAbsolute).map(f => join(f, name)).find(f => existsSync(f))
}

function windowKind(value: unknown): WindowKind {
  if (!KINDS.includes(value as WindowKind)) throw new BackendError('invalid-argument')
  return value as WindowKind
}
/** Only read by other pages, which treat it as data; unknown members are dropped. */
function windowParams(value: unknown): WindowParams {
  if (value === undefined || value === null) return {}
  const { host, browserId, items, tab, bookmarkUuid } = record(value)
  return {
    ...(host !== undefined && { host: record(host) as unknown as Host }), ...(items !== undefined && { items: list(items) as NonNullable<WindowParams['items']> }),
    ...(browserId !== undefined && { browserId: text(browserId) }), ...(tab !== undefined && { tab: text(tab) }), ...(bookmarkUuid !== undefined && { bookmarkUuid: text(bookmarkUuid) }),
  }
}
function handledScheme(value: unknown): string {
  if (!HANDLED.includes(value as string)) throw new BackendError('invalid-argument', 'This type of address cannot be handled')
  return value as string
}
function localPath(value: unknown): string {
  const path = text(value)
  if (!isAbsolute(path) || path.includes('\0')) throw new BackendError('invalid-argument', undefined, { path })
  return path
}
function dialogOptions(value: unknown) {
  const o = record(value)
  const [title, defaultPath, buttonLabel] = [optional(text, o.title), optional(text, o.defaultPath), optional(text, o.button)]
  const filters = optional(list, o.filters)?.map((f): FileFilter => ({ name: text(record(f).name), extensions: list(record(f).extensions).map(text) }))
  return { ...(title && { title }), ...(defaultPath && { defaultPath }), ...(buttonLabel && { buttonLabel }), ...(filters && { filters }) }
}
