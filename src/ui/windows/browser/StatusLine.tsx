import { t, tn } from '../../../shared/i18n.ts'
import { Icon, ProgressBar, showMessageBox, StatusBar, visibleText } from '../../kit/index.ts'
import { formatSize } from '../shared/format.ts'
import { filterHosts } from './bookmark-list.ts'
import { useBookmarks, useController, useSession, useWindowState } from './context.ts'

export function StatusLine() {
  const { session, run } = useController()
  const { pane, hint, bookmarkFilter } = useWindowState()
  const { status, host, connection, busy, message, search } = useSession()
  const lists = useBookmarks()
  const working = busy || status === 'connecting'
  const idle = status === 'connected' ? t('Connected to {0}', host!.hostname) : t('Ready')

  let count = ''
  if (pane !== 'files') {
    const all = lists[pane].length, shown = filterHosts(lists[pane], bookmarkFilter, lists.descriptors).length
    count = shown === all ? tn(all, '1 entry', '{0} entries') : t('{0} of {1} entries', shown, all)
  } else if (status === 'connected') {
    const items = session.selected()
    const size = items.reduce((sum, i) => sum + (i.type === 'file' ? i.attributes.size ?? 0 : 0), 0)
    count = items.length ? tn(items.length, '1 selected', '{0} selected') + (size ? ` (${formatSize(size)})` : '') : search ? tn(search.results.length, '1 file found', '{0} files found') : tn(session.rows().length, '1 file', '{0} files')
  }
  const showSecurity = () => {
    if (!connection) return
    const { descriptor, secure } = connection
    void showMessageBox({
      caption: t('Security'), icon: secure ? 'info' : 'warning', buttons: [{ id: 'ok', label: t('OK'), default: true, cancel: true }],
      message: secure ? t('The connection to {0} is encrypted.', connection.host.hostname) : t('The connection to {0} is not encrypted. Passwords and files can be read by others on the network.', connection.host.hostname),
      detail: t('Protocol: {0}', descriptor.description),
    })
  }
  return <StatusBar panels={[
    { id: 'message', content: visibleText(hint ?? (message || idle)) },
    ...(working ? [{ id: 'activity', width: 92, content: <span className="ub-activity"><ProgressBar width={62} /><button type="button" className="ub-stop" tabIndex={-1} aria-label={t('Stop')} onClick={() => { void run('go.stop') }}><Icon name="stop" title={t('Stop')} /></button></span> }] : []),
    { id: 'count', width: 170, content: count },
    { id: 'secure', width: 40, content: connection && <Icon name={connection.secure ? 'lock' : 'unlock'} title={connection.secure ? t('Encrypted connection') : t('Connection is not encrypted')} />, ...(connection && { onClick: showSecurity }) },
  ]} />
}
