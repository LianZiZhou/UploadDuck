import { useEffect, useState, type ComponentType } from 'react'
import type { PathRef } from '../../../core/contracts/index.ts'
import { basename } from '../../../core/util/paths.ts'
import type { BrowserState, InfoTab, WindowParams } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, DialogHost, ProgressBar, StatusBar, Tabs, WindowFrame } from '../../kit/index.ts'
import { errorText } from '../shared/errors.ts'
import { formatNumber } from '../shared/format.ts'
import { AclTab } from './AclTab.tsx'
import { CdnTab } from './CdnTab.tsx'
import type { TabProps } from './controls.tsx'
import { GeneralTab } from './GeneralTab.tsx'
import { MetadataTab } from './MetadataTab.tsx'
import { supportedTabs } from './model.ts'
import { PermissionsTab } from './PermissionsTab.tsx'
import { StorageTab } from './StorageTab.tsx'
import { selectionKey, useInfo } from './useInfo.ts'
import { VersionsTab } from './VersionsTab.tsx'

const TABS: Record<InfoTab, { label: string; content: ComponentType<TabProps> }> = {
  general: { label: 'General', content: GeneralTab },
  permissions: { label: 'Permissions', content: PermissionsTab },
  acl: { label: 'ACL', content: AclTab },
  metadata: { label: 'Metadata', content: MetadataTab },
  versions: { label: 'Versions', content: VersionsTab },
  s3: { label: 'Storage', content: StorageTab },
  cdn: { label: 'Distribution (CDN)', content: CdnTab },
}

/** Properties of the files selected in a browser window. Follows the selection through `window.params`. */
export function InfoWindow({ params }: { id: string; params: WindowParams }) {
  const { engine, shell } = window.duck
  const [browserId, setBrowserId] = useState(params.browserId)
  const [items, setItems] = useState<PathRef[]>(params.items ?? [])
  const [wanted, setWanted] = useState((params.tab ?? 'general') as InfoTab)
  const [browser, setBrowser] = useState<BrowserState>()
  useEffect(() => shell.on('window.params', p => {
    if (p.browserId) setBrowserId(p.browserId)
    if (p.items) setItems(p.items)
    if (p.tab) setWanted(p.tab as InfoTab)
  }), [])
  useEffect(() => {
    setBrowser(undefined)
    if (browserId === undefined) return
    let stale = false
    engine.call('browser.state', browserId).then(s => { if (!stale) setBrowser(s) }, () => {})
    const off = [
      engine.on('browser.state', s => { if (s.id === browserId) setBrowser(s) }),
      engine.on('browser.closed', e => { if (e.browser === browserId) setBrowser(undefined) }),
    ]
    return () => { stale = true; off.forEach(f => f()) }
  }, [browserId])

  const tabs = browser ? supportedTabs(browser, items) : []
  // The chosen tab comes back as soon as a selection supports it again.
  const tab = tabs.includes(wanted) ? wanted : 'general'
  const info = useInfo(browser?.id, items, tab)
  const name = items.length === 1 ? basename(items[0]!.path) : t('{0} items', formatNumber(items.length))
  const caption = items.length ? t('Info - {0}', name) : t('Info')
  useEffect(() => {
    const refresh = (e: KeyboardEvent) => { if (e.key === 'F5' || (e.key.toLowerCase() === 'r' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); info.reload() } }
    window.addEventListener('keydown', refresh)
    return () => window.removeEventListener('keydown', refresh)
  })

  const Content = TABS[tab].content
  const status = !browser ? t('Not connected') : info.busy ? t('Saving changes...') : info.loading ? t('Loading...') : t('Ready')
  return (
    <WindowFrame caption={caption} icon="info" buttons={{ minimize: false, maximize: false }} onClose={() => { shell.call('window.control', 'close').catch(() => {}) }}>
      <div style={{ flex: '1 1 0', minHeight: 0, height: '100%', display: 'flex', flexDirection: 'column' }}>
        <div style={{ flex: '1 1 0', minHeight: 0, padding: 8, display: 'flex', flexDirection: 'column' }}>
          {browser && tabs.length > 0 ? (
            <Tabs value={tab} tabs={tabs.map(id => ({ id, label: id === 's3' ? browser.descriptor.name : t(TABS[id].label) }))} onChange={id => setWanted(id as InfoTab)} style={{ flex: '1 1 0', minHeight: 0 }}>
              {info.data ? <Content key={`${tab}\n${selectionKey(items)}`} browser={browser} items={items} data={info.data} info={info} onItems={renamed => setItems(now => selectionKey(now) === selectionKey(items) ? renamed : now)} />
                : info.error !== undefined ? <Failure error={info.error} onRetry={info.reload} /> : null}
            </Tabs>
          ) : <div className="ud-text" style={{ margin: 'auto' }}>{browser ? t('No files selected') : t('Not connected')}</div>}
        </div>
        <StatusBar panels={[{ id: 'status', content: status }, { id: 'progress', width: 110, content: info.busy || info.loading ? <ProgressBar width="100%" /> : null }]} />
      </div>
      <DialogHost />
    </WindowFrame>
  )
}

function Failure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { title, message, detail } = errorText(error)
  return (
    <div className="ud-stack" role="alert">
      <div className="ud-heading">{title}</div>
      <div className="ud-text">{detail ? `${message}\n${detail}` : message}</div>
      <div className="ud-row"><Button label={t('&Try Again')} onClick={onRetry} /></div>
    </div>
  )
}
