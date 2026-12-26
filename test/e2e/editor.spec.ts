import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { Duck } from './support/app.ts'
import { expect, shot, test } from './support/app.ts'
import { createEditor } from './support/editor.ts'
import { button, check, connectSftp, press, row } from './support/ui.ts'

/** Chooses the program in the preferences. */
async function chooseEditor(duck: Duck, page: Page, program: string): Promise<void> {
  await press(page, 'Control+,')
  const preferences = await duck.window(/^Preferences$/)
  await preferences.locator('.pref-pages .k-row', { hasText: 'Editor' }).click()
  await duck.choose(program)
  await button(preferences, 'Browse...').click()
  await expect(preferences.getByRole('combobox').first()).toContainText('editor')
  await check(preferences, 'Always use default editor')
  await shot(duck, preferences, 'preferences-editor-chosen')
  await button(preferences.locator('.pref-buttons'), 'Close').click()
}

test('edit in an external editor, upload after every save', async ({ duck, servers }) => {
  test.skip(process.platform === 'darwin', 'macOS hands files to applications with events, which a script does not get')
  const server = await servers.sftp({ password: 'secret' })
  const file = join(server.root, 'notes & plans.txt')
  writeFileSync(file, 'original\n')
  const page = await duck.start()
  await chooseEditor(duck, page, createEditor(duck.profile))
  await connectSftp(page, server, 'secret')
  await row(page, 'notes & plans.txt').click()
  await press(page, 'Control+k')
  await expect.poll(() => readFileSync(file, 'utf8'), { intervals: [100] }).toBe('original\nfirst change\n')
  await expect.poll(() => readFileSync(file, 'utf8'), { intervals: [100] }).toBe('original\nfirst change\nsecond change\n')
  // No temporary files are left on the server, and the list shows the new size.
  await expect.poll(() => readdirSync(server.root)).toEqual(['notes & plans.txt'])
  await expect(row(page, 'notes & plans.txt')).toContainText('36 B')
  await expect.poll(async () => (await duck.desktop()).notifications).toEqual([])
})

test('a batch file as editor', async ({ duck, servers }) => {
  test.skip(process.platform !== 'win32', 'Batch files only exist on Windows')
  const server = await servers.sftp({ password: 'secret' })
  const file = join(server.root, '100% ^ready & done.txt'), script = join(duck.profile.make('programs'), 'editor.cmd')
  writeFileSync(file, 'original\n')
  writeFileSync(script, '@echo changed>>"%~1"\r\n')
  const page = await duck.start()
  await chooseEditor(duck, page, script)
  await connectSftp(page, server, 'secret')
  await row(page, '100% ^ready & done.txt').click()
  await press(page, 'Control+k')
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('original\nchanged\r\n')
})
