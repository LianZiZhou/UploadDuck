import { useState } from 'react'
import type { DragEvent } from 'react'
import { t } from '../../../../shared/i18n.ts'
import { command } from '../../../../shared/commands.ts'
import { Button, CheckBox, Dialog, ListView } from '../../../kit/index.ts'
import { reorder } from '../bookmark-list.ts'
import { available, DEFAULT_TOOLBAR, insert, move, SPECIAL, toolbarLabel } from '../toolbar-config.ts'

const TYPE = 'application/x-uploadduck-tool'
const iconOf = (id: string) => { const special = SPECIAL.find(x => x.id === id); const name = special ? special.icon : command(id).icon; return name ? { name } : undefined }
const label = (id: string) => id === 'separator' || id === 'space' ? `\u2014 ${toolbarLabel(id)} \u2014` : toolbarLabel(id)

/** Buttons are moved between the two lists with the mouse, by double-click or with the buttons. */
export function ToolbarDialog({ items: initial, labels: initialLabels, onClose }: { items: string[]; labels: boolean; onClose: (answer?: { items: string[]; labels: boolean }) => void }) {
  const [items, setItems] = useState(initial)
  const [labels, setLabels] = useState(initialLabels)
  const [left, setLeft] = useState<string>()
  const [right, setRight] = useState<number>()
  const rest = available(items)
  // Separators can appear several times, so positions identify the entries.
  const rows = items.map((id, index) => ({ id, index }))
  const add = (id: string | undefined, at = right === undefined ? items.length : right + 1) => { if (id && rest.includes(id)) { setItems(insert(items, id, at)); setRight(at) } }
  const remove = (index: number | undefined) => { if (index !== undefined) { setItems(items.filter((_, i) => i !== index)); setRight(index < items.length - 1 ? index : items.length > 1 ? index - 1 : undefined) } }
  const shift = (by: number) => { if (right !== undefined && items[right + by] !== undefined) { setItems(move(items, right, right + by)); setRight(right + by) } }
  const dropped = (e: DragEvent) => e.dataTransfer.getData(TYPE)
  const accepts = (e: DragEvent) => e.dataTransfer.types.includes(TYPE) ? 'move' as const : 'none' as const
  const submit = () => onClose({ items, labels })
  return (
    <Dialog caption={t('Customize Toolbar')} width={560} onClose={() => onClose()} onSubmit={submit} footer={<>
      <span style={{ marginRight: 'auto' }}><CheckBox label={t('Show &text labels')} checked={labels} onChange={setLabels} /></span>
      <Button label={t('OK')} default onClick={submit} />
      <Button label={t('Cancel')} onClick={() => onClose()} />
    </>}>
      <div className="ub-tools">
        <div>{t('Available buttons:')}</div><div /><div>{t('Current buttons:')}</div><div />
        <ListView<string> className="ub-box" style={{ height: 240 }} headerHidden rows={rest} rowKey={id => id} columns={[{ id: 'name', label: '', width: 150, render: label }]} icon={iconOf}
          selection={new Set(left ? [left] : [])} onSelectionChange={s => setLeft([...s][0])} onActivate={id => add(id)}
          onDragStart={([id], e) => { if (id) e.dataTransfer.setData(TYPE, id) }}
          onDragOver={(_, e) => accepts(e)} onDrop={(_, e) => { const at = dropped(e); if (/^\d+$/.test(at)) remove(Number(at)) }} />
        <div className="ub-buttons">
          <Button label={t('&Add ->')} disabled={!left || !rest.includes(left)} onClick={() => add(left)} />
          <Button label={t('<- &Remove')} disabled={right === undefined} onClick={() => remove(right)} />
        </div>
        <ListView<{ id: string; index: number }> className="ub-box" style={{ height: 240 }} headerHidden rows={rows} rowKey={r => String(r.index)} columns={[{ id: 'name', label: '', width: 150, render: r => label(r.id) }]} icon={r => iconOf(r.id)}
          selection={new Set(right === undefined ? [] : [String(right)])} onSelectionChange={s => { const [k] = s; setRight(k === undefined ? undefined : Number(k)) }} onActivate={r => remove(r.index)}
          onKeyDown={e => { if (e.key === 'Delete') { e.preventDefault(); remove(right) } }}
          onDragStart={([row], e) => { if (row) e.dataTransfer.setData(TYPE, String(row.index)) }}
          onDragOver={(_, e) => accepts(e)}
          onDrop={(row, e) => { const id = dropped(e); if (id && !/^\d+$/.test(id)) add(id, row ? row.index : items.length) }}
          reorderable={{ onReorder: (keys, before) => { const order = reorder(rows.map(r => String(r.index)), keys, before); setItems(order.map(k => items[Number(k)]!)); setRight(order.indexOf(keys[0]!)) } }} />
        <div className="ub-buttons">
          <Button label={t('Move &Up')} disabled={!right} onClick={() => shift(-1)} />
          <Button label={t('Move &Down')} disabled={right === undefined || right >= items.length - 1} onClick={() => shift(1)} />
          <Button label={t('Re&set')} onClick={() => { setItems(DEFAULT_TOOLBAR); setRight(undefined) }} />
        </div>
      </div>
    </Dialog>
  )
}
