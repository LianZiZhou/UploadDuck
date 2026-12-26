import { useEffect, useState } from 'react'
import type { AclEntry, UrlEntry } from '../../../core/contracts/index.ts'
import { isFolder } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, ComboBox, Field, ListView, TextBox } from '../../kit/index.ts'
import { LABEL, showButtonMenu, Unsupported, UrlRow, type TabProps } from './controls.tsx'
import { completeEntries } from './model.ts'
import { useEntries } from './useInfo.ts'

interface Row { entry: AclEntry; index: number }

export function AclTab({ browser, items: refs, data, info }: TabProps) {
  const acl = data.acl
  const list = useEntries(acl?.value.entries ?? [], info.epoch, e => [e.kind, e.identifier, e.role].join('\n'))
  // Only users named in the list can open this address, after a login in the web browser.
  const [link, setLink] = useState<UrlEntry>()
  const file = data.items.length === 1 && !isFolder(data.items[0]!) ? data.items[0] : undefined
  useEffect(() => {
    if (file) window.duck.engine.call('files.urls', browser.id, file).then(urls => setLink(urls.find(u => u.kind === 'authenticated')), () => {})
  }, [file?.path])
  if (!acl) return <Unsupported />
  const { roles, grantees } = acl
  const { entries, entry, draft, position } = list
  const editable = entry !== undefined && entry.editable !== false
  const template = grantees.find(g => g.kind === entry?.kind && (!g.identifier || g.identifier === entry.identifier))

  const send = (next: AclEntry[], recursive = false) => void info.run(() => window.duck.engine.call('info.setAcl', browser.id, refs, { entries: completeEntries(next) }, recursive))
  /** An entry without a grantee is still being entered. */
  const update = (next: AclEntry) => { if (completeEntries([next]).length) send(list.apply(next)); else list.edit(next) }
  const commit = () => { if (draft && draft.identifier.trim()) update({ ...draft, identifier: draft.identifier.trim() }) }
  const add = (g: typeof grantees[number]) => {
    const next = { kind: g.kind as AclEntry['kind'], identifier: g.identifier ?? '', ...(g.identifier && { displayName: g.label }), role: roles.includes('READ') ? 'READ' : roles[0] ?? '' }
    if (g.identifier) send(list.add(next)); else list.start(next)
  }
  const remove = () => { const next = list.remove(); if (next) send(next) }
  return (
    <div className="ud-stack">
      {link && <Field label={t('Authenticated URL:')} labelWidth={LABEL}><UrlRow entry={link} /></Field>}
      {acl.value.canned && <div>{t('Predefined access control list: {0}', acl.value.canned)}</div>}
      <ListView<Row> style={{ height: 150 }} rows={entries.map((e, index) => ({ entry: e, index }))} rowKey={r => String(r.index)} emptyText={t('No permissions')}
        icon={r => ({ name: 'key', ...(r.entry.editable === false && { badge: 'readonly' }) })}
        columns={[
          { id: 'grantee', label: t('Grantee'), width: 250, render: r => r.entry.displayName ? t(r.entry.displayName) : r.entry.identifier || t('(New)') },
          { id: 'role', label: t('Permission'), width: 120, render: r => r.entry.role },
        ]}
        selection={new Set(entry ? [String(position)] : [])} onSelectionChange={keys => { const [key] = keys; list.select(key === undefined ? -1 : Number(key)) }}
        onKeyDown={e => { if (e.key === 'Delete' && editable) remove() }} />
      <div className="ud-row">
        <Button label={t('&Add...')} onClick={e => showButtonMenu(e, grantees.map(g => ({ label: t(g.label), onClick: () => add(g) })))} />
        <Button label={t('&Remove')} disabled={!editable} onClick={remove} />
      </div>
      {entry && (
        <>
          <Field label={t('Grantee:')} labelWidth={LABEL}>
            <TextBox key={position} width="100%" value={entry.identifier} readOnly={!editable || Boolean(template?.identifier)} autoFocus={!entry.identifier} placeholder={template?.placeholder && t(template.placeholder)}
              onChange={identifier => list.edit({ identifier, displayName: undefined })} onCommit={commit} />
          </Field>
          <Field label={t('Permission:')} labelWidth={LABEL}>
            <ComboBox width="100%" disabled={!editable} value={entry.role} items={[...new Set([...roles, entry.role])].filter(Boolean).map(r => ({ value: r, label: r }))} onChange={role => update({ ...entry, role })} />
          </Field>
        </>
      )}
      {refs.some(isFolder) && <div className="ud-row"><Button label={t('Apply &recursively')} disabled={info.busy} onClick={() => send(entries, true)} /></div>}
      {refs.length > 1 && <div className="ud-text">{t('Only permissions that all selected files have in common are shown. Others are kept.')}</div>}
    </div>
  )
}
