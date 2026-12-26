// Loaded into the main process before the application. Replaces what would reach the desktop of the user: visible windows, native
// dialogs, the clipboard, notifications, other programs, and registrations. Everything else is the real application.
const { app, BrowserWindow, clipboard, dialog, Notification, shell } = require('electron')
const { mkdir, rename } = require('node:fs/promises')
const { homedir, tmpdir } = require('node:os')
const { basename, join } = require('node:path')

// Downloads, SSH host keys and temporary files follow these folders.
for (const folder of [homedir(), tmpdir(), process.env.UPLOADDUCK_HOME ?? '']) {
  if (process.env.UPLOADDUCK_E2E_FOLDER && folder.startsWith(process.env.UPLOADDUCK_E2E_FOLDER)) continue
  console.error(`The application would use ${folder || 'the profile of the user'}`)
  process.exit(1)
}

/** Read and driven by the tests through `app.evaluate`. */
const desktop = globalThis.desktop = {
  /** Answers of the next file dialogs; a dialog without an answer is canceled. */
  choices: [],
  /** File dialogs that were opened, with their options. */
  chosen: [],
  /** Message boxes. An unanswered one has no `response`. */
  messages: [],
  clipboard: '',
  notifications: [],
  /** Links, files and folders given to other programs, and registrations with the system. */
  requests: [],
  relaunched: undefined,
}
const record = (action, result) => (...args) => { desktop.requests.push({ action, args }); return result }

// ---- windows: never shown, but they take the focus from each other like visible ones
const order = []
const { prototype } = BrowserWindow
const minimized = new WeakSet(), maximized = new WeakMap()
function focus(win) {
  if (win.isDestroyed()) return
  const [before] = order
  if (before === win) return
  if (order.includes(win)) order.splice(order.indexOf(win), 1)
  order.unshift(win)
  before?.emit('blur')
  win.emit('focus')
}
Object.assign(prototype, {
  show() { minimized.delete(this); focus(this) },
  showInactive() {},
  focus() { focus(this) },
  isFocused() { return order[0] === this && !minimized.has(this) },
  isVisible() { return order.includes(this) },
  moveTop() {},
  minimize() { minimized.add(this); this.emit('blur') },
  isMinimized() { return minimized.has(this) },
  restore() { minimized.delete(this); focus(this) },
  maximize() { if (maximized.has(this)) return; maximized.set(this, this.getBounds()); this.emit('maximize') },
  isMaximized() { return maximized.has(this) },
  unmaximize() { if (maximized.delete(this)) this.emit('unmaximize') },
  flashFrame() {}, setProgressBar() {}, setOverlayIcon() {},
})
BrowserWindow.getFocusedWindow = () => order.find(w => w.isFocused()) ?? null
app.on('browser-window-created', (_, win) => {
  win.on('closed', () => {
    const first = order[0] === win
    if (order.includes(win)) order.splice(order.indexOf(win), 1)
    if (first) order[0]?.emit('focus')
  })
})
app.on('web-contents-created', (_, contents) => { contents.startDrag = record('startDrag') })

// ---- dialogs
const options = args => args.at(-1)
dialog.showOpenDialog = async (...args) => {
  desktop.chosen.push(options(args))
  const filePaths = desktop.choices.shift()
  return { canceled: !filePaths, filePaths: filePaths ?? [] }
}
dialog.showSaveDialog = async (...args) => {
  desktop.chosen.push(options(args))
  const [filePath = ''] = desktop.choices.shift() ?? []
  return { canceled: !filePath, filePath }
}
dialog.showMessageBox = (...args) => new Promise(resolve => {
  const { type, message, detail, buttons = [] } = options(args)
  const entry = { type, message, detail, buttons }
  desktop.messages.push(entry)
  Object.defineProperty(entry, 'answer', { value: button => { entry.response = button; resolve({ response: buttons.indexOf(button), checkboxChecked: false }) } })
})
dialog.showErrorBox = (title, content) => { desktop.messages.push({ type: 'error', message: title, detail: content, buttons: [] }) }

// ---- other programs and the system
clipboard.writeText = async text => { desktop.clipboard = text }
clipboard.readText = async () => desktop.clipboard
clipboard.read = async () => []
clipboard.write = async () => {}
shell.openExternal = async url => { desktop.requests.push({ action: 'openExternal', args: [url] }) }
shell.openPath = async path => { desktop.requests.push({ action: 'openPath', args: [path] }); return '' }
shell.showItemInFolder = record('showItemInFolder')
// The trash of the test is a folder of its profile.
shell.trashItem = async path => {
  const trash = join(process.env.UPLOADDUCK_E2E_FOLDER, 'trash')
  if (!path.startsWith(process.env.UPLOADDUCK_E2E_FOLDER)) throw new Error(`Not a file of the test: ${path}`)
  await mkdir(trash, { recursive: true })
  await rename(path, join(trash, basename(path)))
}
Notification.prototype.show = function show() { desktop.notifications.push({ title: this.title, body: this.body }) }
app.isDefaultProtocolClient = () => false
app.setAsDefaultProtocolClient = record('setAsDefaultProtocolClient', true)
app.removeAsDefaultProtocolClient = record('removeAsDefaultProtocolClient', true)
app.setUserTasks = record('setUserTasks', true)
app.setLoginItemSettings = record('setLoginItemSettings')
app.relaunch = settings => { desktop.relaunched = settings ?? {} }
