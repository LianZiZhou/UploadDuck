import { useEffect, useMemo, useRef, useState } from 'react'
import type { WindowParams } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { DialogHost, editCommand, MenuBar, Separator, Splitter, WindowFrame } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { PromptHost } from '../shared/prompts.tsx'
import { BookmarksView } from './BookmarksView.tsx'
import { BrowserToolbar } from './BrowserToolbar.tsx'
import { createClipboard } from './clipboard.ts'
import { ControllerContext, useController, usePrefs, useSession, useWindowState } from './context.ts'
import { createController } from './controller.ts'
import type { Controller, Page } from './controller.ts'
import { FilesView } from './FilesView.tsx'
import { handleKey } from './keys.ts'
import { LogDrawer } from './LogDrawer.tsx'
import { menuBar } from './menus.ts'
import { NavigationBar } from './NavigationBar.tsx'
import { createPageUi } from './page-ui.tsx'
import { loadPrefs } from './prefs.ts'
import { StatusLine } from './StatusLine.tsx'
import { createWindowList } from './windows.ts'
import type { WindowList } from './windows.ts'
import './browser.css'

const TEXT_TYPES = new Set(['text', 'password', 'search', 'url', 'number'])
const page: Page = {
  textFocused() {
    const e = document.activeElement
    if (e instanceof HTMLTextAreaElement || (e instanceof HTMLInputElement && TEXT_TYPES.has(e.type))) return true
    // Text marked in the log can be copied.
    return !!e?.closest('.ub-log')
  },
  edit(action) { if (document.activeElement?.closest('.ub-log')) document.execCommand(action); else void editCommand(action) },
}

async function open(id: string, params: WindowParams, windows: WindowList): Promise<Controller> {
  const { duck } = window
  const prefs = await loadPrefs(duck.engine, e => void showError(e))
  const info = await duck.shell.call('app.info')
  const ui = createPageUi(() => prefs.bool('connection.login.keychain') ? prefs.bool('cryptomator.vault.keychain') : undefined)
  return createController({ id, params, duck, prefs, ui, info, page, clipboard: createClipboard(), activateWindow: windows.activate })
}

export function BrowserWindow({ id, params }: { id: string; params: WindowParams }) {
  const windows = useRef<WindowList>(undefined)
  const [controller, setController] = useState<Controller>()
  useEffect(() => {
    let closed = false
    let opened: Controller | undefined
    const list = windows.current = createWindowList(id, () => { void window.duck.shell.call('window.control', 'focus') })
    open(id, params, list).then(c => {
      if (closed) { c.dispose(); return }
      opened = c
      setController(c)
      void c.start()
    }, e => void showError(e))
    const onUnload = () => list.close()
    window.addEventListener('pagehide', onUnload)
    return () => { closed = true; opened?.dispose(); window.removeEventListener('pagehide', onUnload); list.close() }
  }, [])
  if (!controller) return <WindowFrame caption="UploadDuck" icon="app"><div className="ub-main" /><DialogHost /></WindowFrame>
  return <ControllerContext value={controller}><Browser windows={windows.current!} /></ControllerContext>
}

function Browser({ windows }: { windows: WindowList }) {
  const controller = useController()
  const { pane, logOpen } = useWindowState()
  const { status, host } = useSession()
  const prefs = usePrefs()
  const source = useMemo(() => ({ controller, windows: () => windows.store.get().windows }), [controller, windows])
  const menus = useMemo(() => menuBar(source), [source])
  const caption = status === 'idle' || !host ? 'UploadDuck' : `${controller.bookmarks.title(host)} - UploadDuck`
  useEffect(() => windows.setTitle(status === 'idle' || !host ? t('Not Connected') : controller.bookmarks.title(host)), [status, host, windows])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (!e.isComposing) handleKey(e, controller, page.textFocused()) }
    const onUnload = (e: BeforeUnloadEvent) => { if (!controller.beforeClose()) e.preventDefault() }
    // A file dropped beside the list would otherwise replace the page.
    const ignore = (e: DragEvent) => { if (!e.defaultPrevented) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'none' } }
    window.addEventListener('keydown', onKey)
    window.addEventListener('beforeunload', onUnload)
    window.addEventListener('dragover', ignore)
    window.addEventListener('drop', ignore)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', onUnload); window.removeEventListener('dragover', ignore); window.removeEventListener('drop', ignore) }
  }, [controller])
  const main = <div className="ub-main">{pane === 'files' ? <FilesView source={source} /> : <BookmarksView pane={pane} source={source} />}</div>
  return (
    <WindowFrame caption={caption} icon="app" menu={<MenuBar menus={menus} />}>
      <Separator className="ub-line" />
      {prefs['browser.toolbar.visible'] === 'true' && <><BrowserToolbar source={source} /><Separator className="ub-line" /></>}
      <NavigationBar source={source} />
      {logOpen ? <LogSplitter first={main} /> : main}
      <StatusLine />
      <DialogHost />
      <PromptHost browserId={controller.id} />
    </WindowFrame>
  )
}

function LogSplitter({ first }: { first: React.ReactNode }) {
  const { prefs } = useController()
  const [size, setSize] = useState(prefs.number('browser.logdrawer.size') || 140)
  // Dragging reports every step; only the final size is worth storing.
  useEffect(() => { const timer = setTimeout(() => prefs.set('browser.logdrawer.size', String(size)), 400); return () => clearTimeout(timer) }, [size, prefs])
  return <Splitter direction="vertical" size={size} min={50} onResize={setSize} first={first} second={<LogDrawer />} />
}
