const { app, BrowserWindow } = require('electron')
const say = (...a) => process.stdout.write('@@ ' + a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ') + '\n')
const wait = ms => new Promise(r => setTimeout(r, ms))
app.on('window-all-closed', () => {})
app.whenReady().then(async () => {
  for (const how of ['direct', 'immediate', 'later', 'loadURL']) for (const show of [false, true]) {
    const w = new BrowserWindow({ show, webPreferences: { sandbox: true } }), c = w.webContents, from = Date.now()
    await w.loadURL('data:text/html,<title>page</title><body>x')
    for (const e of ['render-process-gone', 'did-start-loading', 'did-navigate', 'did-finish-load', 'did-fail-load', 'dom-ready']) c.on(e, (_, d) => say(how, show, e, Date.now() - from, d && d.reason ? d : ''))
    c.on('render-process-gone', () => { const url = c.getURL(); if (how === 'direct') c.reload(); else if (how === 'immediate') setImmediate(() => c.reload()); else if (how === 'later') setTimeout(() => c.reload(), 200); else void c.loadURL(url) })
    c.forcefullyCrashRenderer()
    await wait(1500)
    say(how, show, 'result', await Promise.race([c.executeJavaScript('document.title'), wait(1000).then(() => 'NO ANSWER')]), 'crashed', c.isCrashed(), 'loading', c.isLoading())
    w.destroy()
  }
  app.exit(0)
})
