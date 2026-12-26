import { app, BrowserWindow, Menu, shell } from 'electron'
import type { WebContents } from 'electron'
import type { EngineEvents, EngineMethods, RpcClient } from '../shared/api.ts'
import { t } from '../shared/i18n.ts'
import { LINKS } from '../shared/links.ts'
import { macMenu } from './menu.ts'
import type { MenuState } from './menu.ts'
import { openLink } from './platform.ts'
import { NEW_WINDOW } from './windows.ts'
import type { WindowManager } from './windows.ts'

/** Command line switch of the jump list entry. */
export const NEW_BROWSER = '--new-browser'

export interface MenusOptions {
  engine: RpcClient<EngineMethods, EngineEvents>
  windows: WindowManager
  /** Shown by `help.log`. */
  supportLog: string
}

/** Menu bar and dock menu on macOS, jump list on Windows. Elsewhere the pages draw all menus themselves. */
export function installMenus(options: MenusOptions & { hidden: boolean }): void {
  if (process.platform === 'darwin') { installMacMenus(options); return }
  // The default menu would add accelerators such as reload.
  Menu.setApplicationMenu(null)
  // Windows keeps the list in the profile of the user, whichever folder the application works in.
  if (process.platform === 'win32' && app.isPackaged && !options.hidden) {
    app.setUserTasks([{ program: process.execPath, arguments: NEW_BROWSER, iconPath: process.execPath, iconIndex: 0, title: t('New Browser'), description: t('Opens a new browser window') }])
  }
}

function installMacMenus({ engine, windows, supportLog }: MenusOptions): void {
  const hosts: MenuState['hosts'] = { bookmarks: [], history: [], bonjour: [] }
  /** Commands that work without a browser window. The others go to the most recent one. */
  const commands: Record<string, () => void> = {
    'file.newBrowser': () => { windows.open('browser', NEW_WINDOW) },
    'file.close': () => BrowserWindow.getFocusedWindow()?.close(),
    'app.quit': () => app.quit(),
    'edit.preferences': () => { windows.open('preferences') },
    'window.minimize': () => BrowserWindow.getFocusedWindow()?.minimize(),
    'window.transfers': () => { windows.open('transfers') },
    'window.activity': () => { windows.open('activity') },
    'help.about': () => { windows.open('about') },
    'help.licenses': () => { windows.open('about', { tab: 'licenses' }) },
    'help.updates': () => { windows.open('preferences', { tab: 'update' }) },
    'help.log': () => shell.showItemInFolder(supportLog),
    'help.help': () => { void openLink(LINKS.help) },
    'help.report': () => { void openLink(LINKS.issues) },
  }
  /** Text fields need the native command, file lists the event; a page ignores the event while a text field has the focus. */
  const editing: Record<string, (c: WebContents) => void> = {
    'edit.undo': c => c.undo(), 'edit.redo': c => c.redo(), 'edit.cut': c => c.cut(), 'edit.copy': c => c.copy(), 'edit.paste': c => c.paste(), 'edit.selectAll': c => c.selectAll(),
  }
  const run = (command: string, args?: unknown) => {
    if (commands[command]) { commands[command](); return }
    const focused = windows.list().find(w => w.win.isFocused())
    if (focused) editing[command]?.(focused.win.webContents)
    const target = editing[command] ? focused : windows.list('browser')[0] ?? windows.open('browser')
    target?.send('command', { command, ...(args !== undefined && { args }) })
  }

  let scheduled: NodeJS.Timeout | undefined
  /** Several changes at once cause one rebuild. */
  const rebuild = () => {
    scheduled ??= setTimeout(() => {
      scheduled = undefined
      const entries = windows.list().map(w => ({ title: w.win.getTitle(), focused: w.win.isFocused(), focus: () => windows.reveal(w) }))
      Menu.setApplicationMenu(Menu.buildFromTemplate(macMenu({ hosts, windows: entries }, { run, connect: host => { windows.open('browser', { host }) } })))
    }, 50)
  }
  const load = async (source: keyof typeof hosts) => { hosts[source] = await engine.call('bookmarks.list', source); rebuild() }
  engine.on('bookmarks.changed', ({ source }) => { load(source).catch(() => {}) })
  for (const source of ['bookmarks', 'history', 'bonjour'] as const) load(source).catch(() => {})
  windows.onChange(rebuild)
  rebuild()
  app.dock?.setMenu(Menu.buildFromTemplate([
    { label: t('New Browser'), click: () => { windows.open('browser', NEW_WINDOW) } }, { label: t('Transfers'), click: () => { windows.open('transfers') } },
  ]))
}
