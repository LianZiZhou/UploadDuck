import { useEffect, useRef, useState } from 'react'
import type { PathRef } from '../../../../core/contracts/index.ts'
import { t } from '../../../../shared/i18n.ts'
import { Button, ComboBox, Dialog, Field, fileName, ListView } from '../../../kit/index.ts'
import { formatDate, formatSize, itemIcon } from '../../shared/format.ts'
import { showError } from '../../shared/errors.ts'
import { droppedFiles } from '../drag.ts'
import { localBasename } from '../names.ts'
import type { Platform } from '../names.ts'

interface Entry { path: string; directory: boolean; size: number; modified: number }

/** Local files and folders to upload, and the folder on the server. Opens the file chooser at once. */
export function UploadDialog({ directories, server, platform, onClose }: { directories: PathRef[]; server: string; platform: Platform; onClose: (answer?: { paths: string[]; directory: PathRef }) => void }) {
  const [entries, setEntries] = useState<Entry[]>([])
  const [target, setTarget] = useState(directories[0]!.path)
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  async function add(paths: string[]) {
    const found = await Promise.all(paths.map(async path => ({ path, ...await window.duck.shell.call('fs.stat', path) })))
    setEntries(old => [...old, ...found.filter(f => f.exists && !old.some(o => o.path === f.path))])
  }
  async function choose(folders: boolean) {
    try {
      await add(await window.duck.shell.call('dialog.open', { title: folders ? t('Add Folder') : t('Add Files'), files: !folders, directories: folders, multiple: true, button: t('Add') }))
    } catch (e) { void showError(e) }
  }
  const opened = useRef(false)
  useEffect(() => { if (!opened.current) { opened.current = true; void choose(false) } }, [])
  const submit = () => { if (entries.length) onClose({ paths: entries.map(e => e.path), directory: directories.find(d => d.path === target)! }) }
  const remove = () => { setEntries(entries.filter(e => !selection.has(e.path))); setSelection(new Set()) }
  return (
    <Dialog caption={t('Upload to {0}', server)} icon="upload" width={520} onClose={() => onClose()} onSubmit={submit} footer={<>
      <Button label={t('&Upload')} default disabled={!entries.length} onClick={submit} />
      <Button label={t('Cancel')} onClick={() => onClose()} />
    </>}>
      <div className="ub-dialog">
        <div className="ub-columns">
          <ListView<Entry> className="ub-box" style={{ height: 170 }} multiple rows={entries} rowKey={e => e.path} selection={selection} onSelectionChange={setSelection}
            emptyText={t('Add files or folders, or drop them here.')}
            columns={[
              { id: 'name', label: t('Filename'), width: 200, render: e => fileName(localBasename(e.path, platform)) },
              { id: 'size', label: t('Size'), width: 70, align: 'right', render: e => formatSize(e.directory ? undefined : e.size) },
              { id: 'modified', label: t('Modified'), width: 120, render: e => formatDate(e.modified) },
            ]}
            icon={e => itemIcon({ path: '/' + localBasename(e.path, platform), type: e.directory ? 'directory' : 'file' })}
            onKeyDown={e => { if (e.key === 'Delete') { e.preventDefault(); remove() } }}
            onDragOver={(_, e) => e.dataTransfer.types.includes('Files') ? 'copy' : 'none'} onDrop={(_, e) => { add(droppedFiles(e)).catch(x => void showError(x)) }} />
          <div className="ub-buttons">
            <Button label={t('Add &Files...')} onClick={() => void choose(false)} />
            <Button label={t('Add F&older...')} onClick={() => void choose(true)} />
            <Button label={t('&Remove')} disabled={!selection.size} onClick={remove} />
          </div>
        </div>
        <Field label={t('Upload &to:')}><ComboBox width="100%" value={target} items={directories.map(d => ({ value: d.path, label: d.path, icon: 'folder' }))} onChange={setTarget} /></Field>
      </div>
    </Dialog>
  )
}
