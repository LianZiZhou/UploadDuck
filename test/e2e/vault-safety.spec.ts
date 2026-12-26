import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, test } from './support/app.ts'
import { button, connectSftp, dialog, field, menu, names, openConnection, path, press, row, SFTP } from './support/ui.ts'

/** Closes messages and refuses questions until none is left. */
async function refuse(page: Page): Promise<void> {
  for (let quiet = 0; quiet < 6;) {
    if (await page.getByRole('dialog').count()) { quiet = 0; await page.keyboard.press('Escape') } else quiet++
    await page.waitForTimeout(250)
  }
}
async function go(page: Page, folder: string): Promise<void> { await path(page).fill(folder); await path(page).press('Enter') }
async function newFolder(page: Page, name: string): Promise<void> {
  await press(page, 'Control+Shift+n')
  await field(dialog(page, 'New Folder'), 'Name').fill(name)
  await button(dialog(page, 'New Folder'), 'Create').click()
  await expect(row(page, name)).toBeVisible()
}

/**
 * A folder `d` of the user has the same path as the folder in which a locked vault keeps all its files. Whatever a window without
 * the passphrase does with it, the stored files have to stay as they are.
 */
test('no window can destroy a vault that is locked there', async ({ duck, servers }) => {
  const server = await servers.sftp({ password: 'secret' })
  const local = duck.profile.make('local'), vault = join(server.root, 'safe')
  writeFileSync(join(local, 'plain.txt'), 'nobody may read this')
  mkdirSync(join(server.root, 'target'))
  const stored = () => Object.fromEntries(readdirSync(vault, { recursive: true, encoding: 'utf8' }).filter(f => statSync(join(vault, f)).isFile()).sort().map(f => [f, createHash('sha256').update(readFileSync(join(vault, f))).digest('hex')]))
  duck.secrets.push('a long passphrase')
  // Refused requests may appear in the log.
  duck.expected.push(/./)
  const page = await duck.start()
  await connectSftp(page, server, 'secret')
  await menu(page, 'File', 'file.newVault')
  const create = dialog(page, 'New Encrypted Vault')
  await field(create, 'Name').fill('safe')
  await field(create, 'Passphrase').fill('a long passphrase')
  await field(create, 'Confirm').fill('a long passphrase')
  await button(create, 'Create').click()
  await row(page, 'safe').dblclick()
  await expect(path(page)).toHaveValue('/safe')
  await newFolder(page, 'd')
  await go(page, '/safe/d')
  await expect(path(page)).toHaveValue('/safe/d')
  await newFolder(page, 'one')
  await newFolder(page, 'two')
  await go(page, '/safe')
  await expect(row(page, 'd')).toBeVisible()
  const before = stored()
  expect(Object.keys(before).length).toBeGreaterThan(4)
  const intact = async (what: string) => { await page.waitForTimeout(1500); expect(stored(), what).toEqual(before) }

  // ---- a second window that never gets the passphrase
  const opened = duck.app.waitForEvent('window')
  await press(page, 'Control+n')
  const other = await opened
  await other.locator('.k-menubar').waitFor()
  await openConnection(other, { protocol: SFTP, port: server.port, username: 'duck', password: 'secret' })
  await expect(row(other, 'safe')).toBeVisible()

  // Cut in the open vault, paste where it is locked.
  await row(page, 'd').click()
  await press(page, 'Control+x')
  await go(other, '/target')
  await expect(path(other)).toHaveValue('/target')
  await press(other, 'Control+v')
  await refuse(other)
  await intact('cut and paste')
  expect(readdirSync(join(server.root, 'target'))).toEqual([])

  // The stored folder itself, by its typed path and in another spelling (Windows ignores case, dots and blanks at the end).
  for (const typed of ['/safe/d', '/safe/D', '/safe/d.', '/SAFE/d']) {
    await go(other, typed)
    await refuse(other)
    if (await other.locator('.ub-list .k-row').count()) {
      await press(other, 'Control+a')
      await press(other, 'Delete')
      const question = other.getByRole('dialog')
      if (await question.isVisible({ timeout: 2000 }).catch(() => false)) await question.getByRole('button', { name: 'Delete', exact: true }).click({ timeout: 2000 }).catch(() => undefined)
      await refuse(other)
    }
    await intact(`delete everything at ${typed}`)
  }

  // Everything that can be seen in the locked vault.
  await go(other, '/safe')
  await refuse(other)
  for (const name of (await names(other)).filter(n => n === 'd' || n.endsWith('.cryptomator'))) {
    await row(other, name).click()
    await press(other, 'Delete')
    await other.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click({ timeout: 3000 }).catch(() => undefined)
    await refuse(other)
    await intact(`delete ${name}`)
  }

  // Nothing readable gets in.
  await go(other, '/safe')
  await refuse(other)
  await duck.choose(join(local, 'plain.txt'))
  await press(other, 'Alt+ArrowUp')
  await dialog(other, 'Upload to 127.0.0.1').getByRole('button', { name: 'Upload', exact: true }).click({ timeout: 3000 }).catch(() => undefined)
  await refuse(other)
  await page.waitForTimeout(2000)
  for (const f of Object.keys(stored())) expect(readFileSync(join(vault, f)).includes('nobody may read this'), f).toBe(false)

  // The first window still has everything.
  await go(page, '/safe/d')
  await expect.poll(() => names(page)).toEqual(['one', 'two'])
})
