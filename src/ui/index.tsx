import { createRoot } from 'react-dom/client'
import { connectBridge } from '../preload/client.ts'
import type { WindowKind, WindowParams } from '../shared/api.ts'
import { setCatalogue } from '../shared/i18n.ts'
import './kit/kit.css'
import { BrowserWindow } from './windows/browser/index.tsx'
import { TransfersWindow } from './windows/transfers/index.tsx'
import { InfoWindow } from './windows/info/index.tsx'
import { PreferencesWindow } from './windows/preferences/index.tsx'
import { BookmarkWindow } from './windows/bookmark/index.tsx'
import { ActivityWindow } from './windows/activity/index.tsx'
import { AboutWindow } from './windows/about/index.tsx'
import { followScheme } from './windows/shared/scheme.ts'

const WINDOWS: Record<WindowKind, (props: { id: string; params: WindowParams }) => React.ReactNode> = {
  browser: BrowserWindow,
  transfers: TransfersWindow,
  info: InfoWindow,
  preferences: PreferencesWindow,
  bookmark: BookmarkWindow,
  activity: ActivityWindow,
  about: AboutWindow,
}

async function start() {
  // Without a preload script (screenshots, component work) an in-memory bridge takes over.
  if (window.duckNative) window.duck = connectBridge(window.duckNative)
  else if (__DEV__) window.duck = (await import('./dev/mock.ts')).createMockBridge()
  else {
    document.body.textContent = 'UploadDuck could not start: the connection to the main process is missing. Please reinstall the application.'
    return
  }
  const [{ kind, id, params }, info] = await Promise.all([window.duck.shell.call('window.params'), window.duck.shell.call('app.info')])
  const messages = (window as { duckMessages?: Record<string, string> }).duckMessages
  if (messages) setCatalogue(info.locale, messages)
  document.documentElement.dataset.platform = info.platform
  document.documentElement.lang = info.locale
  if (new Intl.Locale(info.locale).language === 'he') document.documentElement.dir = 'rtl'
  followScheme(window.duck.engine)
  const Window = WINDOWS[kind]
  createRoot(document.getElementById('root')!).render(<Window id={id} params={params} />)
}
void start()
