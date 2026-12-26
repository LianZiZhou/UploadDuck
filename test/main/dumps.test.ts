import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { pruneDumps } from '../../src/main/dumps.ts'

let dir: string
beforeEach(() => { mkdirSync('.tmp/electron-main', { recursive: true }); dir = mkdtempSync(resolve('.tmp/electron-main/dumps-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const DAY = 86_400_000
function dump(folder: string, name: string, days: number): void {
  mkdirSync(join(dir, folder), { recursive: true })
  for (const file of [`${name}.dmp`, `${name}.meta`]) {
    writeFileSync(join(dir, folder, file), 'x')
    const time = new Date(Date.now() - days * DAY)
    utimesSync(join(dir, folder, file), time, time)
  }
}
const left = () => readdirSync(dir, { recursive: true }).map(f => String(f).replaceAll('\\', '/')).filter(f => f.includes('.')).sort()

test('the newest three reports are kept, whichever folder they are in', async () => {
  for (let i = 0; i < 8; i++) dump(i % 2 ? 'completed' : 'pending', `r${i}`, i)
  await pruneDumps(dir)
  expect(left().filter(f => f.endsWith('.dmp'))).toEqual(['completed/r1.dmp', 'pending/r0.dmp', 'pending/r2.dmp'])
  expect(left().filter(f => f.endsWith('.meta'))).toHaveLength(3)
})
test('reports older than a month go, other files stay', async () => {
  dump('reports', 'old', 31)
  dump('reports', 'new', 29)
  writeFileSync(join(dir, 'settings.dat'), 'x')
  await pruneDumps(dir)
  expect(left()).toEqual(['reports/new.dmp', 'reports/new.meta', 'settings.dat'])
})
test('a missing folder is no problem', async () => { await pruneDumps(join(dir, 'nothing')) })
