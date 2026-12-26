import { useState } from 'react'
import type { RemoteItem } from '../../../core/contracts/index.ts'
import { refOf } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, ListView, showMessageBox } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { formatDate, formatSize, itemIcon } from '../shared/format.ts'
import { Unsupported, type TabProps } from './controls.tsx'

const keyOf = (v: RemoteItem) => `${v.path}\n${v.versionId ?? v.fileId ?? ''}`

export function VersionsTab({ browser, data, info }: TabProps) {
  const { engine, shell } = window.duck
  const versions = data.versions
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  const [opening, setOpening] = useState(false)
  if (!versions) return <Unsupported />
  const selected = versions.items.filter(v => selection.has(keyOf(v)))
  const single = selected.length === 1 && !selected[0]!.attributes.deleteMarker ? selected[0] : undefined

  async function open(version: RemoteItem) {
    setOpening(true)
    try { await shell.call('shell.openPath', await engine.call('files.preview', browser.id, refOf(version))) } catch (e) { void showError(e) } finally { setOpening(false) }
  }
  async function remove() {
    const { button } = await showMessageBox({
      caption: t('Delete'), icon: 'warning', message: selected.length === 1 ? t('Do you want to delete the selected version permanently?') : t('Do you want to delete the {0} selected versions permanently?', selected.length),
      detail: t('This cannot be undone.'), buttons: [{ id: 'delete', label: t('&Delete') }, { id: 'cancel', label: t('Cancel'), default: true, cancel: true }],
    })
    if (button === 'delete') await info.run(() => engine.call('files.delete', browser.id, selected.map(refOf)))
  }
  return (
    <div className="ud-stack">
      <ListView<RemoteItem> multiple style={{ height: 230 }} rows={versions.items} rowKey={keyOf} emptyText={t('No previous versions')} selection={selection} onSelectionChange={setSelection}
        icon={v => v.attributes.deleteMarker ? { name: 'delete' } : { name: itemIcon(v).name, badge: 'version' }} onActivate={v => { if (!v.attributes.deleteMarker) void open(v) }}
        columns={[
          { id: 'modified', label: t('Modified'), width: 150, render: v => formatDate(v.attributes.modified) },
          { id: 'size', label: t('Size'), width: 80, align: 'right', render: v => v.attributes.deleteMarker ? t('Deleted') : formatSize(v.attributes.size) },
          { id: 'version', label: t('Version'), width: 140, render: v => v.versionId ?? v.attributes.revision ?? v.name },
        ]} />
      <div className="ud-row">
        <Button label={t('Re&vert')} disabled={!versions.revert || !single || info.busy} onClick={() => { if (single) void info.run(() => engine.call('files.revert', browser.id, refOf(single))) }} />
        <Button label={t('&Open')} disabled={!single || opening} onClick={() => { if (single) void open(single) }} />
        <Button label={t('&Delete')} disabled={!versions.delete || !selected.length || info.busy} onClick={() => void remove()} />
      </div>
    </div>
  )
}
