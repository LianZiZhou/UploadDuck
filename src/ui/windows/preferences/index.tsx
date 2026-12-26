import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { WindowParams } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, DialogHost, Icon, ListView, WindowFrame, showMessageBox } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { AdvancedPage } from './pages/Advanced.tsx'
import { BrowserPage } from './pages/Browser.tsx'
import { CryptomatorPage } from './pages/Cryptomator.tsx'
import { EditorPage } from './pages/Editor.tsx'
import { GeneralPage } from './pages/General.tsx'
import { BandwidthPage, ConnectionPage } from './pages/Network.tsx'
import { OAuthPage } from './pages/OAuth.tsx'
import { ProfilesPage } from './pages/Profiles.tsx'
import { FtpPage, GoogleStoragePage, S3Page, SftpPage } from './pages/Protocols.tsx'
import { LanguagePage, UpdatePage } from './pages/System.tsx'
import { TransfersPage } from './pages/Transfers.tsx'
import { PrefContext, useLoadedPrefs } from './store.ts'
import './preferences.css'

/** `fill`: the page has a list that uses the whole height instead of scrolling. */
interface Page { id: string; label: string; icon?: string; fill?: boolean; render: (tab?: string) => ReactNode }
const PAGES: Page[] = [
  { id: 'general', label: 'General', render: () => <GeneralPage /> },
  { id: 'browser', label: 'Browser', render: () => <BrowserPage /> },
  { id: 'transfers', label: 'Transfers', fill: true, render: tab => <TransfersPage {...(tab !== undefined && { tab })} /> },
  { id: 'editor', label: 'Editor', render: () => <EditorPage /> },
  { id: 'ftp', label: 'FTP', render: () => <FtpPage /> },
  { id: 'sftp', label: 'SFTP', render: () => <SftpPage /> },
  { id: 's3', label: 'S3', render: () => <S3Page /> },
  { id: 'googlestorage', label: 'Google Cloud Storage', render: () => <GoogleStoragePage /> },
  { id: 'bandwidth', label: 'Bandwidth', render: () => <BandwidthPage /> },
  { id: 'connection', label: 'Connection', render: () => <ConnectionPage /> },
  { id: 'cryptomator', label: 'Cryptomator', render: () => <CryptomatorPage /> },
  { id: 'profiles', label: 'Profiles', fill: true, render: () => <ProfilesPage /> },
  { id: 'oauth', label: 'OAuth Clients', fill: true, render: () => <OAuthPage /> },
  { id: 'language', label: 'Language', render: () => <LanguagePage /> },
  { id: 'update', label: 'Update', render: () => <UpdatePage /> },
  { id: 'advanced', label: 'Advanced', fill: true, render: () => <AdvancedPage /> },
]
export const PAGE_IDS = PAGES.map(p => p.id)

/** `params.tab` is a page, optionally with one of its tabs: `transfers/filter`. */
export function PreferencesWindow({ params }: { id: string; params: WindowParams }) {
  const [initial, tab] = (params.tab ?? '').split('/')
  const store = useLoadedPrefs(showError)
  const [id, setId] = useState(PAGE_IDS.includes(initial!) ? initial! : 'general')
  const page = PAGES.find(p => p.id === id)!
  useEffect(() => { void window.duck.shell.call('window.setTitle', t('Preferences')) }, [])
  useEffect(() => window.duck.shell.on('window.params', next => {
    const target = next.tab?.split('/')[0]
    if (target && PAGE_IDS.includes(target)) setId(target)
  }), [])

  // Closed by the system, for example with Alt+F4 or when the application quits.
  useEffect(() => {
    if (!store) return
    addEventListener('pagehide', store.flush)
    return () => removeEventListener('pagehide', store.flush)
  }, [store])

  const close = () => {
    store?.flush()
    void window.duck.shell.call('window.control', 'close')
  }
  const restore = async () => {
    const { button } = await showMessageBox({
      caption: t('Restore Defaults'), message: t('Reset all options shown on the page {0} to their defaults?', t(page.label)), icon: 'question',
      buttons: [{ id: 'reset', label: t('&Reset'), default: true }, { id: 'cancel', label: t('Cancel'), cancel: true }],
    })
    if (button === 'reset') store!.reset(store!.bound())
  }
  // Read during rendering: the store re-renders this window on every change.
  const changed = store?.bound().some(k => store.modified(k)) ?? false
  return (
    <WindowFrame caption={t('Preferences')} icon="preferences" onClose={close} buttons={{ minimize: true, maximize: false, close: true }}>
      <div className="pref-window" onKeyDown={e => { if (!e.defaultPrevented && (e.key === 'Escape' || (e.key.toLowerCase() === 'w' && (e.ctrlKey || e.metaKey)))) close() }}>
        <ListView
          className="pref-pages" rows={PAGES} rowKey={p => p.id} headerHidden rowHeight={24} autoFocus={id !== 'profiles' && id !== 'advanced'}
          columns={[{ id: 'page', label: '', width: 140, render: p => t(p.label) }]} icon={p => ({ name: p.id })}
          selection={new Set([id])} onSelectionChange={keys => { const [next] = keys; if (next) setId(next) }}
        />
        <div className="pref-content">
          <div className="pref-title"><Icon name={id} size={32} /><h1>{t(page.label)}</h1></div>
          {store && <PrefContext.Provider value={store}><div key={id} className={page.fill ? 'pref-body pref-fill' : 'pref-body'}>{page.fill ? page.render(tab) : <div className="pref-page">{page.render()}</div>}</div></PrefContext.Provider>}
        </div>
        <div className="pref-buttons">
          <Button label={t('Restore &Defaults')} disabled={!changed || id === 'advanced'} onClick={() => { void restore() }} />
          <Button label={t('Close')} default onClick={close} />
        </div>
      </div>
      <DialogHost />
    </WindowFrame>
  )
}
