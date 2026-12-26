import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ActivityInfo, WindowParams } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, DialogHost, Icon, ListView, ProgressBar, StatusBar, WindowFrame, showContextMenu, visibleText } from '../../kit/index.ts'
import type { Column } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { formatNumber } from '../shared/format.ts'
import { createActivityStore } from './store.ts'
import './activity.css'

const cancel = (list: ActivityInfo[]) => { Promise.all(list.map(a => window.duck.engine.call('activities.cancel', a.id))).catch(showError) }

function ActivityRow({ activity }: { activity: ActivityInfo }) {
  const running = activity.state === 'running'
  return (
    <div className="activity-row" data-state={activity.state}>
      <Icon name="activity" size={32} {...(!running && { badge: 'waiting' })} />
      <div className="activity-text">
        <div className="activity-title" title={visibleText(activity.title)}>{visibleText(t(activity.title))}</div>
        <div className="activity-status">{activity.status ? visibleText(t(activity.status)) : running ? t('Running') : t('Waiting...')}</div>
      </div>
      <div className="activity-progress">{running && <ProgressBar width="100%" />}</div>
      <Button label={t('Stop')} icon="stop" title={t('Stop this task')} onClick={() => cancel([activity])} />
    </div>
  )
}
const COLUMNS: Column<ActivityInfo>[] = [{ id: 'activity', label: '', width: 320, render: a => <ActivityRow activity={a} /> }]

export function ActivityWindow(_: { id: string; params: WindowParams }) {
  const [store] = useState(() => createActivityStore(window.duck.engine, 150, showError))
  useEffect(() => () => store.close(), [store])
  const activities = useSyncExternalStore(store.subscribe, store.list)
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  const selected = activities.filter(a => selection.has(a.id))
  const running = activities.filter(a => a.state === 'running').length
  useEffect(() => { void window.duck.shell.call('window.setTitle', t('Activity')) }, [])
  const close = () => { void window.duck.shell.call('window.control', 'close') }

  return (
    <WindowFrame caption={t('Activity')} icon="activity" onClose={close}>
      <div className="activity-window" onKeyDown={e => { if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && ['w', '0'].includes(e.key.toLowerCase())) close() }}>
        <ListView
          className="activity-list" rows={activities} rowKey={a => a.id} columns={COLUMNS} headerHidden rowHeight={44} multiple autoFocus
          selection={selection} onSelectionChange={setSelection}
          onKeyDown={e => { if (e.key === 'Delete' && selected.length) { e.preventDefault(); cancel(selected) } }}
          onContextMenu={(e, row) => {
            e.preventDefault()
            const targets = row && !selection.has(row.id) ? [row] : selected
            void showContextMenu(e, [
              { label: t('&Stop'), icon: 'stop', shortcut: t('Del'), disabled: !targets.length, onClick: () => cancel(targets) },
              { label: t('Stop &All'), disabled: !activities.length, onClick: () => cancel(activities) },
            ])
          }}
          emptyText={t('No background tasks are running.')}
        />
        <div className="activity-buttons">
          <Button label={t('Stop &All')} disabled={!activities.length} onClick={() => cancel(activities)} />
        </div>
      </div>
      <StatusBar grip panels={[
        { id: 'running', content: t('{0} running', formatNumber(running)) },
        { id: 'waiting', width: 120, content: t('{0} waiting', formatNumber(activities.length - running)) },
      ]} />
      <DialogHost />
    </WindowFrame>
  )
}
