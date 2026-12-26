// Screenshot of one UI window with mock data, no engine needed.
// npx electron scripts/ui-shot.mjs --kind browser --out .tmp/browser.png [--size 900x600] [--params '{...}'] [--run file.js] [--wait 300] [--ui .tmp/me/ui]
// --run evaluates a script in the page before the capture; its (awaited) result is printed as JSON.
import { app, BrowserWindow } from 'electron'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i < 0 ? fallback : args[i + 1] }
const [width, height] = opt('size', '900x600').split('x').map(Number)
app.disableHardwareAcceleration()
// Never the folder of the user.
app.setPath('userData', resolve(opt('profile', '.tmp/shot-profile')))
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width, height, useContentSize: true, show: false, frame: false, webPreferences: { offscreen: true, contextIsolation: false } })
  win.webContents.on('console-message', e => process.stderr.write(`[${e.level}] ${e.message}\n`))
  const url = pathToFileURL(resolve(opt('ui', 'dist/ui'), 'index.html'))
  url.searchParams.set('kind', opt('kind', 'browser'))
  if (opt('params')) url.searchParams.set('params', opt('params'))
  await win.loadURL(url.href)
  await new Promise(r => setTimeout(r, Number(opt('wait', '400'))))
  let failed = false
  if (opt('run')) {
    try { process.stdout.write(JSON.stringify(await win.webContents.executeJavaScript(await readFile(opt('run'), 'utf8'), true)) + '\n') } catch (e) { failed = true; process.stderr.write(String(e) + '\n') }
    await new Promise(r => setTimeout(r, 200))
  }
  const out = opt('out', '.tmp/shot.png')
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, (await win.webContents.capturePage()).toPNG())
  app.exit(failed ? 1 : 0)
})
