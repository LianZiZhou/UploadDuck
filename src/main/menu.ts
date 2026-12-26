import type { MenuItemConstructorOptions } from 'electron'
import type { ArchiveFormat, Host } from '../core/contracts/index.ts'
import { COMMANDS, command, MENUS } from '../shared/commands.ts'
import type { CommandSpec } from '../shared/commands.ts'
import { t } from '../shared/i18n.ts'
import { LINKS } from '../shared/links.ts'
import { ENCODINGS } from '../ui/windows/bookmark/draft.ts'
import { COLUMNS } from '../ui/windows/browser/columns.ts'

export interface MenuState {
  hosts: Record<'bookmarks' | 'history' | 'bonjour', Host[]>
  windows: { title: string; focused: boolean; focus(): void }[]
}
export interface MenuActions {
  run(command: string, args?: unknown): void
  connect(host: Host): void
}

const ARCHIVES: ArchiveFormat[] = ['tar', 'tar.gz', 'tar.bz2', 'zip']
/** These have their place in the application menu on macOS. */
const APPLICATION = ['help.about', 'help.updates', 'edit.preferences', 'app.quit']

/** Native macOS menu bar from the shared command table. */
export function macMenu(state: MenuState, actions: MenuActions): MenuItemConstructorOptions[] {
  const item = (id: string, label?: string): MenuItemConstructorOptions[] => {
    const spec = command(id)
    if (spec.platform && !spec.platform.includes('darwin')) return []
    if ((id === 'help.help' && !LINKS.help) || (id === 'help.report' && !LINKS.issues)) return []
    if (spec.dynamic === 'bookmarks') return [...labels(), ...entries(state.hosts.bookmarks.filter(h => !h.labels?.length))]
    if (spec.dynamic === 'windows') return state.windows.map(w => ({ label: w.title, type: 'checkbox', checked: w.focused, click: w.focus }))
    const submenu = choices(spec)
    const accelerator = spec.macKey ?? spec.key
    return [{ id, label: label ?? plain(spec.label), ...(submenu ? { submenu } : { click: () => actions.run(id), ...(accelerator && { accelerator }) }) }]
  }
  const entries = (hosts: Host[]): MenuItemConstructorOptions[] => hosts.map(h => ({ label: h.nickname || h.hostname, click: () => actions.connect(h) }))
  /** One submenu for every bookmark label. */
  const labels = (): MenuItemConstructorOptions[] => {
    const { bookmarks } = state.hosts
    return [...new Set(bookmarks.flatMap(h => h.labels ?? []))].sort((a, b) => a.localeCompare(b)).map(label => ({ label, submenu: entries(bookmarks.filter(h => h.labels?.includes(label))) }))
  }
  const choices = (spec: CommandSpec): MenuItemConstructorOptions[] | undefined => {
    const value = (label: string, args: string): MenuItemConstructorOptions => ({ label, click: () => actions.run(spec.id, args) })
    switch (spec.dynamic) {
      case 'history': case 'bonjour': return orNone(entries(state.hosts[spec.dynamic]))
      case 'archives': return ARCHIVES.map(a => value(a, a))
      case 'encodings': return ENCODINGS.map(e => value(e, e))
      case 'columns': return COLUMNS.map(c => value(plain(c.label), c.id))
      // Their entries depend on the selection; the window offers them itself.
      default: return undefined
    }
  }
  const separator: MenuItemConstructorOptions = { type: 'separator' }
  return [
    {
      label: 'UploadDuck',
      submenu: tidy([
        ...item('help.about'), ...item('help.updates'), separator, ...item('edit.preferences'), separator, { role: 'services' }, separator,
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, separator, ...item('app.quit', t('Quit UploadDuck')),
      ]),
    },
    ...MENUS.map((menu): MenuItemConstructorOptions => ({
      id: menu.id, label: plain(menu.label),
      submenu: tidy(menu.items.filter(id => !APPLICATION.includes(id)).flatMap(id => id === '-' ? [separator] : item(id))),
    })).filter(menu => (menu.submenu as unknown[]).length),
  ]
}

function orNone(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] { return items.length ? items : [{ label: t('None'), enabled: false }] }

/** macOS has no mnemonics: `&File` and the East Asian form `File(&F)`. */
export function plain(label: string): string { return t(label).replace(/\s*\(&.\)/, '').replace(/&(.)/g, '$1') }

/** Removes separators at the ends and repeated ones, left over from omitted items. */
function tidy(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.filter((x, i) => x.type !== 'separator' || (items[i - 1] !== undefined && items[i - 1]!.type !== 'separator' && items.slice(i).some(y => y.type !== 'separator')))
}
