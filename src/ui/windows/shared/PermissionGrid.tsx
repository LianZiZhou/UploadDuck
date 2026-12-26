import { t } from '../../../shared/i18n.ts'
import { CheckBox } from '../../kit/index.ts'
import { SETGID, SETUID, STICKY, withBit, type ModeState } from './permissions.ts'

const CLASSES = [['Owner:', 6, SETUID, 'Set UID'], ['Group:', 3, SETGID, 'Set GID'], ['Others:', 0, STICKY, 'Sticky']] as const

/** Read/write/execute check boxes for owner, group and others. `special` adds the set-UID, set-GID and sticky bits. */
export function PermissionGrid({ value, onChange, special, disabled }: { value: ModeState; onChange: (value: ModeState) => void; special?: boolean; disabled?: boolean }) {
  const box = (bit: number, label: string) => (
    <CheckBox label={label} disabled={disabled} checked={value.mixed & bit ? 'mixed' : (value.mode & bit) !== 0} onChange={on => onChange(withBit(value, bit, on))} />
  )
  return (
    <div style={{ display: 'grid', gridTemplateColumns: `max-content repeat(${special ? 4 : 3}, max-content)`, gap: '6px 14px', alignItems: 'center' }}>
      {CLASSES.map(([name, shift, bit, label]) => (
        <div key={name} style={{ display: 'contents' }}>
          <span>{t(name)}</span>
          {box(4 << shift, t('Read'))}{box(2 << shift, t('Write'))}{box(1 << shift, t('Execute'))}{special && box(bit, t(label))}
        </div>
      ))}
    </div>
  )
}
