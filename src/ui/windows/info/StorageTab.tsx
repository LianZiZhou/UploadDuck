import { useState } from 'react'
import type { EncryptionSetting, UrlEntry } from '../../../core/contracts/index.ts'
import { isFolder } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { CheckBox, ComboBox, Field, GroupBox, showMessageBox, SpinBox } from '../../kit/index.ts'
import { formatDateLong } from '../shared/format.ts'
import { CommitBox, LABEL, Unsupported, UrlRow, useDelayed, type TabProps } from './controls.tsx'
import { volumeRef } from './model.ts'
import { useEdited } from './useInfo.ts'

async function confirmExpiration(volume: string, days: number): Promise<boolean> {
  const { button } = await showMessageBox({
    caption: t('Lifecycle'), icon: 'warning', message: t('The server will delete all files in {0} that are older than {1} days, including those that exist already. Do you want to set this rule?', volume, days),
    buttons: [{ id: 'set', label: t('Delete Files Automatically') }, { id: 'cancel', label: t('Cancel'), default: true, cancel: true }],
  })
  return button === 'set'
}

/** Address whose validity comes closest to the number of days. */
function closest(urls: UrlEntry[], days: number): UrlEntry | undefined {
  const distance = (u: UrlEntry) => Math.abs((u.expires ?? 0) - Date.now() - days * 86_400_000)
  return urls.toSorted((a, b) => distance(a) - distance(b))[0]
}

const settingKey = (s: EncryptionSetting) => s.key ? `${s.algorithm}|${s.key}` : s.algorithm

/** Every file is copied onto itself to change its class or encryption, which takes time and may cost money. */
async function confirmFolders(): Promise<boolean> {
  const { button } = await showMessageBox({
    caption: t('Change All Files'), icon: 'warning', message: t('This changes all files in the selected folders, including those in subfolders. Do you want to continue?'),
    buttons: [{ id: 'change', label: t('Change All Files') }, { id: 'cancel', label: t('Cancel'), default: true, cancel: true }],
  })
  return button === 'change'
}

/** Settings of the storage provider for the selected files, and of the bucket they are in. */
export function StorageTab({ browser, items: refs, data, info }: TabProps) {
  const { engine } = window.duck
  const region = browser.capabilities.regions.find(r => r.id === data.location)
  const { epoch, run } = info
  const later = useDelayed()
  const [storageClass, setStorageClass] = useEdited(data.storageClass?.value ?? '', epoch)
  const single = refs.length === 1 && !isFolder(refs[0]!)
  // Of one file it is known that it is not encrypted; several may differ, and folders are not looked into.
  const none = single ? data.encryption?.options.find(o => o.algorithm === 'none') : undefined
  const setting = data.encryption?.value ?? none
  const [encryption, setEncryption] = useEdited(setting && settingKey(setting), epoch)
  const [versioning, setVersioning] = useEdited(data.versioning, epoch)
  const [lifecycle, setLifecycle] = useEdited(data.lifecycle?.value ?? {}, epoch)
  const [logging, setLogging] = useEdited(data.logging?.value, epoch)
  const [acceleration, setAcceleration] = useEdited(data.transferAcceleration, epoch)
  const [chosen, setChosen] = useState<string>()
  const first = refs[0]
  if (!first) return null
  const volume = volumeRef(first, browser.descriptor.volumesAtRoot)
  const addresses = refs.length === 1 ? data.urls?.filter(u => u.kind === 'signed') ?? [] : []
  const signed = addresses.find(u => u.label === chosen) ?? closest(addresses, browser.descriptor.id === 'b2' ? 7 : 1)
  const several = { value: '', label: single || refs.every(isFolder) ? t('Unknown') : t('(Multiple values)') }
  const allowed = async () => !refs.some(isFolder) || confirmFolders()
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
    const before = data.lifecycle?.value ?? {}
    // The rule also applies to files that exist already.
    const deletesMore = next.expirationDays !== undefined && next.expirationDays < (before.expirationDays ?? Infinity)
    later(closing => {
      if (!deletesMore) void run(() => engine.call('info.setLifecycle', browser.id, volume, next), closing)
      else if (!closing) void confirmExpiration(volume.path.slice(1) || browser.host.hostname, next.expirationDays!).then(ok => { if (ok) void run(() => engine.call('info.setLifecycle', browser.id, volume, next)); else setLifecycle(before) })
    })
  }
  return (
    <div className="ud-stack">
      {data.location && <Field label={t('Location:')} labelWidth={LABEL}><span className="ud-text">{region ? t(region.label) : data.location}</span></Field>}
      {signed && (
        <Field label={t('Pre-Signed URL:')} labelWidth={LABEL}>
          <div className="ud-stack">{addresses.length > 1 && <ComboBox width="100%" value={signed.label} items={addresses.map(u => ({ value: u.label, label: t(u.label) }))} onChange={setChosen} />}<UrlRow entry={signed} />{signed.expires !== undefined && <span>{t('Expires {0}', formatDateLong(signed.expires))}</span>}</div>
        </Field>
      )}
      {data.storageClass && (
        <Field label={t('Storage &Class:')} labelWidth={LABEL}>
          <ComboBox width="100%" value={storageClass} items={[...(storageClass ? [] : [several]), ...classes.map(c => ({ value: c.id, label: t(c.label) }))]}
            onChange={v => {
              if (v) void allowed().then(ok => { if (ok) { setStorageClass(v); void run(() => engine.call('info.setStorageClass', browser.id, refs, v)) } })
            }} />
        </Field>
      )}
      {data.encryption && (
        <Field label={t('&Encryption:')} labelWidth={LABEL}>
          <ComboBox width="100%" value={encryption ?? ''} items={[...(encryption ? [] : [several]), ...encryptions.map(o => ({ value: settingKey(o), label: t(o.label) }))]}
            onChange={v => {
              const option = encryptions.find(o => settingKey(o) === v)
              if (option) void allowed().then(ok => {
                if (!ok) return
                setEncryption(v)
                void run(() => engine.call('info.setEncryption', browser.id, refs, { algorithm: option.algorithm, ...(option.key && { key: option.key }) }))
              })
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
                {data.logging?.account && <div className="ud-text">{t('This setting applies to the whole storage account.')}</div>}
                <Field label={t('Log bucket:')} labelWidth={LABEL}>
                  <ComboBox width="100%" disabled={!logging.enabled} value={logging.target ?? ''} items={[...new Set([...(data.logging?.targets ?? []), ...(logging.target ? [logging.target] : [])])].map(b => ({ value: b, label: b }))} onChange={target => saveLogging({ ...logging, target })} />
                </Field>
                {!data.logging?.account && <Field label={t('Log prefix:')} labelWidth={LABEL}>
                  <CommitBox disabled={!logging.enabled} value={logging.prefix ?? ''} epoch={epoch} placeholder="logs/" onCommit={prefix => saveLogging({ enabled: logging.enabled, ...(logging.target && { target: logging.target }), ...(prefix && { prefix }) })} />
                </Field>}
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
