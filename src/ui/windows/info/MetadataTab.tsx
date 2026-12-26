import { useState } from 'react'
import { isFolder } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, ComboBox, Field, ListView, TextBox } from '../../kit/index.ts'
import { LABEL, showButtonMenu, Unsupported, type TabProps } from './controls.tsx'
import { defaultHeaderValue, toMetadata, toRows, type MetadataRow } from './model.ts'
import { useEdited } from './useInfo.ts'

interface Row extends MetadataRow { index: number }

export function MetadataTab({ browser, items: refs, data, info }: TabProps) {
  const metadata = data.metadata
  const [rows, setRows] = useEdited(toRows(metadata?.value ?? {}), info.epoch)
  const [selected, setSelected] = useState(0)
  if (!metadata) return <Unsupported />
  const row = rows[selected]
  const unused = metadata.suggestions.filter(s => !rows.some(r => r.name.toLowerCase() === s.toLowerCase()))

  const send = (list: MetadataRow[], recursive = false) => void info.run(() => window.duck.engine.call('info.setMetadata', browser.id, refs, toMetadata(list), recursive))
  const replace = (change: Partial<MetadataRow>) => rows.map((r, i) => i === selected ? { ...r, ...change } : r)
  const commit = () => { if (JSON.stringify(toMetadata(rows)) !== JSON.stringify(metadata.value)) send(rows) }
  const add = (name: string) => {
    const next = [...rows, { name, value: defaultHeaderValue(name) }]
    setRows(next)
    setSelected(next.length - 1)
    if (name && defaultHeaderValue(name)) send(next)
  }
  const remove = () => {
    const next = rows.filter((_, i) => i !== selected)
    setRows(next)
    setSelected(Math.max(0, selected - 1))
    if (row?.name.trim()) send(next)
  }
  return (
    <div className="ud-stack">
      <ListView<Row> style={{ height: 170 }} rows={rows.map((r, index) => ({ ...r, index }))} rowKey={r => String(r.index)} emptyText={t('No metadata')}
        columns={[{ id: 'name', label: t('Name'), width: 150, render: r => r.name || t('(New)') }, { id: 'value', label: t('Value'), width: 220, render: r => r.value }]}
        selection={new Set(row ? [String(selected)] : [])} onSelectionChange={keys => { const [key] = keys; setSelected(key === undefined ? -1 : Number(key)) }}
        onKeyDown={e => { if (e.key === 'Delete' && row) remove() }} />
      <div className="ud-row">
        <Button label={t('&Add...')} onClick={e => showButtonMenu(e, [{ label: t('Custom Header'), onClick: () => add('') }, ...(unused.length ? [{ separator: true }] : []), ...unused.map(name => ({ label: name, onClick: () => add(name) }))])} />
        <Button label={t('&Remove')} disabled={!row} onClick={remove} />
      </div>
      {row && (
        <>
          <Field label={t('Name:')} labelWidth={LABEL}>
            <ComboBox key={selected} editable width="100%" value={row.name} items={unused.map(s => ({ value: s, label: s }))} onChange={name => setRows(replace({ name }))} onCommit={commit} />
          </Field>
          <Field label={t('Value:')} labelWidth={LABEL}><TextBox key={selected} width="100%" value={row.value} onChange={value => setRows(replace({ value }))} onCommit={commit} /></Field>
        </>
      )}
      {refs.some(isFolder) && <div className="ud-row"><Button label={t('Apply &recursively')} disabled={info.busy} onClick={() => send(rows, true)} /></div>}
      {refs.length > 1 && <div className="ud-text">{t('Only metadata that all selected files have in common is shown. Other values are kept.')}</div>}
    </div>
  )
}
