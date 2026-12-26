import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, shot, test } from './support/app.ts'
import { bookmark, button, closeWith, connected, connectSftp, dialog, field, menu, names, openConnection, press, row, select, SFTP, shortcut, state, status, tab, transfer } from './support/ui.ts'

const MB = 1024 * 1024

test('two browser windows at once, copy between two servers', async ({ duck, servers }) => {
  const [first, second] = [await servers.sftp({ password: 'one' }), await servers.sftp({ password: 'two' })]
  mkdirSync(join(first.root, 'site'))
  writeFileSync(join(first.root, 'site', 'index.html'), '<h1>duck</h1>')
  mkdirSync(join(second.root, 'inbox'))
  const page = await duck.start()
  await connectSftp(page, first, 'one')
  const opened = duck.app.waitForEvent('window')
  await press(page, 'Control+n')
  const other = await opened
  await other.locator('.k-menubar').waitFor()
  await connectSftp(other, second, 'two')
  await expect.poll(() => names(page)).toEqual(['site'])
  await expect.poll(() => names(other)).toEqual(['inbox'])

  await row(page, 'site').click()
  await press(page, 'Control+c')
  await row(other, 'inbox').click()
  await press(other, 'Control+v')
  await expect.poll(() => existsSync(join(second.root, 'inbox', 'site', 'index.html'))).toBe(true)
  const transfers = await duck.window(/^Transfers$/)
  await state(transfer(transfers, 'site'), 'complete')
  expect(readFileSync(join(second.root, 'inbox', 'site', 'index.html'), 'utf8')).toBe('<h1>duck</h1>')

  // Closing one window leaves the connection of the other alone.
  await closeWith(other, 'Control+w')
  writeFileSync(join(first.root, 'late.txt'), '')
  await press(page, 'Control+r')
  await expect(row(page, 'late.txt')).toBeVisible()
})

test('quit with a running transfer: stay, then exit and continue after the restart', async ({ duck, servers }) => {
  const server = await servers.sftp({ password: 'secret', rate: 3 * MB })
  const content = randomBytes(24 * MB)
  writeFileSync(join(server.root, 'big.bin'), content)
  let page = await duck.start()
  await connectSftp(page, server, 'secret')
  await row(page, 'big.bin').click()
  await press(page, 'Alt+Shift+ArrowDown')
  let transfers = await duck.window(/^Transfers$/)
  await state(transfer(transfers, 'big.bin'), 'running')
  await expect.poll(async () => (await server.traffic()).read, { intervals: [250] }).toBeGreaterThan(6 * MB)

  await press(page, 'Control+q')
  await duck.message(/Transfers are still running/)
  await duck.answer('Cancel')
  await state(transfer(transfers, 'big.bin'), 'running')
  await press(page, 'Control+q')
  await duck.message(/Transfers are still running/)
  await duck.answer('Exit')
  await duck.exited()

  // The workspace connects again. The password was not saved, so it is asked for; the transfer uses it as well.
  page = await duck.start()
  const login = dialog(page, 'Login - 127.0.0.1')
  await field(login, 'Password').fill('secret')
  await button(login, 'Login').click()
  await connected(page, '/')
  await menu(page, 'Window', 'window.transfers')
  transfers = await duck.window(/^Transfers$/)
  const item = transfer(transfers, 'big.bin')
  await state(item, 'stopped')
  // The server still works off the requests that were on their way when the application ended.
  let before = -1
  await expect.poll(async () => { const last = before; before = (await server.traffic()).read; return before === last }, { intervals: [1500] }).toBe(true)
  await item.click()
  await button(transfers, 'Resume').click()
  await state(item, 'complete')
  expect(readFileSync(join(duck.profile.downloads, 'big.bin')).equals(content)).toBe(true)
  expect((await server.traffic()).read - before).toBeLessThan(22 * MB)
})

test('quit right after a transfer has started, and right after it has finished', async ({ duck, servers }) => {
  const server = await servers.sftp({ password: 'secret', rate: 3 * MB })
  writeFileSync(join(server.root, 'big.bin'), randomBytes(9 * MB))
  const page = await duck.start()
  await connectSftp(page, server, 'secret')
  await row(page, 'big.bin').click()
  await menu(page, 'Window', 'window.transfers')
  const item = transfer(await duck.window(/^Transfers$/), 'big.bin')
  await press(page, 'Alt+Shift+ArrowDown')
  await expect(item).toHaveAttribute('data-state', /preparing|running/, { timeout: 10_000 })
  await shortcut(page, 'Control+q')
  await duck.message(/Transfers are still running/)
  await duck.answer('Cancel')
  await item.and(item.page().locator('[data-state=complete]')).waitFor()
  // Fails when the application asks although nothing is running anymore.
  await duck.quit()
})

test('quit while text is being typed: settings and bookmark are kept', async ({ duck }) => {
  let page = await duck.start()
  await press(page, 'Control+Shift+b')
  let editor = await duck.window(/^Bookmark/)
  await field(editor, 'Server').fill('127.0.0.1')
  await expect(bookmark(page, '127.0.0.1')).toBeVisible()
  await press(page, 'Control+,')
  let preferences = await duck.window(/^Preferences$/)
  await preferences.locator('.pref-pages .k-row', { hasText: /^FTP$/ }).click()
  // The focus stays in both boxes, and the bookmark window saves only after a pause.
  await field(preferences, 'Anonymous password').fill('duck@pond.example')
  await field(editor, 'Nickname').fill('Typed at last')
  await duck.quit()

  page = await duck.start()
  await expect(page.locator('.ub-bookmarks .k-row')).toHaveCount(1)
  await expect(bookmark(page, 'Typed at last')).toBeVisible()
  await bookmark(page, 'Typed at last').click()
  await shortcut(page, 'Control+e')
  editor = await duck.window(/^Bookmark - Typed at last$/)
  await expect(field(editor, 'Server')).toHaveValue('127.0.0.1')
  await press(page, 'Control+,')
  preferences = await duck.window(/^Preferences$/)
  await preferences.locator('.pref-pages .k-row', { hasText: /^FTP$/ }).click()
  await expect(field(preferences, 'Anonymous password')).toHaveValue('duck@pond.example')
})

for (const how of ['the application quits', 'the window is closed']) {
  test(`user name and password of a bookmark are kept when ${how}`, async ({ duck }) => {
    duck.secrets.push('typed at last')
    const folder = join(duck.profile.support, 'Bookmarks')
    const stored = () => existsSync(folder) ? readdirSync(folder).filter(f => f.endsWith('.duck')).map(f => readFileSync(join(folder, f), 'utf8')) : []
    await press(await duck.start(), 'Control+Shift+b')
    const editor = await duck.window(/^Bookmark/)
    await select(editor.getByRole('combobox').first(), SFTP)
    await field(editor, 'Server').fill('127.0.0.1')
    await field(editor, 'Username').fill('old')
    await expect.poll(() => stored().join()).toContain('<string>old</string>')
    // The password box still has the focus, and neither of the two is saved yet.
    await field(editor, 'Username').fill('new')
    await field(editor, 'Password').fill('typed at last')
    if (how === 'the window is closed') await duck.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find(w => w.getTitle().startsWith('Bookmark'))!.close() })
    await duck.quit()
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toContain('<string>new</string>')
    // The password belongs to the new name.
    expect(Object.entries(duck.profile.secrets()).filter(([, secret]) => secret === 'typed at last').map(([entry]) => entry.split('\n').at(-1))).toEqual(['new'])
  })
}

test('the engine process crashes: message, new process, connect again', async ({ duck, servers }) => {
  const server = await servers.sftp({ password: 'secret', rate: 3 * MB })
  const content = randomBytes(18 * MB)
  writeFileSync(join(server.root, 'big.bin'), content)
  const page = await duck.start()
  await connectSftp(page, server, 'secret')
  await row(page, 'big.bin').click()
  await press(page, 'Alt+Shift+ArrowDown')
  const transfers = await duck.window(/^Transfers$/)
  await state(transfer(transfers, 'big.bin'), 'running')
  await expect.poll(async () => (await server.traffic()).read, { intervals: [250] }).toBeGreaterThan(4 * MB)

  const old = await duck.engine()
  expect(old).toBeGreaterThan(0)
  process.kill(old, 'SIGKILL')
  await duck.message(/background process stopped unexpectedly/)
  await duck.answer('OK')
  await expect.poll(() => duck.engine()).not.toBe(old)
  await expect(status(page)).not.toContainText('Connected to')
  const failure = page.getByRole('dialog')
  if (await failure.count()) { await shot(duck, page, 'browser-engine-lost'); await page.keyboard.press('Escape') }

  // The new process serves the open windows.
  await state(transfer(transfers, 'big.bin'), 'stopped')
  await shortcut(page, 'Control+o')
  const box = page.getByRole('dialog', { name: 'Open Connection' })
  await expect(box.getByRole('combobox').first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(box).toBeHidden()
  await openConnection(page, { protocol: SFTP, port: server.port, username: 'duck', password: 'secret' })
  await connected(page, '/')
  await transfer(transfers, 'big.bin').click()
  await button(transfers, 'Resume').click()
  await state(transfer(transfers, 'big.bin'), 'complete')
  expect(readFileSync(join(duck.profile.downloads, 'big.bin')).equals(content)).toBe(true)
})

test('change the language', async ({ duck }) => {
  let page = await duck.start()
  await menu(page, 'Edit', 'edit.preferences')
  let preferences = await duck.window(/^Preferences$/)
  await preferences.locator('.pref-pages .k-row', { hasText: 'Language' }).click()
  await expect(button(preferences, 'Restart Now')).toBeDisabled()
  await select(preferences.getByRole('combobox').first(), 'Deutsch')
  await shot(duck, preferences, 'preferences-language')
  await button(preferences, 'Restart Now').click()
  await duck.exited()

  // The tests start it themselves instead of `app.relaunch`.
  page = await duck.start()
  await expect(page.locator('.k-menubar-item').first()).toHaveText('Datei')
  await expect(page.locator('.ub-bookmarks')).toContainText('Lesezeichen')
  await shot(duck, page, 'browser-german')
  await press(page, 'Control+,')
  preferences = await duck.window(/^Einstellungen$/)
  await shot(duck, preferences, 'preferences-german')
})

test('about window with licences', async ({ duck }) => {
  const page = await duck.start()
  await menu(page, 'Help', 'help.about')
  const about = await duck.window(/^About UploadDuck$/)
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
  await expect(about.locator('.about-header')).toContainText(`Version ${version}`)
  await shot(duck, about, 'about')
  for (const name of ['Credits', 'System', 'Licences']) {
    await tab(about, name).click()
    await shot(duck, about, `about-${name.toLowerCase()}`)
  }
  const packages = about.locator('.about-packages .k-row')
  await expect(packages.first()).toBeVisible()
  await about.locator('.about-packages .k-list-scroll').focus()
  await about.keyboard.type('react-dom')
  await expect(packages.filter({ hasText: 'react-dom' })).toHaveAttribute('aria-selected', 'true')
  await expect(about.locator('.about-license textarea')).toHaveValue(/Permission is hereby granted/)
  // The same window comes to the front instead of a second one.
  await menu(page, 'Help', 'help.licenses')
  await expect.poll(() => duck.app.windows().length).toBe(2)
  await closeWith(about, 'Escape')
  expect(duck.app.windows()).toEqual([page])
})

test('every page of the preferences, activity window', async ({ duck }) => {
  const page = await duck.start()
  await press(page, 'Control+,')
  const preferences = await duck.window(/^Preferences$/)
  const pages = preferences.locator('.pref-pages .k-row')
  const labels = await pages.allTextContents()
  expect(labels.length).toBeGreaterThan(12)
  for (const [n, label] of labels.entries()) {
    await pages.nth(n).click()
    await expect(preferences.locator('.pref-title h1')).toHaveText(label)
    await expect(preferences.getByText('Loading...')).toHaveCount(0)
    await shot(duck, preferences, `preferences-${label.toLowerCase().replaceAll(' ', '-')}`)
  }
  await press(page, 'Control+0')
  await shot(duck, await duck.window(/^Activity$/), 'activity')
})