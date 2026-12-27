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
  const resources = join(dirname(executable ?? ''), process.platform === 'darwin' ? '../Resources' : 'resources')
  const packedFiles = () => listPackage(join(resources, 'app.asar'), { isPack: false }).map(f => f.replaceAll('\\', '/'))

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
    expect(await readFile(join(resources, 'THIRD-PARTY-NOTICES.txt'), 'utf8')).toContain('ssh2')
    expect(await readFile(join(resources, 'LICENSE'), 'utf8')).toContain('GNU AFFERO GENERAL PUBLIC LICENSE')
    if (process.platform !== 'darwin') expect(readdirSync(dirname(executable!))).toEqual(expect.arrayContaining(['LICENSE.electron.txt', 'LICENSES.chromium.html']))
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
  describe('updates', () => {
    // `electron-builder --dir` does not write it.
    const file = join(resources, 'app-update.yml')
    let original: string | undefined
    beforeAll(async () => { original = await readFile(file, 'utf8').catch(() => undefined) })
    afterAll(async () => { if (original === undefined) await rm(file, { force: true }); else await writeFile(file, original) })
    const check = () => page.evaluate(() => window.duck.shell.call('updates.check').catch((e: Error & { code: string }) => ({ code: e.code, message: e.message })))
    const channel = (feed: string) => page.evaluate(f => window.duck.engine.call('prefs.set', 'update.feed', f), feed)
    const manifest = (version: string) => `version: ${version}\nfiles:\n  - url: x.exe\n    sha512: AA==\n    size: 1\npath: x.exe\nsha512: AA==\n`
    const unavailable = { message: expect.stringContaining('The update server could not be used') as string }

    test('come from the releases of the project', () => {
      if (original !== undefined) expect(original).toMatch(/^owner: LianZiZhou\nrepo: UploadDuck\nprovider: github$/m)
    })
    test('are not looked up without a server or without encryption', async () => {
      await rm(file, { force: true })
      expect(await check()).toMatchObject({ code: 'unsupported' })
      // Whoever is on the way could replace the update.
      await writeFile(file, 'provider: generic\nurl: http://updates.example.net/\n')
      expect(await check()).toMatchObject({ message: 'The update server does not use an encrypted connection.' })
    })
    test('are found among published releases', async () => {
      let tags: string[] = []
      const asked: string[] = []
      const server = createServer((request, response) => {
        const path = new URL(request.url!, 'http://x').pathname
        asked.push(path)
        const answer = (body?: string) => { response.writeHead(body === undefined ? 404 : 200).end(body) }
        const stable = tags.find(tag => !tag.includes('-'))
        if (path === '/api/v3/repos/duck/pond/releases/latest') answer(stable && JSON.stringify({ tag_name: stable }))
        else if (path === '/duck/pond/releases.atom') answer(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${tags.map(tag => `<entry><title>${tag}</title><link rel="alternate" href="http://x/duck/pond/releases/tag/${tag}"/><content type="html">&lt;ul&gt;&lt;li&gt;Notes of ${tag}&lt;/li&gt;&lt;/ul&gt;</content></entry>`).join('')}</feed>`)
        else {
          const [, tag, name] = /^\/duck\/pond\/releases\/download\/([^/]+)\/(\w+)(?:-mac|-linux(?:-\w+)?)?\.yml$/.exec(path) ?? []
          answer(tag && tags.includes(tag) && name === (/-(\w+)/.exec(tag)?.[1] ?? 'latest') ? manifest(tag.slice(1)) : undefined)
        }
      })
      await new Promise<void>(done => { server.listen(0, '127.0.0.1', done) })
      await writeFile(file, `provider: github\nprotocol: http\nhost: 127.0.0.1:${(server.address() as AddressInfo).port}\nowner: duck\nrepo: pond\nupdaterCacheDirName: uploadduck-test\n`)
      // The unpacked application cannot replace itself, so it names the page.
      const found = (version: string) => ({ available: true, version, notes: `• Notes of v${version}`, page: `https://github.com/LianZiZhou/UploadDuck/releases/tag/v${version}` })
      try {
        expect(await check()).toMatchObject(unavailable)
        tags = ['v0.0.1']
        expect(await check()).toEqual({ available: false })
        tags = ['v99.1.0-beta.1', 'v99.0.0', 'v0.0.1']
        expect(await check()).toEqual(found('99.0.0'))
        await channel('beta')
        await vi.waitFor(async () => expect(await check()).toEqual(found('99.1.0-beta.1')))
        await channel('nightly')
        await vi.waitFor(async () => expect(await check()).toEqual(found('99.1.0-beta.1')))
        tags = ['v99.2.0', 'v99.2.0-nightly.7', 'v99.1.0-beta.1']
        expect(await check()).toEqual(found('99.2.0-nightly.7'))
        await channel('beta')
        await vi.waitFor(async () => expect(await check()).toEqual(found('99.2.0')))
        expect(asked.some(path => path.includes('/download/v99.1.0-beta.1/beta'))).toBe(true)
      } finally { await channel('release'); server.close() }
    })
  })
  test('the command line client runs from any folder', async () => {
    const bin = join(resources, 'bin')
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
