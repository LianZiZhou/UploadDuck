import { isFolder } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, Field, GroupBox } from '../../kit/index.ts'
import { PermissionGrid } from '../shared/PermissionGrid.tsx'
import { formatMode, formatOctal, mergeModes, parseOctal, type ModeState } from '../shared/permissions.ts'
import { CommitBox, LABEL, type TabProps } from './controls.tsx'
import { common } from './model.ts'
import { useEdited } from './useInfo.ts'

export function PermissionsTab({ browser, items: refs, data, info }: TabProps) {
  const known = data.items.flatMap(i => i.attributes.mode === undefined ? [] : [i.attributes.mode])
  const [value, setValue] = useEdited(mergeModes(known), info.epoch)
  // Bits that differ between the files stay as they are.
  const apply = (mode: number, mask: number, recursive = false) => void info.run(() => window.duck.engine.call('info.setPermissions', browser.id, refs, mode & mask, { recursive, mask }))
  const change = (next: ModeState) => {
    const mask = (next.mode ^ value.mode) | (value.mixed & ~next.mixed)
    setValue(next)
    apply(next.mode, mask)
  }
  const owner = common(data.items, i => i.attributes.owner)
  const group = common(data.items, i => i.attributes.group)
  return (
    <div className="ud-stack">
      <GroupBox label={t('Access')}><PermissionGrid special value={value} onChange={change} /></GroupBox>
      <Field label={t('&Octal:')} labelWidth={LABEL}>
        <div className="ud-row">
          <CommitBox width={60} value={formatOctal(value)} epoch={info.epoch} title={t('A dash keeps the permissions of each file.')}
            onCommit={text => {
              const next = parseOctal(text)
              if (next) { setValue(next); apply(next.mode, 0o7777 & ~next.mixed) }
              else void info.run(() => Promise.reject(new Error(t('Enter three or four digits from 0 to 7.'))))
            }} />
          {value.mixed ? <span>{t('(Multiple values)')}</span> : <span className="ud-mono">{formatMode(value.mode)}</span>}
        </div>
      </Field>
      <Field label={t('Owner:')} labelWidth={LABEL}><span>{owner ?? '--'}</span></Field>
      <Field label={t('Group:')} labelWidth={LABEL}><span>{group ?? '--'}</span></Field>
      {!known.length && <div className="ud-text">{t('The server does not report permissions for the selected files.')}</div>}
      {refs.some(isFolder) && (
        <div className="ud-stack">
          <div className="ud-row"><Button label={t('Apply changes &recursively')} disabled={info.busy} onClick={() => apply(value.mode, 0o7777 & ~value.mixed, true)} /></div>
          <div className="ud-text">{t('Changes all files in the selected folders. Files that are not executable stay that way.')}</div>
        </div>
      )}
    </div>
  )
}
