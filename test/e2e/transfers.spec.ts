import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { Duck } from './support/app.ts'
import { expect, shot, test } from './support/app.ts'
import { button, connectSftp, dialog, menu, press, row, select, state, transfer } from './support/ui.ts'

const MB = 1024 * 1024
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const size = (file: string) => existsSync(file) ? statSync(file).size : 0
/** Chooses files in the upload dialog. */
async function upload(duck: Duck, page: Page, ...files: string[]): Promise<void> {
  await duck.choose(...files)
  await press(page, 'Alt+ArrowUp')
  const box = dialog(page, 'Upload to 127.0.0.1')
  await expect(box.locator('.k-row')).toHaveCount(files.length)
  await button(box, 'Upload').click()
}

test('upload and download with the overwrite prompt', async ({ duck, servers }) => {
  const server = await servers.sftp({ password: 'secret' })
  const local = duck.profile.make('local'), { downloads } = duck.profile
  mkdirSync(join(local, 'site', 'img'), { recursive: true })
  writeFileSync(join(local, 'report.txt'), 'first version')
  writeFileSync(join(local, 'site', 'index.html'), '<h1>duck</h1>')
  writeFileSync(join(local, 'site', 'img', 'pixel.bin'), randomBytes(300_000))
  const page = await duck.start()
  await connectSftp(page, server, 'secret')

  // ---- upload a file and a folder
  await duck.choose(join(local, 'report.txt'))
  await press(page, 'Alt+ArrowUp')
  const box = dialog(page, 'Upload to 127.0.0.1')
  await expect(box.locator('.k-row')).toHaveCount(1)
  await duck.choose(join(local, 'site'))
  await button(box, 'Add Folder...').click()
  await expect(box.locator('.k-row')).toHaveCount(2)
  await shot(duck, page, 'dialog-upload')
  await button(box, 'Upload').click()
  const transfers = await duck.window(/^Transfers$/)
  await state(transfer(transfers, 'report.txt, site'), 'complete')
  await expect(transfer(transfers, 'report.txt, site')).toContainText('3 of 3 files')
  await shot(duck, transfers, 'transfers')
  await expect(row(page, 'report.txt')).toBeVisible()
  await expect(row(page, 'site')).toBeVisible()
  expect(readFileSync(join(server.root, 'report.txt'), 'utf8')).toBe('first version')
  expect(hash(join(server.root, 'site', 'img', 'pixel.bin'))).toBe(hash(join(local, 'site', 'img', 'pixel.bin')))

  // ---- the file exists: skip, then overwrite
  writeFileSync(join(local, 'report.txt'), 'second version, longer')
  const prompt = dialog(transfers, 'Existing Files - report.txt')
  await upload(duck, page, join(local, 'report.txt'))
  await expect(prompt).toContainText('1 of 1 files selected')
  await shot(duck, transfers, 'dialog-overwrite')
  await select(prompt.getByRole('combobox'), 'Skip files that already exist')
  await button(prompt, 'Continue').click()
  await expect(prompt).toBeHidden()
  await state(transfer(transfers, 'report.txt'), 'complete')
  expect(readFileSync(join(server.root, 'report.txt'), 'utf8')).toBe('first version')
  await upload(duck, page, join(local, 'report.txt'))
  await select(prompt.getByRole('combobox'), 'Overwrite existing files')
  await button(prompt, 'Continue').click()
  await expect.poll(() => readFileSync(join(server.root, 'report.txt'), 'utf8')).toBe('second version, longer')

  // ---- canceled in the prompt
  writeFileSync(join(local, 'report.txt'), 'third')
  await upload(duck, page, join(local, 'report.txt'))
  await button(prompt, 'Cancel').click()
  await state(transfer(transfers, 'report.txt'), 'stopped')
  expect(readFileSync(join(server.root, 'report.txt'), 'utf8')).toBe('second version, longer')

  // ---- download: first new, then beside the existing file
  await row(page, 'report.txt').click()
  await press(page, 'Alt+Shift+ArrowDown')
  await expect.poll(() => existsSync(join(downloads, 'report.txt')) && readFileSync(join(downloads, 'report.txt'), 'utf8')).toBe('second version, longer')
  writeFileSync(join(downloads, 'report.txt'), 'changed here')
  await press(page, 'Alt+Shift+ArrowDown')
  await select(prompt.getByRole('combobox'), 'Rename transferred files with a timestamp appended to the file name')
  await button(prompt, 'Continue').click()
  // Until it is complete, the file has another extension.
  const renamed = () => readdirSync(downloads).find(f => /^report \(.+\)\.txt$/.test(f))
  await expect.poll(renamed).toBeTruthy()
  expect(readFileSync(join(downloads, renamed()!), 'utf8')).toBe('second version, longer')
  expect(readFileSync(join(downloads, 'report.txt'), 'utf8')).toBe('changed here')
  expect(readdirSync(downloads)).toHaveLength(2)

  // ---- a folder, and tidying up
  await row(page, 'site').click()
  await press(page, 'Alt+Shift+ArrowDown')
  await expect.poll(() => size(join(downloads, 'site', 'img', 'pixel.bin'))).toBe(300_000)
  await expect(transfers.locator('.transfer-row:not([data-state=complete]):not([data-state=stopped])')).toHaveCount(0)
  await button(transfers, 'Clean Up').click()
  await expect(transfers.locator('.transfer-row')).toHaveCount(1)
})

for (const direction of ['upload', 'download'] as const) {
  test(`${direction}: resume after the server was cut off`, async ({ duck, servers }) => {
    const server = await servers.sftp({ password: 'secret', rate: 4 * MB })
    const local = duck.profile.make('local')
    const total = 24 * MB
    const source = join(direction === 'upload' ? local : server.root, 'big.bin'), target = join(direction === 'upload' ? server.root : duck.profile.downloads, 'big.bin')
    writeFileSync(source, randomBytes(total))
    const page = await duck.start()
    await connectSftp(page, server, 'secret')
    if (direction === 'upload') await upload(duck, page, source)
    else {
      await row(page, 'big.bin').click()
      await press(page, 'Alt+Shift+ArrowDown')
    }
    const transfers = await duck.window(/^Transfers$/)
    const item = transfer(transfers, 'big.bin')
    await state(item, 'running')
    const moved = async () => { const { read, written } = await server.traffic(); return direction === 'upload' ? written : read }
    await expect.poll(moved, { intervals: [250] }).toBeGreaterThan(9 * MB)
    await shot(duck, transfers, `transfers-running-${direction}`)
    await server.cut()
    await state(item, 'failed')
    await shot(duck, transfers, `transfers-failed-${direction}`)

    await server.again({ rate: 0 })
    await item.click()
    await button(transfers, 'Resume').click()
    await state(item, 'complete')
    expect(hash(target)).toBe(hash(source))
    // What had arrived before is not transferred again.
    expect(await moved()).toBeLessThan(total - 4 * MB)
  })
}

test('synchronise with a preview', async ({ duck, servers }) => {
  const server = await servers.sftp({ password: 'secret' })
  const local = duck.profile.make('local/project'), remote = join(server.root, 'project')
  mkdirSync(remote)
  const write = (folder: string, name: string, text: string, age: number) => {
    const file = join(folder, name), time = Date.now() / 1000 - age
    writeFileSync(file, text)
    utimesSync(file, time, time)
  }
  write(local, 'same.txt', 'same', 7200); write(remote, 'same.txt', 'same', 7200)
  write(local, 'newer here.txt', 'new text', 60); write(remote, 'newer here.txt', 'old', 7200)
  write(local, 'newer there.txt', 'old', 7200); write(remote, 'newer there.txt', 'new text', 60)
  write(local, 'only here.txt', 'here', 60); write(remote, 'only there.txt', 'there', 60)
  write(local, 'unwanted.txt', 'no', 60)
  const page = await duck.start()
  await connectSftp(page, server, 'secret')
  await row(page, 'project').click()
  await menu(page, 'File', 'file.synchronize')
  const start = dialog(page, 'Synchronize')
  await start.getByRole('textbox').fill(local)
  await shot(duck, page, 'dialog-synchronize')
  await button(start, 'Continue').click()
  const transfers = await duck.window(/^Transfers$/)
  const preview = dialog(transfers, 'Synchronize - project')
  const line = (name: string) => preview.locator('.k-row', { hasText: name })
  await expect(line('unwanted.txt')).toBeVisible()
  await select(preview.getByRole('combobox'), 'Mirror: download and upload changed and missing files')
  await expect(line('only there.txt')).toBeVisible()
  await shot(duck, transfers, 'dialog-sync-preview')
  // There is nothing to do for identical files.
  await expect(line('same.txt')).toHaveCount(0)
  await line('unwanted.txt').locator('.k-check').click()
  await expect(preview).toContainText('4 of 5 files selected')
  expect(readdirSync(remote).sort()).toEqual(['newer here.txt', 'newer there.txt', 'only there.txt', 'same.txt'])
  await button(preview, 'Continue').click()
  await state(transfer(transfers, 'project'), 'complete')
  const both = ['newer here.txt', 'newer there.txt', 'only here.txt', 'only there.txt', 'same.txt']
  expect(readdirSync(remote).sort()).toEqual(both)
  expect(readdirSync(local).sort()).toEqual([...both, 'unwanted.txt'])
  for (const name of both) expect(readFileSync(join(remote, name), 'utf8'), name).toBe(readFileSync(join(local, name), 'utf8'))
  expect(readFileSync(join(local, 'newer there.txt'), 'utf8')).toBe('new text')
  // The local file that was replaced can be restored.
  expect(readFileSync(join(duck.profile.folder, 'trash', 'newer there.txt'), 'utf8')).toBe('old')
})