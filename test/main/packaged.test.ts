import { listPackage } from '@electron/asar'
import type { Browser, Page } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { createProfile } from '../e2e/support/profile.ts'
import { createServers, hasServers } from '../e2e/support/servers.ts'
import { connected, connectSftp, menu, row, tab } from '../e2e/support/ui.ts'
import type { WindowKind } from '../../src/shared/api.ts'
import { attach } from './support/app.ts'

/** Checks a packaged application with its real engine and pages: UPLOADDUCK_PACKAGED=release/win-unpacked/UploadDuck.exe */
const executable = process.env.UPLOADDUCK_PACKAGED && resolve(process.env.UPLOADDUCK_PACKAGED)

describe.runIf(executable)('packaged application', () => {
  const profile = createProfile('packaged', { 'connection.login.keychain': 'false' }), servers = createServers(profile)
  const { home, support } = profile
  const env = { ...profile.env, UPLOADDUCK_HIDDEN: '1' }
  let app: ChildProcess, browser: Browser, page: Page
  const errors: string[] = []
  const log = () => readFile(join(support, 'Logs', 'main.log'), 'utf8')
  const packedFiles = () => listPackage(join(dirname(executable!), process.platform === 'darwin' ? '../Resources' : 'resources', 'app.asar'), { isPack: false }).map(f => f.replaceAll('\\', '/'))

  beforeAll(async () => {
    // Without this file Electron would start all the same, and use the profile of the user.
    if (!packedFiles().includes('/dist/main.cjs')) throw new Error('The package is incomplete')
    app = spawn(executable!, ['--remote-debugging-port=0'], { cwd: home, env, stdio: 'ignore' })
    ;({ browser, page } = await attach(support))
    page.on('pageerror', e => errors.push(String(e)))
  }, 40_000)
  afterAll(async () => {
    await browser?.close().catch(() => {}); servers.close(); if (app?.exitCode === null) { app.kill(); await new Promise(done => app.once('exit', done)) }
    // The programs that were ended still hold their folders for a moment.
    await vi.waitFor(() => { profile.remove() }, { timeout: 15_000, interval: 500 })
  }, 30_000)

  const pages = () => browser.contexts()[0]!.pages().filter(p => p.url().startsWith('app://ui/'))
  const kindOf = (p: Page) => p.evaluate(async () => (await window.duck.shell.call('window.params')).kind).catch(() => undefined)
  /** Opens a window of this kind and returns its page. A download opens the transfers window by itself. */
  async function open(kind: WindowKind, action: () => Promise<unknown>): Promise<Page> {
    const before = pages()
    await action()
    const opened = await vi.waitFor(async () => { for (const p of pages()) if (!before.includes(p) && await kindOf(p) === kind) return p; throw new Error('No new window') }, { timeout: 10_000, interval: 100 })
    opened.on('pageerror', e => errors.push(String(e)))
    return opened
  }
  const close = (p: Page) => Promise.all([p.waitForEvent('close'), p.evaluate(() => window.duck.shell.call('window.control', 'close')).catch(() => {})])

  test('the window shows its content and reaches both processes', async () => {
    expect(await page.evaluate(() => window.duck.shell.call('app.info'))).toMatchObject({ name: 'UploadDuck', supportFolder: support })
    const protocols = await page.evaluate(async () => (await window.duck.engine.call('protocols.list')).map(p => p.id))
    expect(protocols).toEqual(expect.arrayContaining(['ftp', 'sftp', 's3']))
    await vi.waitFor(async () => expect(await page.evaluate(() => document.getElementById('root')!.childElementCount)).toBeGreaterThan(0))
    expect(errors).toEqual([])
  })
  test.runIf(hasServers)('SFTP: connect, download and show information', async () => {
    const server = await servers.sftp({ password: 'correct horse' })
    const content = 'duck '.repeat(50_000)
    writeFileSync(join(server.root, 'pond.txt'), content)
    await connectSftp(page, server, 'correct horse')
    await row(page, 'pond.txt').click()
    const info = await open('info', () => menu(page, 'File', 'file.info'))
    await vi.waitFor(async () => expect(await info.locator('#root').innerText()).toContain('250'), { timeout: 10_000 })
    expect(await info.evaluate(() => [...document.querySelectorAll('input')].map(i => i.value))).toContain('pond.txt')
    await close(info)
    await menu(page, 'File', 'file.download')
    await vi.waitFor(async () => expect(await readFile(join(profile.downloads, 'pond.txt'), 'utf8')).toBe(content), { timeout: 30_000, interval: 200 })
  }, 90_000)
  test('a second browser window shows the local disk', async () => {
    writeFileSync(join(home, 'local file.txt'), 'x')
    const second = await open('browser', () => page.evaluate(async url => window.duck.shell.call('window.open', 'browser', { host: await window.duck.engine.call('host.parse', url) }), `${pathToFileURL(home).href}/`))
    await connected(second)
    await row(second, 'local file.txt').waitFor()
    await close(second)
  }, 60_000)
  test('the licences of all parts can be read', async () => {
    const about = await open('about', () => page.evaluate(() => window.duck.shell.call('window.open', 'about')))
    await tab(about, 'Licences').click()
    expect(await about.locator('.about-packages .k-row').count()).toBeGreaterThan(5)
    expect(await about.locator('.about-license textarea, textarea.about-license').inputValue()).toMatch(/copyright|licen[cs]e/i)
    await close(about)
    const root = dirname(executable!), resources = process.platform === 'darwin' ? join(root, '../Resources') : join(root, 'resources')
    expect(await readFile(join(resources, 'THIRD-PARTY-NOTICES.txt'), 'utf8')).toContain('ssh2')
    if (process.platform !== 'darwin') expect(readdirSync(root)).toEqual(expect.arrayContaining(['LICENSE.electron.txt', 'LICENSES.chromium.html']))
  }, 30_000)
  test('the package contains what the application needs and nothing else', () => {
    const files = packedFiles()
    expect(files).toEqual(expect.arrayContaining(['/dist/main.cjs', '/dist/engine.cjs', '/dist/preload.cjs', '/dist/cli.cjs', '/dist/ui/index.js', '/package.json']))
    expect(files.filter(f => /\.(ts|tsx|map|md|o|obj|lib|exp|pdb|gyp|c|cc|h)$|\/(src|test|tests|docs|examples|\.[^/]+)(\/|$)|^\/(scripts|build|release)(\/|$)/i.test(f) && !/^\/node_modules\/([^/]+\/(lib|out|src)(\/|$)(?!.*\.(ts|map)$)|.*\/LICENSE[^/]*$)/.test(f))).toEqual([])
    const native = files.filter(f => f.endsWith('.node'))
    expect(native).toHaveLength(1)
    expect(native[0]).toContain(`keyring-${process.platform}-${process.arch}`)
    const packages = new Set(files.flatMap(f => /^\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(f)?.[1] ?? []))
    expect([...packages].filter(p => /^(react|react-dom|scheduler|chokidar|iconv-lite|mime|socks|fast-xml-parser|bonjour-service|cpu-features|nan)$|^@noble\//.test(p))).toEqual([])
  })
  test('every kind of window opens without errors', async () => {
    for (const kind of ['transfers', 'preferences', 'activity', 'about', 'bookmark'] as const) {
      await page.evaluate(k => window.duck.shell.call('window.open', k), kind)
    }
    await vi.waitFor(async () => {
      expect(pages()).toHaveLength(6)
      for (const p of pages()) expect(await p.evaluate(() => document.getElementById('root')!.childElementCount)).toBeGreaterThan(0)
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
    // Whoever is on the way could replace the update.
    await writeFile(config, 'provider: generic\nurl: http://updates.example.net/\n', { flag: 'wx' })
    const refused = await page.evaluate(() => window.duck.shell.call('updates.check').catch((e: Error) => e.message))
    await rm(config)
    expect(refused).toBe('The update server does not use an encrypted connection.')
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
    const [file, args] = process.platform === 'win32' ? [join(bin, 'uduck.exe'), ['--version']] as const : [join(bin, 'uduck'), ['--version']] as const
    const { stdout } = await promisify(execFile)(file, args, { cwd: home, env, timeout: 30_000 })
    expect(stdout).toMatch(/\d+\.\d+\.\d+/)
    // A name that cmd.exe would interpret.
    const source = join(home, 'a & b %PATH% ^c.txt'), target = join(home, 'copy & more')
    writeFileSync(source, 'content')
    await promisify(execFile)(file, ['--quiet', '--assumeyes', '--upload', `${pathToFileURL(target).href}/`, source], { cwd: home, env, timeout: 60_000 })
    expect(await readFile(join(target, 'a & b %PATH% ^c.txt'), 'utf8')).toBe('content')
  }, 90_000)
  test('a crash of native code leaves a report beside the logs', async () => {
    const folder = join(support, 'Logs', 'Crashes'), reports = () => readdirSync(folder, { recursive: true }).filter(f => String(f).endsWith('.dmp'))
    expect(reports()).toEqual([])
    for (const p of pages()) if (await kindOf(p) === 'activity') (await p.context().newCDPSession(p)).send('Page.crash').catch(() => {})
    await vi.waitFor(() => expect(reports()).toHaveLength(1), 15_000)
  }, 20_000)
  test('it stops completely', async () => {
    const ended = new Promise(done => { app.once('exit', done) })
    await page.evaluate(() => window.duck.shell.call('app.quit')).catch(() => {})
    expect(await ended).toBe(0)
    expect(existsSync(join(support, 'windows.json')) || (await log()).includes('Started')).toBe(true)
  })
})
