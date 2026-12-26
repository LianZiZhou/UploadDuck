import { useEffect, useState } from 'react'
import type { FocusEvent } from 'react'
import { isFolder } from '../../../core/util/paths.ts'
import { DEFAULTS } from '../../../shared/defaults.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, ComboBox, Field, ListView, TextBox } from '../../kit/index.ts'
import { LABEL, showButtonMenu, Unsupported, type TabProps } from './controls.tsx'
import { defaultHeaderValue, toMetadata, toRows, type MetadataRow } from './model.ts'
import { useEntries } from './useInfo.ts'

interface Row extends MetadataRow { index: number }

export function MetadataTab({ browser, items: refs, data, info }: TabProps) {
  const metadata = data.metadata
  const list = useEntries<MetadataRow>(toRows(metadata?.value ?? {}), info.epoch, r => r.name.toLowerCase())
  const [cacheSeconds, setCacheSeconds] = useState(Number(DEFAULTS['s3.cache.seconds']))
  useEffect(() => { window.duck.engine.call('prefs.all').then(prefs => { const n = Number(browser.host.custom?.['s3.cache.seconds'] ?? prefs['s3.cache.seconds']); if (n >= 0) setCacheSeconds(n) }, () => {}) }, [])
  if (!metadata) return <Unsupported />
  const { entries: rows, entry: row, draft, position } = list
  const unused = metadata.suggestions.filter(s => !rows.some(r => r.name.toLowerCase() === s.toLowerCase()))

  const send = (next: MetadataRow[], recursive = false) => void info.run(() => window.duck.engine.call('info.setMetadata', browser.id, refs, toMetadata(next), recursive))
  const commit = () => { if (draft?.name.trim()) send(list.apply({ ...draft, name: draft.name.trim() })) }
  // A header needs its name and its value: moving from one box to the other does not send half of it.
  const onBlur = (e: FocusEvent) => { if (!e.currentTarget.contains(e.relatedTarget)) commit() }
  const add = (name: string) => {
    const value = defaultHeaderValue(name, cacheSeconds)
    if (name && value) send(list.add({ name, value })); else list.start({ name, value })
  }
  const remove = () => { const next = list.remove(); if (next) send(next) }
  return (
    <div className="ud-stack">
      <ListView<Row> style={{ height: 170 }} rows={rows.map((r, index) => ({ ...r, index }))} rowKey={r => String(r.index)} emptyText={t('No metadata')}
        columns={[{ id: 'name', label: t('Name'), width: 150, render: r => r.name || t('(New)') }, { id: 'value', label: t('Value'), width: 220, render: r => r.value }]}
        selection={new Set(row ? [String(position)] : [])} onSelectionChange={keys => { const [key] = keys; list.select(key === undefined ? -1 : Number(key)) }}
        onKeyDown={e => { if (e.key === 'Delete' && row) remove() }} />
      <div className="ud-row">
        <Button label={t('&Add...')} onClick={e => showButtonMenu(e, [{ label: t('Custom Header'), onClick: () => add('') }, ...(unused.length ? [{ separator: true }] : []), ...unused.map(name => ({ label: name, onClick: () => add(name) }))])} />
        <Button label={t('&Remove')} disabled={!row} onClick={remove} />
      </div>
      {row && (
        <div className="ud-stack" onBlur={onBlur}>
          <Field label={t('Name:')} labelWidth={LABEL}>
            <ComboBox editable width="100%" value={row.name} items={unused.map(s => ({ value: s, label: s }))} onChange={name => list.edit({ name })} onCommit={commit} />
          </Field>
          <Field label={t('Value:')} labelWidth={LABEL}><TextBox width="100%" value={row.value} onChange={value => list.edit({ value })} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit() } }} /></Field>
        </div>
      )}
      {refs.some(isFolder) && <div className="ud-row"><Button label={t('Apply &recursively')} disabled={info.busy} onClick={() => send(rows, true)} /></div>}
      {refs.length > 1 && <div className="ud-text">{t('Only metadata that all selected files have in common is shown. Other values are kept.')}</div>}
    </div>
  )
}
