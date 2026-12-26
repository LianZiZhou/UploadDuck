import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, shot, test } from './support/app.ts'
import { allowHostKey, bookmark, button, check, connected, field, menu, path, press, row, select, SFTP, shortcut } from './support/ui.ts'

test('create and edit a bookmark, reopen it after a restart', async ({ duck, servers }) => {
  const server = await servers.sftp({ password: 'bookmark secret' })
  mkdirSync(join(server.root, 'www'))
  writeFileSync(join(server.root, 'www', 'index.html'), 'duck')
  duck.secrets.push('bookmark secret')
  let page = await duck.start()
  await press(page, 'Control+Shift+b')
  let editor = await duck.window(/^Bookmark/)
  await select(editor.getByRole('combobox').first(), SFTP)
  await field(editor, 'Nickname').fill('My Pond')
  await field(editor, 'Server').fill('127.0.0.1')
  await editor.getByLabel('Server:', { exact: true }).nth(1).fill(String(server.port))
  await field(editor, 'Username').fill('duck')
  await field(editor, 'Password').fill('bookmark secret')
  await field(editor, 'Password').press('Enter')
  if (await button(editor, 'More Options >>').isVisible()) await button(editor, 'More Options >>').click()
  await field(editor, 'Path').fill('/www')
  await field(editor, 'Notes').fill('Feed at noon')
  await expect(editor.locator('.k-caption-text').first()).toHaveText('Bookmark - My Pond')
  await expect(bookmark(page, 'My Pond')).toBeVisible()
  await shot(duck, editor, 'bookmark')
  await editor.locator('.k-cap-close').click()
  await expect.poll(() => Object.values(duck.profile.secrets())).toEqual(['bookmark secret'])
  await shot(duck, page, 'browser-bookmarks')

  // The file holds the settings, but not the password.
  const folder = join(duck.profile.support, 'Bookmarks')
  const stored = () => readdirSync(folder).filter(f => f.endsWith('.duck')).map(f => readFileSync(join(folder, f), 'utf8'))
  expect(stored()).toHaveLength(1)
  expect(stored()[0]).toContain('My Pond')
  expect(stored()[0]).not.toContain('bookmark secret')
  await duck.quit()

  // ---- after a restart
  page = await duck.start()
  await bookmark(page, 'My Pond').click()
  await shortcut(page, 'Control+e')
  editor = await duck.window(/^Bookmark - My Pond$/)
  await expect(field(editor, 'Path')).toHaveValue('/www')
  await field(editor, 'Nickname').fill('Our Pond')
  await expect(bookmark(page, 'Our Pond')).toBeVisible()
  await editor.locator('.k-cap-close').click()
  await bookmark(page, 'Our Pond').dblclick()
  await allowHostKey(page)
  await connected(page, '/www')
  await expect(row(page, 'index.html')).toBeVisible()
  await expect(page.locator('.k-caption-text').first()).toHaveText('Our Pond - UploadDuck')

  // ---- history, duplicate, delete
  await menu(page, 'Bookmark', 'bookmark.toggle')
  await expect(bookmark(page, 'Our Pond')).toContainText('(connected)')
  await bookmark(page, 'Our Pond').click()
  await menu(page, 'Bookmark', 'bookmark.duplicate')
  await expect(page.locator('.ub-bookmarks .k-row')).toHaveCount(2)
  await expect.poll(() => stored().length).toBe(2)
  await expect(path(page)).toHaveValue('')
})

test('the workspace opens two servers again after a restart', async ({ duck, servers }) => {
  const [first, second] = [await servers.sftp({ password: 'one' }), await servers.sftp({ password: 'two' })]
  writeFileSync(join(first.root, 'first.txt'), '1')
  writeFileSync(join(second.root, 'second.txt'), '2')
  const login = async (page: Awaited<ReturnType<typeof duck.start>>, port: number, password: string) => {
    await shortcut(page, 'Control+o')
    const box = page.getByRole('dialog', { name: 'Open Connection' })
    await select(box.getByRole('combobox').first(), SFTP)
    await field(box, 'Server').fill('127.0.0.1')
    await box.getByLabel('Server:', { exact: true }).nth(1).fill(String(port))
    await field(box, 'Username').fill('duck')
    await field(box, 'Password').fill(password)
    await check(box, 'Save Password')
    await button(box, 'Connect').click()
    await allowHostKey(page)
    await connected(page, '/')
  }
  const page = await duck.start()
  await login(page, first.port, 'one')
  const opened = duck.app.waitForEvent('window')
  await press(page, 'Control+n')
  const other = await opened
  await other.locator('.k-menubar').waitFor()
  await login(other, second.port, 'two')
  await duck.quit()

  await duck.start()
  await expect.poll(() => duck.app.windows().length).toBe(2)
  await expect.poll(async () => (await Promise.all(duck.app.windows().map(w => w.locator('.ub-list .k-row .k-first .k-cell-text').allTextContents()))).flat().sort()).toEqual(['first.txt', 'second.txt'])
})
