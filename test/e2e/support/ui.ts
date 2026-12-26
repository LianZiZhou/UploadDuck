import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ---- controls of all windows
const MAC: Record<string, string> = { 'Alt+Enter': 'Meta+i', Delete: 'Meta+Backspace' }
/** Presses a shortcut, which is written as on Windows. */
export const shortcut = (page: Page, keys: string): Promise<void> => page.keyboard.press(process.platform === 'darwin' ? MAC[keys] ?? keys.replace('Control+', 'Meta+') : keys)
export const dialog = (page: Page, caption: string | RegExp): Locator => page.getByRole('dialog', { name: caption, exact: true })
export const button = (scope: Page | Locator, label: string): Locator => scope.getByRole('button', { name: label, exact: true })
/** Text box, combo box or spin box behind a label. */
export const field = (scope: Page | Locator, label: string): Locator => scope.getByLabel(new RegExp(`^${literal(label)}:?$`)).first()
/** The input of a check box is covered by the drawn box, therefore the label is clicked. */
export async function check(scope: Page | Locator, label: string, on = true): Promise<void> {
  const box = scope.locator('label.k-check').filter({ hasText: new RegExp(`^${literal(label)}$`) })
  if (await box.locator('input').isChecked() !== on) await box.click()
  await expect(box.locator('input')).toBeChecked({ checked: on })
}
/** Chooses an entry of a drop-down list. */
export async function select(box: Locator, label: string): Promise<void> {
  await box.click()
  await box.page().getByRole('option', { name: label, exact: true }).click()
  // A new protocol changes the other fields as well, once the engine has answered.
  await expect(box).toContainText(label)
}
/** Chooses commands from the menu bar by their ids, see src/shared/commands.ts. Labels work for generated submenus. */
export async function menu(page: Page, title: string, ...path: string[]): Promise<void> {
  await page.locator('.k-menubar-item', { hasText: new RegExp(`^${title}$`) }).click()
  for (const [level, item] of path.entries()) {
    const popup = page.locator('.k-menu').nth(level)
    await popup.locator(`[data-id="${item}"]`).or(popup.locator('.k-menu-item', { has: page.locator('.k-label', { hasText: new RegExp(`^${literal(item)}$`) }) })).first().click()
  }
}
export const tab = (page: Page, label: string): Locator => page.getByRole('tab', { name: label, exact: true })

// ---- browser window
/** Row of the file list with exactly this name. */
export const row = (page: Page, name: string): Locator => page.locator('.ub-list .k-row').filter({ has: page.locator('.k-first .k-cell-text', { hasText: new RegExp(`^${literal(name)}$`) }) })
export const names = (page: Page): Promise<string[]> => page.locator('.ub-list .k-row .k-first .k-cell-text').allTextContents()
export const status = (page: Page): Locator => page.getByRole('status')
export const path = (page: Page): Locator => page.locator('.ub-path input')
/** Gives the file list the focus, as shortcuts are different in text boxes. */
export const list = (page: Page): Locator => page.locator('.ub-list .k-list-scroll, .ub-list.k-list-scroll').first()
export async function press(page: Page, keys: string): Promise<void> { await list(page).focus(); await shortcut(page, keys) }
/** Presses keys that close the window, which is gone before they are released. */
export async function closeWith(page: Page, keys: string): Promise<void> {
  await Promise.all([page.waitForEvent('close'), shortcut(page, keys).catch(() => undefined)])
}
export const bookmark = (page: Page, name: string): Locator => page.locator('.ub-bookmarks .k-row').filter({ has: page.locator('b', { hasText: new RegExp(`^${literal(name)}( \\(connected\\))?$`) }) })

export interface Login { protocol: string; port?: number; username?: string; password?: string; save?: boolean; path?: string }
/** Fills in the dialog Open Connection. */
export async function openConnection(page: Page, { protocol, port, username, password, save = false, path: folder }: Login): Promise<void> {
  await shortcut(page, 'Control+o')
  const box = dialog(page, 'Open Connection')
  const protocols = box.getByRole('combobox').first()
  await select(protocols, protocol)
  await field(box, 'Server:').fill('127.0.0.1')
  if (port) await box.getByLabel('Server:', { exact: true }).nth(1).fill(String(port))
  if (username) await field(box, 'Username:').fill(username)
  if (password) await field(box, 'Password:').fill(password)
  if (folder) {
    if (await button(box, 'More Options >>').isVisible()) await button(box, 'More Options >>').click()
    await field(box, 'Path:').fill(folder)
  }
  // The box appears once the setting is known, and not at all while the credential store is switched off.
  const keychain = await page.evaluate(async () => (await window.duck.engine.call('prefs.all'))['connection.login.keychain'])
  if (keychain !== 'false') await check(box, 'Save Password', save)
  else if (save) throw new Error('Passwords cannot be saved while connection.login.keychain is false')
  await button(box, 'Connect').click()
}
/** Answers the question about an unknown SSH host key. */
export async function allowHostKey(page: Page): Promise<void> { await button(dialog(page, 'Unknown fingerprint'), 'Allow').click() }
export async function trustCertificate(page: Page): Promise<void> {
  const box = dialog(page, 'Certificate Error - 127.0.0.1')
  await check(box, 'Always trust this certificate when connecting to 127.0.0.1')
  await button(box, 'Continue').click()
}
/** Waits until the folder is shown. */
export async function connected(page: Page, folder?: string): Promise<void> {
  await expect(status(page)).toContainText('Connected to')
  if (folder) await expect(path(page)).toHaveValue(folder)
}
export const SFTP = 'SFTP (SSH File Transfer Protocol)'
/** Connects to a server of `servers.sftp` whose key is not known yet. */
export async function connectSftp(page: Page, server: { port: number }, password: string, folder?: string): Promise<void> {
  await openConnection(page, { protocol: SFTP, port: server.port, username: 'duck', password, ...(folder && { path: folder }) })
  await allowHostKey(page)
  await connected(page, folder ?? '/')
}

// ---- transfers window
/** Transfer with this name, latest first. */
export const transfer = (page: Page, name: string): Locator => page.locator('.transfer-row', { has: page.locator('.transfer-name', { hasText: new RegExp(`^${literal(name)}$`) }) }).first()
export const state = (item: Locator, wanted: string): Promise<void> => expect(item).toHaveAttribute('data-state', wanted, { timeout: 60_000 })