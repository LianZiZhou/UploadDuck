import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { isProgram } from '../../src/main/programs.ts'

let dir: string
beforeAll(() => { mkdirSync('.tmp/electron-main', { recursive: true }); dir = mkdtempSync(resolve('.tmp/electron-main/programs-')) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test.each(['a.exe', 'A.EXE', 'photo.jpg.scr', 'a.lnk', 'a.url', 'a.hta', 'a.js', 'a.ps1', 'a.chm', 'a.scf', 'a.library-ms', 'a.settingcontent-ms', 'a.appref-ms', 'a.iso', 'a.vhdx', 'a.jar', 'a.pyw', 'a.xll', 'a.msc',
  // Windows ignores these ends, and opens the file before them.
  'a.exe.', 'a.exe ', 'a.exe. .', 'a.exe::$DATA',
  // It would look for `a.exe` as well.
  'a'])('%s is not opened on Windows', async name => { expect(await isProgram(`C:\\Downloads\\${name}`, 'win32')).toBe(true) })
test.each(['a.pdf', 'exe.txt', 'a.tar.gz', 'uploadduck.log', '.exe\\a.png'])('%s is opened on Windows', async name => { expect(await isProgram(`C:\\Downloads\\${name}`, 'win32')).toBe(false) })
test.each(['a.app', 'a.command', 'a.terminal', 'a.webloc', 'a.pkg', 'a.workflow', 'a.fileloc'])('%s is not opened on macOS', async name => { expect(await isProgram(`/Users/a/${name}`, 'darwin')).toBe(true) })
test.each(['a.desktop', 'a.sh', 'a.AppImage'])('%s is not opened on Linux', async name => { expect(await isProgram(`/home/a/${name}`, 'linux')).toBe(true) })

test('a folder is opened whatever its name is, except for bundles of macOS', async () => {
  const site = join(dir, 'example.com'), plain = join(dir, 'plain')
  for (const f of [site, plain]) mkdirSync(f)
  for (const f of [site, plain]) for (const p of ['win32', 'linux'] as const) expect(await isProgram(f, p)).toBe(false)
  expect(await isProgram(plain, 'darwin')).toBe(false)
})
test.runIf(process.platform !== 'win32')('a server can mark any file as executable', async () => {
  const file = join(dir, 'readme')
  writeFileSync(file, '#!/bin/sh\n')
  expect(await isProgram(file, 'darwin')).toBe(false)
  chmodSync(file, 0o755)
  expect(await isProgram(file, 'darwin')).toBe(true)
  // On Linux the type decides, and every file of an NTFS drive has this mode.
  expect(await isProgram(file, 'linux')).toBe(false)
})
