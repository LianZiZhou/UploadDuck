import type { EncryptionSetting } from '../../../core/contracts/index.ts'
import { isFolder } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { CheckBox, ComboBox, Field, GroupBox, SpinBox } from '../../kit/index.ts'
import { formatDateLong } from '../shared/format.ts'
import { CommitBox, LABEL, Unsupported, UrlRow, useDelayed, type TabProps } from './controls.tsx'
import { volumeRef } from './model.ts'
import { useEdited } from './useInfo.ts'

const settingKey = (s: EncryptionSetting) => s.key ? `${s.algorithm}|${s.key}` : s.algorithm

/** Settings of the storage provider for the selected files, and of the bucket they are in. */
export function StorageTab({ browser, items: refs, data, info }: TabProps) {
  const { engine } = window.duck
  const { epoch, run } = info
  const later = useDelayed()
  const [storageClass, setStorageClass] = useEdited(data.storageClass?.value ?? '', epoch)
  const [encryption, setEncryption] = useEdited(data.encryption?.value && settingKey(data.encryption.value), epoch)
  const [versioning, setVersioning] = useEdited(data.versioning, epoch)
  const [lifecycle, setLifecycle] = useEdited(data.lifecycle?.value ?? {}, epoch)
  const [logging, setLogging] = useEdited(data.logging?.value, epoch)
  const [acceleration, setAcceleration] = useEdited(data.transferAcceleration, epoch)
  const first = refs[0]
  if (!first) return null
  const volume = volumeRef(first, browser.descriptor.volumesAtRoot)
  const signed = refs.length === 1 ? data.urls?.find(u => u.kind === 'signed') : undefined
  const several = { value: '', label: t('(Multiple values)') }
  const current = data.encryption?.value
  const encryptions = [...(data.encryption?.options ?? [])]
  if (current && !encryptions.some(o => settingKey(o) === settingKey(current))) encryptions.push({ ...current, label: settingKey(current) })
  const classes = [...(data.storageClass?.options ?? [])]
  if (data.storageClass?.value && !classes.some(c => c.id === data.storageClass?.value)) classes.push({ id: data.storageClass.value, label: data.storageClass.value })
  const transitions = data.lifecycle?.transitionClasses ?? []
  if (!data.location && !data.storageClass && !data.encryption && !versioning && !data.lifecycle && !logging && acceleration === undefined && !signed) return <Unsupported />

  const saveVersioning = (next: NonNullable<typeof versioning>) => { setVersioning(next); void run(() => engine.call('info.setVersioning', browser.id, volume, next)) }
  const saveLogging = (next: NonNullable<typeof logging>) => { setLogging(next); void run(() => engine.call('info.setLogging', browser.id, volume, next)) }
  const saveLifecycle = (change: typeof lifecycle) => {
    const next = Object.fromEntries(Object.entries({ ...lifecycle, ...change }).filter(([, v]) => v !== undefined)) as typeof lifecycle
    setLifecycle(next)
    later(() => void run(() => engine.call('info.setLifecycle', browser.id, volume, next)))
  }
  return (
    <div className="ud-stack">
      {data.location && <Field label={t('Location:')} labelWidth={LABEL}><span className="ud-text">{browser.capabilities.regions.find(r => r.id === data.location)?.label ?? data.location}</span></Field>}
      {signed && (
        <Field label={t('Pre-Signed URL:')} labelWidth={LABEL}>
          <div className="ud-stack"><UrlRow entry={signed} />{signed.expires !== undefined && <span>{t('Expires {0}', formatDateLong(signed.expires))}</span>}</div>
        </Field>
      )}
      {data.storageClass && (
        <Field label={t('Storage &Class:')} labelWidth={LABEL}>
          <ComboBox width="100%" value={storageClass} items={[...(storageClass ? [] : [several]), ...classes.map(c => ({ value: c.id, label: t(c.label) }))]}
            onChange={v => { if (v) { setStorageClass(v); void run(() => engine.call('info.setStorageClass', browser.id, refs, v)) } }} />
        </Field>
      )}
      {data.encryption && (
        <Field label={t('&Encryption:')} labelWidth={LABEL}>
          <ComboBox width="100%" value={encryption ?? ''} items={[...(encryption ? [] : [several]), ...encryptions.map(o => ({ value: settingKey(o), label: t(o.label) }))]}
            onChange={v => {
              const option = encryptions.find(o => settingKey(o) === v)
              if (!option) return
              setEncryption(v)
              void run(() => engine.call('info.setEncryption', browser.id, refs, { algorithm: option.algorithm, ...(option.key && { key: option.key }) }))
            }} />
        </Field>
      )}
      {(data.storageClass || data.encryption) && refs.some(isFolder) && <div className="ud-text">{t('Changes apply to all files in the selected folders.')}</div>}
      {(versioning || acceleration !== undefined || logging) && (
        <GroupBox label={browser.descriptor.volumesAtRoot ? t('Bucket {0}', volume.path.slice(1)) : t('Bucket')}>
          <div className="ud-stack">
            {versioning && <CheckBox label={t('Bucket &Versioning')} checked={versioning.enabled} onChange={enabled => saveVersioning({ ...versioning, enabled })} />}
            {versioning?.mfaDelete !== undefined && <CheckBox label={t('Multi-Factor Authentication (&MFA) Delete')} disabled={!versioning.enabled} checked={versioning.mfaDelete} onChange={mfaDelete => saveVersioning({ ...versioning, mfaDelete })} />}
            {acceleration !== undefined && <CheckBox label={t('&Transfer Acceleration')} checked={acceleration} onChange={on => { setAcceleration(on); void run(() => engine.call('info.setTransferAcceleration', browser.id, volume, on)) }} />}
            {logging && (
              <>
                <CheckBox label={t('Write access &logs to selected bucket')} checked={logging.enabled} onChange={enabled => saveLogging({ ...logging, enabled, ...(enabled && !logging.target && { target: data.logging?.targets[0] ?? volume.path.slice(1) }) })} />
                <Field label={t('Log bucket:')} labelWidth={LABEL}>
                  <ComboBox width="100%" disabled={!logging.enabled} value={logging.target ?? ''} items={[...new Set([...(data.logging?.targets ?? []), ...(logging.target ? [logging.target] : [])])].map(b => ({ value: b, label: b }))} onChange={target => saveLogging({ ...logging, target })} />
                </Field>
                <Field label={t('Log prefix:')} labelWidth={LABEL}>
                  <CommitBox disabled={!logging.enabled} value={logging.prefix ?? ''} epoch={epoch} placeholder="logs/" onCommit={prefix => saveLogging({ enabled: logging.enabled, ...(logging.target && { target: logging.target }), ...(prefix && { prefix }) })} />
                </Field>
              </>
            )}
          </div>
        </GroupBox>
      )}
      {data.lifecycle && (
        <GroupBox label={t('Lifecycle')}>
          <div className="ud-stack">
            {transitions.length > 0 && (
              <div className="ud-row">
                <CheckBox label={t('Move files to')} checked={lifecycle.transitionDays !== undefined} onChange={on => saveLifecycle({ transitionDays: on ? 30 : undefined, transitionClass: on ? lifecycle.transitionClass ?? transitions[0]!.id : undefined })} />
                <ComboBox width={130} disabled={lifecycle.transitionDays === undefined} value={lifecycle.transitionClass ?? transitions[0]!.id} items={transitions.map(c => ({ value: c.id, label: t(c.label) }))} onChange={transitionClass => saveLifecycle({ transitionClass })} />
                <span>{t('after')}</span>
                <SpinBox width={56} min={0} max={9999} disabled={lifecycle.transitionDays === undefined} value={lifecycle.transitionDays ?? 30} onChange={transitionDays => saveLifecycle({ transitionDays })} />
                <span>{t('days')}</span>
              </div>
            )}
            <div className="ud-row">
              <CheckBox label={t('Delete files after')} checked={lifecycle.expirationDays !== undefined} onChange={on => saveLifecycle({ expirationDays: on ? 365 : undefined })} />
              <SpinBox width={56} min={1} max={9999} disabled={lifecycle.expirationDays === undefined} value={lifecycle.expirationDays ?? 365} onChange={expirationDays => saveLifecycle({ expirationDays })} />
              <span>{t('days')}</span>
            </div>
          </div>
        </GroupBox>
      )}
    </div>
  )
}
