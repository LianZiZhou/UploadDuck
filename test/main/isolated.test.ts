import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { attach, buildApp, electronPath, environment, ready, removeApp } from './support/app.ts'

// These run in a window station of their own: its clipboard and desktop are not those of the person at the computer.
describe.runIf(process.platform === 'win32')('separate desktop', () => {
  let dir: string
  beforeAll(async () => { dir = await buildApp('isolated-test') }, 60_000)
  afterAll(() => removeApp(dir), 30_000)

  async function run(name: string, env: Record<string, string>, body: (page: Page, home: string, ended: Promise<unknown>) => Promise<void>) {
    const home = join(dir, name)
    await mkdir(home)
    const app = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'test/main/support/isolated.ps1', '60000', electronPath, dir, '--remote-debugging-port=0'], { env: { ...environment(home), ...env }, stdio: 'ignore' })
    const ended = new Promise(done => { app.once('exit', done) })
    const { page } = await attach(home)
    await ready(page)
    try { await body(page, home, ended) } finally {
      await quit(page)
      expect(await ended).toBe(0)
    }
  }
  const quit = (page: Page) => page.evaluate(() => window.duck.shell.call('app.quit')).catch(() => {})
  const control = (page: Page, ...command: unknown[]) => page.evaluate(c => window.duck.engine.call('browser.command', 'x', c, { path: '/', type: 'directory' }), JSON.stringify(command))

  test('files copied in the file manager and text', () => run('clipboard', {}, async (page, home) => {
    const files = ["it's 100% 鸭子 #1.txt", 'a folder'].map(n => join(home, n))
    await writeFile(files[0]!, 'x')
    await mkdir(files[1]!)
    const readFiles = () => page.evaluate(() => window.duck.shell.call('clipboard.readFiles'))
    // The window station outlives its programs, so files of an earlier run may still be there.
    await page.evaluate(() => window.duck.shell.call('clipboard.writeText', 'text'))
    expect(await readFiles()).toEqual([])
    const script = `Set-Clipboard -LiteralPath ${files.map(f => `'${f.replaceAll("'", "''")}'`).join()}`
    await control(page, 'execute', 'powershell.exe', ['-NoProfile', '-Sta', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])
    expect(await readFiles()).toEqual(files)
    await page.evaluate(() => window.duck.shell.call('clipboard.writeText', 'sftp://h/ä'))
    expect(await readFiles()).toEqual([])
  }), 90_000)

  test('running transfers hold the exit until the user decides', () => run('transfers', { UPLOADDUCK_HIDDEN: '' }, async (page, _home, ended) => {
    const transfer = (id: string, state: string) => control(page, 'emit', 'transfer.changed', { id, state })
    await transfer('a', 'preparing')
    await control(page, 'emit', 'transfer.removed', { id: 'a' })
    // No progress has been reported yet.
    await transfer('b', 'preparing')
    await quit(page)
    // The question is open now.
    expect(await Promise.race([ended, new Promise(done => setTimeout(done, 1500, 'still running'))])).toBe('still running')
    expect(await page.evaluate(() => window.duck.shell.call('window.params'))).toMatchObject({ kind: 'browser' })
    // The engine collects changes for the task bar, so its count is late: the transfer is complete all the same.
    await control(page, 'platform', 'setProgress', 0.5, 1)
    await transfer('b', 'complete')
  }), 90_000)

  test('transfers of an engine that has crashed do not hold the exit', () => run('crash', { UPLOADDUCK_HIDDEN: '' }, async (page, home) => {
    await control(page, 'emit', 'transfer.changed', { id: 'a', state: 'running' })
    await control(page, 'crash')
    // The old process still answers for a moment.
    await vi.waitFor(async () => expect((await readFile(join(home, 'starts.txt'), 'utf8')).trim().split('\n')).toHaveLength(2), 10_000)
  }), 90_000)
})
