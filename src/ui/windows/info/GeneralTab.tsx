import { useState } from 'react'
import { dirname, isFolder, isRoot, refOf } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, Field, Icon, Separator, TextBox, visibleText } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { formatDateLong, formatKind, formatNumber, formatSizeExact, itemIcon, UNKNOWN } from '../shared/format.ts'
import { formatPermissions } from '../shared/permissions.ts'
import { CommitBox, LABEL, UrlRow, type TabProps } from './controls.tsx'
import { common, countItems, editableDate, knownSize, parseDate } from './model.ts'

export function GeneralTab({ browser, items: refs, data, info, onItems }: TabProps) {
  const { engine } = window.duck
  const { items } = data
  const { capabilities } = browser
  const [calculated, setCalculated] = useState<{ size: number; files: number }>()
  const [calculating, setCalculating] = useState(false)
  const item = items.length === 1 ? items[0] : undefined
  const first = items[0]
  if (!first) return null

  const { files, folders } = countItems(items)
  const several = [
    files && (files === 1 ? t('1 file') : t('{0} files', formatNumber(files))),
    folders && (folders === 1 ? t('1 folder') : t('{0} folders', formatNumber(folders))),
  ].filter(Boolean).join(', ')
  const kinds = [...new Set(items.map(formatKind))]
  const folder = common(items, i => dirname(i.path))
  const mode = common(items, i => i.attributes.mode)
  const owner = common(items, i => i.attributes.owner)
  const group = common(items, i => i.attributes.group)
  const modified = common(items, i => i.attributes.modified)
  const mixed = (value: string | undefined, key: 'owner' | 'group' | 'modified' | 'mode') =>
    value ?? (items.some(i => i.attributes[key] !== undefined) ? t('(Multiple values)') : UNKNOWN)
  const size = calculated ? formatSizeExact(calculated.size) + ', ' + (calculated.files === 1 ? t('1 file') : t('{0} files', formatNumber(calculated.files))) : formatSizeExact(knownSize(items))
  const checksum = item && (data.checksum ?? item.attributes.checksum)
  const web = item && data.urls?.find(u => u.kind === 'web')

  async function calculate() {
    setCalculating(true)
    try { setCalculated(await engine.call('files.size', browser.id, refs)) } catch (e) { void showError(e) } finally { setCalculating(false) }
  }
  const rename = (name: string) => {
    if (!item || !name.trim()) return
    void info.run(async () => { const renamed = await engine.call('files.rename', browser.id, refOf(item), name); onItems([refOf(renamed)]) })
  }
  const row = (label: string, value: string | undefined) => value !== undefined && <Field label={label} labelWidth={LABEL}><span className="ud-text">{visibleText(value)}</span></Field>

  return (
    <div className="ud-stack">
      <div className="ud-row">
        <Icon name={item ? itemIcon(item).name : 'copy'} badge={item && itemIcon(item).badge} size={32} />
        <div className="ud-grow">
          {item
            ? <CommitBox value={item.attributes.displayName ?? item.name} epoch={info.epoch} readOnly={!capabilities.move || isRoot(item) || item.type === 'volume'} title={item.path} onCommit={rename} />
            : <TextBox width="100%" readOnly value={several} onChange={() => {}} />}
        </div>
      </div>
      <Separator />
      {row(t('Kind:'), kinds.length === 1 ? kinds[0] : kinds.slice(0, 4).join(', ') + (kinds.length > 4 ? ', ...' : ''))}
      {row(t('Where:'), folder ?? t('(Multiple values)'))}
      {item?.linkTarget !== undefined && row(t('Target:'), item.linkTarget)}
      {web && <Field label={t('Web URL:')} labelWidth={LABEL}><UrlRow entry={web} /></Field>}
      <Field label={t('Size:')} labelWidth={LABEL}>
        <div className="ud-row">
          <span className="ud-text ud-grow">{calculating ? t('Calculating...') : size}</span>
          {items.some(isFolder) && <Button label={t('&Calculate')} disabled={calculating} onClick={() => void calculate()} />}
        </div>
      </Field>
      <Separator />
      {common(items, i => i.attributes.created) !== undefined && row(t('Created:'), formatDateLong(first.attributes.created))}
      <Field label={t('Modified:')} labelWidth={LABEL}>
        {capabilities.timestamps && !items.some(i => i.type === 'volume')
          ? <CommitBox value={editableDate(modified)} epoch={info.epoch} placeholder={modified === undefined ? mixed(undefined, 'modified') : 'YYYY-MM-DD HH:MM:SS'} title={formatDateLong(modified)}
              onCommit={text => {
                const time = parseDate(text)
                void info.run(async () => {
                  if (time === undefined) throw new Error(t('Enter the date as YYYY-MM-DD HH:MM:SS.'))
                  await engine.call('info.setTimestamp', browser.id, refs, time)
                })
              }} />
          : <span className="ud-text">{modified === undefined ? mixed(undefined, 'modified') : formatDateLong(modified)}</span>}
      </Field>
      <Field label={t('Owner:')} labelWidth={LABEL}>
        {capabilities.owner
          ? <CommitBox value={owner ?? ''} epoch={info.epoch} placeholder={owner === undefined ? mixed(undefined, 'owner') : undefined} onCommit={v => { if (v.trim()) void info.run(() => engine.call('info.setOwner', browser.id, refs, v.trim())) }} />
          : <span className="ud-text">{mixed(owner, 'owner')}</span>}
      </Field>
      <Field label={t('Group:')} labelWidth={LABEL}>
        {capabilities.group
          ? <CommitBox value={group ?? ''} epoch={info.epoch} placeholder={group === undefined ? mixed(undefined, 'group') : undefined} onCommit={v => { if (v.trim()) void info.run(() => engine.call('info.setOwner', browser.id, refs, undefined, v.trim())) }} />
          : <span className="ud-text">{mixed(group, 'group')}</span>}
      </Field>
      {(capabilities.owner || capabilities.group) && items.some(isFolder) && (
        <div className="ud-row"><Button label={t('Apply owner and group &recursively')} disabled={info.busy || (owner === undefined && group === undefined)} onClick={() => void info.run(() => engine.call('info.setOwner', browser.id, refs, capabilities.owner ? owner : undefined, capabilities.group ? group : undefined, true))} /></div>
      )}
      {(mode !== undefined || items.some(i => i.attributes.mode !== undefined)) && row(t('Permissions:'), mode === undefined ? t('(Multiple values)') : formatPermissions(mode))}
      {checksum && <Field label={t('Checksum:')} labelWidth={LABEL}><span className="ud-mono">{checksum.algorithm.toUpperCase()} {checksum.hash}</span></Field>}
      {item?.versionId && row(t('Version:'), item.versionId)}
    </div>
  )
}
