import { _electron, expect, test as base } from '@playwright/test'
import type { ElectronApplication, Page, TestInfo } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { APP, ROOT, SHOTS } from './folders.ts'
import { createProfile } from './profile.ts'
import type { Profile } from './profile.ts'
import { createServers, hasServers } from './servers.ts'
import type { Servers } from './servers.ts'

interface MessageBox { type?: string; message: string; detail?: string; buttons: string[]; response?: string }
/** Recorded by desktop.cjs in the main process. */
interface Desktop {
  choices: string[][]
  chosen: { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[] }[]
  messages: (MessageBox & { answer?: (button: string) => void })[]
  clipboard: string
  notifications: { title: string; body: string }[]
  requests: { action: string; args: unknown[] }[]
  relaunched?: { args?: string[]; execPath?: string }
}
declare global { var desktop: Desktop }

/** The running application. */
export interface Duck {
  readonly profile: Profile
  readonly app: ElectronApplication
  /** Starts the application and returns its first window. `args` follow the application folder, like files opened by the system. */
  start(...args: string[]): Promise<Page>
  /** The open window with this caption. */
  window(caption: RegExp): Promise<Page>
  /** Answers of the next file dialog. */
  choose(...paths: string[]): Promise<void>
  /** What reached the system instead of the desktop of the user. */
  desktop(): Promise<Omit<Desktop, 'messages'> & { messages: MessageBox[] }>
  /** Waits for a message box of the main process. */
  message(text: RegExp): Promise<MessageBox>
  answer(button: string): Promise<void>
  /** Process numbers of the engine. */
  engine(): Promise<number>
  /** Resolves when the application has ended. */
  exited(): Promise<void>
  quit(): Promise<void>
  /** Errors that this test provokes; all others fail it. */
  expected: RegExp[]
  /** Must not appear in log files, settings or bookmarks. */
  secrets: string[]
}

/** Reported by Chromium and Electron themselves. */
const NOISE = [/Autofill\./, /DevTools/i, /GPU|dxgi|gles|vulkan/i]

function createDuck(profile: Profile): Duck & { finish(failed: boolean): Promise<void> } {
  const problems: string[] = []
  let app: ElectronApplication | undefined
  let child: ChildProcess | undefined
  let ended: Promise<void> = Promise.resolve()
  const running = () => { if (!app) throw new Error('The application has not been started'); return app }
  function watch(page: Page): void {
    page.on('pageerror', e => problems.push(`Uncaught in a window: ${e.stack ?? e.message}`))
    page.on('console', m => { if (m.type() === 'error') problems.push(`Console of a window: ${m.text()}`) })
  }
  const caption = (page: Page) => page.locator('.k-caption-text').first().textContent({ timeout: 2000 }).catch(() => null)

  const duck: Duck = {
    profile, expected: [], secrets: [],
    get app() { return running() },
    async start(...args) {
      app = await _electron.launch({
        executablePath: createRequire(import.meta.url)('electron') as unknown as string, cwd: profile.home, env: profile.env,
        args: ['--force-device-scale-factor=1', '--lang=en', '-r', join(ROOT, 'test', 'e2e', 'support', 'desktop.cjs'), APP, ...args],
      })
      const started = child = app.process()
      ended = new Promise(done => { if (started.exitCode !== null) done(); else started.once('exit', () => done()) })
      app.on('window', watch)
      const page = await app.firstWindow()
      watch(page)
      await page.locator('.k-menubar').waitFor()
      return page
    },
    async window(text) {
      let found: Page | undefined
      await expect.poll(async () => {
        for (const page of running().windows()) if (!page.isClosed() && text.test(await caption(page) ?? '')) { found = page; return true }
        return false
      }, { message: `A window with the caption ${text}` }).toBe(true)
      return found!
    },
    choose: (...paths) => running().evaluate((_, files) => { globalThis.desktop.choices.push(files) }, paths),
    desktop: () => running().evaluate(() => JSON.parse(JSON.stringify(globalThis.desktop)) as Desktop),
    async message(text) {
      let found: MessageBox | undefined
      await expect.poll(async () => {
        found = (await duck.desktop()).messages.find(m => m.response === undefined && text.test(`${m.message}\n${m.detail ?? ''}`))
        return found !== undefined
      }, { message: `A message box with ${text}` }).toBe(true)
      return found!
    },
    answer: button => running().evaluate((_, label) => {
      const box = globalThis.desktop.messages.find(m => m.response === undefined && m.buttons.includes(label))
      if (!box) throw new Error(`No message box with the button ${label}`)
      box.answer!(label)
    }, button),
    engine: () => running().evaluate(({ app: electron }) => electron.getAppMetrics().find(m => m.name === 'UploadDuck Engine' || m.serviceName === 'UploadDuck Engine')?.pid ?? 0),
    exited: () => ended,
    async quit() {
      if (!app) return
      if (child!.exitCode !== null) { app = undefined; return }
      await app.evaluate(({ app: electron }) => { setImmediate(() => electron.quit()) }).catch(() => undefined)
      const timeout = Promise.withResolvers<'late'>()
      const timer = setTimeout(() => timeout.resolve('late'), 25_000)
      const late = await Promise.race([ended, timeout.promise])
      clearTimeout(timer)
      const question = late === 'late' ? (await duck.desktop().catch(() => undefined))?.messages.find(m => m.response === undefined)?.message : undefined
      app = undefined
      if (late !== 'late') return
      kill(child!.pid!)
      throw new Error(`The application did not quit. ${question ? `It asks: ${question}` : 'It asks nothing.'}`)
    },
  }
  async function finish(failed: boolean): Promise<void> {
    // A question may be open, so nothing is asked anymore.
    if (failed) { if (child?.exitCode === null) kill(child.pid!); return }
    await duck.quit()
    const logs = profile.logs()
    // Secrets are checked before the errors, which might quote them.
    for (const secret of duck.secrets) if (logs.includes(secret)) throw new Error('A password was written to a log file')
    const serious = logs.split(/\r?\n/).filter(l => /Uncaught exception|Unhandled rejection|Window failed to load|Preload script failed|Window process ended/.test(l))
    const left = [...problems, ...serious].filter(p => ![...NOISE, ...duck.expected].some(r => r.test(p)))
    expect(left, 'errors in windows and log files').toEqual([])
  }
  return Object.assign(duck, { finish })
}

export function kill(pid: number): void {
  if (process.platform === 'win32') spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  else try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
}

interface Fixtures { settings: Record<string, string>; duck: Duck; servers: Servers }
/** Tests get a new user profile, the application with it (`duck.start()`), and servers that end with the test. */
export const test = base.extend<Fixtures>({
  settings: [{}, { option: true }],
  duck: async ({ settings }, use, info) => {
    const profile = createProfile(info.title, settings)
    const duck = createDuck(profile)
    await use(duck)
    const failed = info.status !== info.expectedStatus
    if (failed) await keepEvidence(duck, info)
    await duck.finish(failed)
    // Programs that have just been ended still hold their folders for a moment.
    if (!failed) await expect(() => profile.remove()).toPass({ timeout: 20_000 })
  },
  servers: async ({ duck }, use, info) => {
    info.skip(!hasServers, '.venv-test with the packages of test/requirements.txt is missing')
    const servers = createServers(duck.profile)
    await use(servers)
    servers.close()
  },
})
export { expect }

/** Playwright's own screenshots wait for a frame, which a window that is never shown does not draw. */
async function picture(app: ElectronApplication, page: Page): Promise<Buffer> {
  const win = await app.browserWindow(page)
  return Buffer.from(await win.evaluate(async w => (await w.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG().toString('base64')), 'base64')
}

/** Pictures and texts of all windows, and the log files of a failed test. */
async function keepEvidence(duck: Duck, info: TestInfo): Promise<void> {
  let windows: Page[] = []
  try { windows = duck.app.windows() } catch { /* not started, or ended by the test */ }
  const texts: string[] = []
  for (const [n, page] of windows.entries()) {
    const image = await picture(duck.app, page).catch(() => undefined)
    if (image?.length) writeFileSync(info.outputPath(`window-${n + 1}.png`), image)
    texts.push(`---- window ${n + 1}`, await page.locator('body').innerText({ timeout: 2000 }).catch(e => String(e)))
  }
  writeFileSync(info.outputPath('windows.txt'), texts.join('\n'))
  writeFileSync(info.outputPath('logs.txt'), duck.profile.logs())
}

/** Picture of a window at 100% for the review by eye. */
export async function shot(duck: Duck, page: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  // The last changes have to be on the screen.
  await page.evaluate(() => new Promise(done => { requestAnimationFrame(() => requestAnimationFrame(done)) }))
  writeFileSync(join(SHOTS, `${name}.png`), await picture(duck.app, page))
}