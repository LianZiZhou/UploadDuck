import { _electron, chromium } from '@playwright/test'
import type { Browser, ElectronApplication, Page } from '@playwright/test'
import { build } from 'esbuild'
import { execFile } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { vi } from 'vitest'

const HERE = 'test/main/support'
export const electronPath = createRequire(import.meta.url)('electron') as unknown as string

/** Bundles the real main process and preload script with a small test engine and test page. Returns the application folder. */
export async function buildApp(name: string): Promise<string> {
  // Several runs at the same time must not replace each other's files.
  const dir = resolve('.tmp/electron-main', `${name}-${process.pid}`)
  await rm(dir, { recursive: true, force: true })
  const dist = join(dir, 'dist')
  await mkdir(join(dist, 'ui'), { recursive: true })
  await mkdir(join(dist, 'locales'))
  await cp('resources', join(dist, 'resources'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'uploadduck', productName: 'UploadDuck', version: '9.8.7', main: 'dist/main.cjs' }))
  await writeFile(join(dist, 'locales.json'), '["de"]')
  await writeFile(join(dist, 'locales', 'de.json'), JSON.stringify({ Transfers: 'Übertragungen' }))
  await cp('src/ui/index.html', join(dist, 'ui', 'index.html'))
  await writeFile(join(dist, 'ui', 'index.css'), '')
  const define = { 'import.meta.url': '__importMetaUrl', __DEV__: 'false' }
  const banner = { js: "const __importMetaUrl = require('node:url').pathToFileURL(__filename).href;" }
  await build({ bundle: true, platform: 'node', format: 'cjs', target: 'node22', outdir: dist, outExtension: { '.js': '.cjs' }, external: ['electron', 'electron-updater'], define, banner, logLevel: 'error', entryPoints: { main: 'src/main/index.ts', engine: `${HERE}/engine.ts` } })
  await build({ bundle: true, platform: 'browser', format: 'cjs', target: 'chrome140', outdir: dist, outExtension: { '.js': '.cjs' }, external: ['electron'], logLevel: 'error', entryPoints: { preload: 'src/preload/index.ts' } })
  await build({ bundle: true, platform: 'browser', format: 'iife', target: 'chrome140', outdir: join(dist, 'ui'), logLevel: 'error', entryPoints: { index: `${HERE}/page.ts` } })
  return dir
}

/**
 * The same application as a program of its own name, like a package: crashes are recorded only there. The helper for them is left
 * out, because Electron would register it for the user in the registry. Returns the program.
 */
export async function packApp(dir: string): Promise<string> {
  const from = dirname(electronPath), to = join(dir, 'program')
  await cp(from, to, { recursive: true, filter: file => !['electron.exe', 'electron_wer.dll', 'default_app.asar'].includes(basename(file)) })
  await cp(electronPath, join(to, 'UploadDuck.exe'))
  for (const part of ['dist', 'package.json']) await cp(join(dir, part), join(to, 'resources', 'app', part), { recursive: true })
  return join(to, 'UploadDuck.exe')
}

/** The programs that were ended hold their folders for a moment. */
export const removeApp = (dir: string): Promise<void> => vi.waitFor(() => rm(dir, { recursive: true, force: true }), { timeout: 15_000, interval: 500 })

/** Environment without the variables that turn Electron into Node, with a private data folder and invisible windows. */
export function environment(home: string): Record<string, string> {
  const { ELECTRON_RUN_AS_NODE: _, NODE_OPTIONS: _options, ...env } = process.env
  // The application makes a folder there as well.
  const temp = resolve('.tmp/electron-main/temp')
  mkdirSync(temp, { recursive: true })
  return { ...env as Record<string, string>, UPLOADDUCK_HOME: home, UPLOADDUCK_HIDDEN: '1', TEMP: temp, TMP: temp, TMPDIR: temp }
}

export async function launch(dir: string, home: string, args: string[] = []): Promise<ElectronApplication> {
  const app = await _electron.launch({ executablePath: electronPath, args: [dir, ...args], env: environment(home) })
  // Tests must not change the registry or start other programs.
  await app.evaluate(({ app: a, shell, dialog, webContents }) => {
    const quiet = (c: Electron.WebContents) => { c.startDrag = () => { throw new Error('No native drag in tests') } }
    webContents.getAllWebContents().forEach(quiet)
    a.on('web-contents-created', (_, c) => quiet(c))
    const calls: unknown[][] = []
    Object.assign(globalThis, { calls })
    const record = (name: string, result: unknown) => (...a: unknown[]) => { calls.push([name, ...a]); return result }
    a.setAsDefaultProtocolClient = record('setAsDefaultProtocolClient', true) as never
    a.removeAsDefaultProtocolClient = record('removeAsDefaultProtocolClient', true) as never
    shell.openExternal = record('openExternal', Promise.resolve()) as never
    shell.openPath = record('openPath', Promise.resolve('')) as never
    shell.trashItem = record('trashItem', Promise.resolve()) as never
    shell.showItemInFolder = record('showItemInFolder', undefined) as never
    dialog.showMessageBox = record('showMessageBox', Promise.resolve({ response: 0, checkboxChecked: false })) as never
    dialog.showOpenDialog = record('showOpenDialog', Promise.resolve({ canceled: false, filePaths: ['C:\\chosen.txt'] })) as never
  })
  return app
}
export const calls = (app: ElectronApplication): Promise<unknown[][]> => app.evaluate(() => (globalThis as unknown as { calls: unknown[][] }).calls)

/** Page of a window that has finished loading. */
export async function ready(page: Page): Promise<Page> {
  await page.waitForFunction(() => document.body.dataset.ready !== undefined)
  return page
}

/** Second start of the application while the first one runs. */
export async function startAgain(dir: string, home: string, args: string[]): Promise<void> {
  await promisify(execFile)(electronPath, [dir, ...args], { env: environment(home), timeout: 30_000 })
}

/** First page of an application started with `--remote-debugging-port=0`. */
export async function attach(home: string): Promise<{ browser: Browser; page: Page }> {
  // Chromium writes the port that it has chosen.
  const port = await vi.waitFor(async () => (await readFile(join(home, 'Chromium', 'DevToolsActivePort'), 'utf8')).split('\n')[0]!, { timeout: 20_000, interval: 100 })
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const page = await vi.waitFor(() => { const p = browser.contexts()[0]?.pages().find(x => x.url().startsWith('app://ui/')); if (!p) throw new Error('No window yet'); return p }, { timeout: 10_000, interval: 100 })
  await page.waitForFunction(() => window.duck !== undefined)
  return { browser, page }
}
