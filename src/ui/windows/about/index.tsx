import { useEffect, useState } from 'react'
import type { ShellMethods, WindowParams } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { LINKS } from '../../../shared/links.ts'
import { Button, DialogHost, Icon, ListView, Tabs, TextBox, WindowFrame } from '../../kit/index.ts'
import type { Column } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import ownLicense from '../../../../LICENSE'
import licenses from './licenses.json' with { type: 'json' }
import './about.css'

type AppInfo = Awaited<ReturnType<ShellMethods['app.info']>>
interface Package { name: string; version: string; license: string; text: string }
const PACKAGES: Package[] = [
  { name: 'UploadDuck', version: __VERSION__, license: 'AGPL-3.0', text: ownLicense },
  ...licenses.packages.map(p => ({ ...p, text: licenses.texts[p.text]! })),
]
const TABS = ['about', 'credits', 'licenses', 'system'] as const
type TabId = (typeof TABS)[number]

function AboutTab() {
  return (
    <div className="about-text">
      <p>{t('File transfer client for servers and cloud storage: FTP, SFTP, WebDAV, SMB, Amazon S3, Google Cloud Storage, Azure, Backblaze B2, OpenStack Swift, Google Drive, Dropbox, OneDrive, Box and others.')}</p>
      <p>{t('UploadDuck is free software under the GNU Affero General Public License, version 3.')}</p>
      <p>{t('This program comes with no warranty of any kind.')}</p>
      <p><a href={LINKS.source} onClick={e => { e.preventDefault(); window.duck.shell.call('shell.openExternal', LINKS.source).catch(showError) }}>{LINKS.source}</a></p>
    </div>
  )
}

function CreditsTab() {
  return (
    <div className="about-text">
      <p>{t('UploadDuck is an independent program. It is neither affiliated with nor endorsed by iterate GmbH, the makers of Cyberduck, and contains no source code, icons or connection profiles of Cyberduck.')}</p>
      <p>{t('Its features and file formats for bookmarks and connection profiles follow the public documentation of Cyberduck, so that both programs can exchange them. Thanks to its authors for that documentation.')}</p>
      <p>{t('Encrypted vaults use the open format of Cryptomator by Skymatic GmbH.')}</p>
      <p>{t('Built with Electron, React and the open source packages listed under Licences. Names of products and services are trademarks of their owners.')}</p>
    </div>
  )
}

function LicensesTab() {
  const key = (p: Package) => `${p.name}@${p.version}`
  const [selected, setSelected] = useState(PACKAGES[0]!)
  const columns: Column<Package>[] = [
    { id: 'name', label: t('Package'), width: 200, render: p => p.name },
    { id: 'version', label: t('Version'), width: 70, render: p => p.version },
    { id: 'license', label: t('Licence'), width: 100, render: p => p.license },
  ]
  return (
    <div className="about-licenses">
      <ListView
        className="about-packages" rows={PACKAGES} rowKey={key} columns={columns} selection={new Set([key(selected)])}
        onSelectionChange={keys => { const next = PACKAGES.find(p => keys.has(key(p))); if (next) setSelected(next) }}
      />
      <TextBox className="about-license" value={selected.text} onChange={() => {}} readOnly multiline rows={9} width="100%" />
      <div>{t('The licences of Chromium and of the native parts of @napi-rs/keyring are stored in the program folder.')}</div>
    </div>
  )
}

function systemLines(info: AppInfo): [label: string, value: string][] {
  return [
    [t('Version:'), info.version], [t('Platform:'), info.platform], [t('Language:'), info.locale], ['Electron:', info.electron], ['Node.js:', info.node],
    [t('Application folder:'), info.supportFolder], [t('Log file:'), info.logFile],
  ]
}
function SystemTab({ info }: { info: AppInfo | undefined }) {
  if (!info) return null
  const lines = systemLines(info)
  const { shell } = window.duck
  return (
    <div className="about-system">
      <dl>{lines.map(([label, value]) => <div key={label}><dt>{label}</dt><dd title={value}>{value}</dd></div>)}</dl>
      <div className="about-row">
        <Button label={t('&Copy')} onClick={() => { shell.call('clipboard.writeText', lines.map(l => l.join(' ')).join('\n')).catch(showError) }} />
        <Button label={t('Open &Folder')} onClick={() => { shell.call('shell.openPath', info.supportFolder).catch(showError) }} />
      </div>
    </div>
  )
}

export function AboutWindow({ params }: { id: string; params: WindowParams }) {
  const [tab, setTab] = useState<TabId>(TABS.find(x => x === params.tab) ?? 'about')
  const [info, setInfo] = useState<AppInfo>()
  useEffect(() => {
    void window.duck.shell.call('window.setTitle', t('About UploadDuck'))
    window.duck.shell.call('app.info').then(setInfo, showError)
    return window.duck.shell.on('window.params', next => { const target = TABS.find(x => x === next.tab); if (target) setTab(target) })
  }, [])
  const close = () => { void window.duck.shell.call('window.control', 'close') }
  return (
    <WindowFrame caption={t('About UploadDuck')} icon="app" onClose={close} resizable={false} buttons={{ minimize: false, maximize: false, close: true }}>
      <div className="about-window" onKeyDown={e => { if (!e.defaultPrevented && e.key === 'Escape') close() }}>
        <div className="about-header">
          <Icon name="app" size={64} />
          <div>
            <h1>UploadDuck</h1>
            <div>{t('Version {0}', info?.version ?? '')}</div>
            <div>{t('Copyright © {0} The UploadDuck contributors', 2026)}</div>
          </div>
        </div>
        <Tabs className="about-tabs" value={tab} onChange={id => setTab(id as TabId)} tabs={[{ id: 'about', label: t('About') }, { id: 'credits', label: t('Credits') }, { id: 'licenses', label: t('Licences') }, { id: 'system', label: t('System') }]}>
          {tab === 'about' ? <AboutTab /> : tab === 'credits' ? <CreditsTab /> : tab === 'licenses' ? <LicensesTab /> : <SystemTab info={info} />}
        </Tabs>
        <div className="about-buttons"><Button label={t('OK')} default autoFocus onClick={close} /></div>
      </div>
      <DialogHost />
    </WindowFrame>
  )
}
