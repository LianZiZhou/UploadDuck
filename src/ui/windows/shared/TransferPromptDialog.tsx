import { useEffect, useMemo, useState } from 'react'
import type { ExistsAction, SyncAction, TransferPromptItem, TransferSnapshot } from '../../../core/contracts/index.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, CheckBox, ComboBox, Dialog, fileName, Icon, ListView, type Column } from '../../kit/index.ts'
import { formatDate, formatNumber, formatSize, itemIcon } from './format.ts'
import { buildTree, INCOMPLETE, partialFolders, setIncluded, visibleRows, type PromptRow } from './promptTree.ts'
import './dialogs.css'

const EXISTS: [ExistsAction, string][] = [
  ['overwrite', 'Overwrite existing files'],
  ['resume', 'Resume: append to existing files'],
  ['rename', 'Rename transferred files with a timestamp appended to the file name'],
  ['rename-existing', 'Rename existing files with a timestamp appended to the file name'],
  ['skip', 'Skip files that already exist'],
  ['compare', 'Compare: skip files with the same checksum, or size and modification date'],
]
const SYNC: [Exclude<SyncAction, 'cancel'>, string][] = [
  ['download', 'Download changed and missing files'],
  ['upload', 'Upload changed and missing files'],
  ['mirror', 'Mirror: download and upload changed and missing files'],
]

/** By transfer. The question can come back for a file that has appeared in the meantime; its answer is probably the same. */
const answered = new Map<string, ExistsAction>()

interface Answer<A> { action: A; excluded: string[] }
type Props = { transfer: TransferSnapshot } & (
  | { kind: 'exists'; items: TransferPromptItem[]; onClose: (answer: Answer<ExistsAction>) => void }
  | { kind: 'sync'; items: Record<Exclude<SyncAction, 'cancel'>, TransferPromptItem[]>; onClose: (answer: Answer<SyncAction>) => void }
)

/** Overwrite and synchronisation prompt: check box tree with sizes and dates of both sides, and the action for all files. */
export function TransferPromptDialog(props: Props) {
  const { transfer } = props
  const sync = props.kind === 'sync'
  const [exists, setExists] = useState<ExistsAction>(answered.get(transfer.id) ?? 'overwrite')
  const [direction, setDirection] = useState<Exclude<SyncAction, 'cancel'>>(transfer.sync && transfer.sync !== 'cancel' ? transfer.sync : 'upload')
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set())
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    if (!sync || transfer.sync) return
    window.duck.engine.call('prefs.all').then(p => {
      const preferred = SYNC.find(([id]) => id === p['queue.sync.action.default'])?.[0]
      if (preferred) setDirection(preferred)
    }, () => {})
  }, [])

  const items = props.kind === 'sync' ? props.items[direction] : props.items
  const incomplete = items.some(i => i.warning === INCOMPLETE)
  const tree = useMemo(() => buildTree(items), [items])
  const rows = useMemo(() => visibleRows(tree, collapsed), [tree, collapsed])
  const partial = useMemo(() => partialFolders(tree, excluded), [tree, excluded])
  const summary = useMemo(() => {
    const files = items.filter(i => !i.folder && !excluded.has(i.id) && !isUnchanged(i))
    const size = files.reduce((sum, i) => sum + ((i.direction === 'up' || (!i.direction && transfer.kind === 'upload') ? i.local?.size : i.remote?.size) ?? 0), 0)
    const [selected, all] = [formatNumber(files.length), formatNumber(items.filter(i => !i.folder).length)]
    return incomplete ? t('{0} of {1} shown files selected', selected, all) : t('{0} of {1} files selected, {2}', selected, all, formatSize(size))
  }, [items, excluded])

  const toggle = (id: string, on: boolean) => setExcluded(e => setIncluded(tree, e, id, on))
  const accept = () => {
    const ids = [...excluded].filter(id => tree.items.has(id))
    if (props.kind === 'sync') props.onClose({ action: direction, excluded: ids })
    else { answered.set(transfer.id, exists); props.onClose({ action: exists, excluded: ids }) }
  }
  const cancel = () => props.onClose({ action: 'cancel', excluded: [] })

  // Copies between servers have no local side.
  const [local, remote] = transfer.kind === 'copy' ? [t('Target'), t('Source')] : [t('Local'), t('Remote')]
  const columns: Column<PromptRow>[] = [
    { id: 'name', label: t('Filename'), width: 208, render: ({ item }) => (
      <span className="ud-cell">
        <CheckBox label="" disabled={isUnchanged(item)} checked={isUnchanged(item) || excluded.has(item.id) ? false : partial.has(item.id) ? 'mixed' : true} onChange={on => toggle(item.id, on)} />
        <Icon name={itemIcon({ path: '/' + item.name, type: item.folder ? 'directory' : 'file' }).name} /><span className="k-file-name">{fileName(item.name)}</span>
      </span>
    ) },
    { id: 'status', label: '', width: 44, render: ({ item }) => <StatusIcons item={item} /> },
    { id: 'localSize', label: t('{0} Size', local), width: 98, align: 'right', render: ({ item }) => item.local?.size === undefined ? '' : formatSize(item.local.size) },
    { id: 'localDate', label: t('{0} Modified', local), width: 136, render: ({ item }) => item.local?.modified === undefined ? '' : formatDate(item.local.modified) },
    { id: 'remoteSize', label: t('{0} Size', remote), width: 98, align: 'right', render: ({ item }) => item.remote?.size === undefined ? '' : formatSize(item.remote.size) },
    { id: 'remoteDate', label: t('{0} Modified', remote), width: 136, render: ({ item }) => item.remote?.modified === undefined ? '' : formatDate(item.remote.modified) },
  ]
  return (
    <Dialog caption={sync ? t('Synchronize - {0}', transfer.name) : t('Existing Files - {0}', transfer.name)} width={772} onClose={cancel} onSubmit={accept} footer={
      <div className="ud-footer">
        <div className="ud-footer-left">{summary}</div>
        <Button label={t('Continue')} default onClick={accept} /><Button label={t('Cancel')} onClick={cancel} />
      </div>
    }>
      <div className="ud-stack">
        <div className="ud-text">{sync
          ? t('Select the files to synchronize. Arrows show the direction of the transfer, a plus sign marks files that do not exist yet.')
          : t('Some files already exist at the destination. A warning sign marks files that are empty or differ in size. Files without a check mark are skipped.')}</div>
        {incomplete && <div className="ud-row" role="alert"><Icon name="warning" /><b>{t(INCOMPLETE)}</b></div>}
        <ListView<PromptRow> autoFocus multiple style={{ height: `clamp(100px, 100vh - ${incomplete ? 240 : 215}px, 260px)` }} rows={rows} rowKey={r => r.item.id} columns={columns} selection={selection} onSelectionChange={setSelection}
          tree={{
            level: r => r.level, expandable: r => tree.children.has(r.item.id), expanded: r => !collapsed.has(r.item.id),
            onToggle: (r, open) => setCollapsed(c => { const next = new Set(c); if (open) next.delete(r.item.id); else next.add(r.item.id); return next }),
          }}
          onKeyDown={e => {
            const [first] = selection
            if (e.key !== ' ' || first === undefined) return
            e.preventDefault()
            const on = excluded.has(first)
            setExcluded(current => [...selection].reduce<ReadonlySet<string>>((set, id) => setIncluded(tree, set, id, on), current))
          }} />
        <div className="ud-row">
          <span>{t('Action:')}</span>
          <div className="ud-grow">{sync
            ? <ComboBox width="100%" value={direction} items={SYNC.map(([value, label]) => ({ value, label: t(label) }))} onChange={v => setDirection(v as typeof direction)} />
            : <ComboBox width="100%" value={exists} items={EXISTS.map(([value, label]) => ({ value, label: t(label) }))} onChange={v => setExists(v as ExistsAction)} />}</div>
        </div>
      </div>
    </Dialog>
  )
}

/** Identical on both sides: there is nothing to select. */
const isUnchanged = (item: TransferPromptItem) => !item.folder && item.direction === 'none'

function StatusIcons({ item }: { item: TransferPromptItem }) {
  return (
    <span className="ud-cell">
      {item.direction === 'up' && <Icon name="arrow-up" title={t('Will be uploaded')} />}
      {item.direction === 'down' && <Icon name="arrow-down" title={t('Will be downloaded')} />}
      {item.create && <Icon name="plus" title={t('Does not exist yet and will be created')} />}
      {item.warning && item.warning !== INCOMPLETE && <Icon name="warning" title={t(item.warning)} />}
    </span>
  )
}
