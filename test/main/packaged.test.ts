import type { Browser, Page } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { attach, environment } from './support/app.ts'

/** Checks a packaged application with its real engine and pages: UPLOADDUCK_PACKAGED=release/win-unpacked/UploadDuck.exe */
const executable = process.env.UPLOADDUCK_PACKAGED && resolve(process.env.UPLOADDUCK_PACKAGED)

describe.runIf(executable)('packaged application', () => {
  const home = resolve('.tmp/electron-main/packaged-home')
  let app: ChildProcess, browser: Browser, page: Page
  const errors: string[] = []
  const log = () => readFile(join(home, 'Logs', 'main.log'), 'utf8')

  beforeAll(async () => {
    await rm(home, { recursive: true, force: true })
    await mkdir(home, { recursive: true })
    await writeFile(join(home, 'preferences.json'), '{"application.language":"en","rendezvous.enable":"false","update.check":"false"}')
    app = spawn(executable!, ['--remote-debugging-port=0'], { env: environment(home), stdio: 'ignore' })
    ;({ browser, page } = await attach(home))
    page.on('pageerror', e => errors.push(String(e)))
  }, 40_000)
  afterAll(async () => { await browser?.close().catch(() => {}); if (app?.exitCode === null) app.kill() })

  test('the window shows its content and reaches both processes', async () => {
    expect(await page.evaluate(() => window.duck.shell.call('app.info'))).toMatchObject({ name: 'UploadDuck', supportFolder: home })
    const protocols = await page.evaluate(async () => (await window.duck.engine.call('protocols.list')).map(p => p.id))
    expect(protocols).toEqual(expect.arrayContaining(['ftp', 'sftp', 's3']))
    await vi.waitFor(async () => expect(await page.evaluate(() => document.getElementById('root')!.childElementCount)).toBeGreaterThan(0))
    expect(errors).toEqual([])
  })
  test('every kind of window opens without errors', async () => {
    for (const kind of ['transfers', 'preferences', 'activity', 'about', 'bookmark'] as const) {
      await page.evaluate(k => window.duck.shell.call('window.open', k), kind)
    }
    await vi.waitFor(async () => {
      const pages = browser.contexts()[0]!.pages().filter(p => p.url().startsWith('app://ui/'))
      expect(pages).toHaveLength(6)
      for (const p of pages) expect(await p.evaluate(() => document.getElementById('root')!.childElementCount)).toBeGreaterThan(0)
    }, { timeout: 10_000, interval: 200 })
    expect((await log()).split('\n').filter(l => / ERROR /.test(l))).toEqual([])
  })
  test('updates are looked up on the configured server and channel', async () => {
    expect(await page.evaluate(() => window.duck.shell.call('updates.check').catch((e: { code: string }) => e.code))).toBe('unsupported')
    const asked: string[] = []
    const server = createServer((request, response) => {
      const file = new URL(request.url!, 'http://x').pathname
      asked.push(file)
      const version = file === '/latest.yml' ? '0.0.1' : file === '/beta.yml' ? '99.0.0-beta.1' : undefined
      response.writeHead(version ? 200 : 404).end(version && `version: ${version}\nreleaseNotes: New things\nfiles:\n  - url: x.exe\n    sha512: AA==\n    size: 1\npath: x.exe\nsha512: AA==\n`)
    })
    await new Promise<void>(done => { server.listen(0, '127.0.0.1', done) })
    const config = join(dirname(executable!), 'resources', 'app-update.yml')
    await writeFile(config, `provider: generic\nurl: http://127.0.0.1:${(server.address() as AddressInfo).port}\nupdaterCacheDirName: uploadduck-test\n`, { flag: 'wx' })
    try {
      const check = () => page.evaluate(() => window.duck.shell.call('updates.check').catch((e: Error & { code: string }) => ({ code: e.code, message: e.message })))
      expect(await check()).toEqual({ available: false })
      await page.evaluate(() => window.duck.engine.call('prefs.set', 'update.feed', 'beta'))
      await vi.waitFor(async () => expect(await check()).toEqual({ available: true, version: '99.0.0-beta.1', notes: 'New things' }))
      await page.evaluate(() => window.duck.engine.call('prefs.set', 'update.feed', 'nightly'))
      await vi.waitFor(async () => expect(await check()).toMatchObject({ message: expect.stringContaining('The update server could not be used') as string }))
      expect(new Set(asked)).toEqual(new Set(['/latest.yml', '/beta.yml', '/nightly.yml']))
    } finally { await rm(config); server.close() }
  })
  test('the command line client runs from any folder', async () => {
    const bin = join(dirname(executable!), process.platform === 'darwin' ? '../Resources/bin' : 'resources/bin')
    const [file, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', join(bin, 'uduck.cmd'), '--version']] as const : [join(bin, 'uduck'), ['--version']] as const
    const { stdout } = await promisify(execFile)(file, args, { cwd: home, env: environment(home), timeout: 30_000 })
    expect(stdout).toMatch(/\d+\.\d+\.\d+/)
  }, 40_000)
  test('it stops completely', async () => {
    const ended = new Promise(done => { app.once('exit', done) })
    await page.evaluate(() => window.duck.shell.call('app.quit')).catch(() => {})
    expect(await ended).toBe(0)
    expect(existsSync(join(home, 'windows.json')) || (await log()).includes('Started')).toBe(true)
  })
})
