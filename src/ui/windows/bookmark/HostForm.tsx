import { useEffect, useMemo, useState } from 'react'
import type { FtpConnectMode, TransferConnectionMode } from '../../../core/contracts/index.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, CheckBox, ComboBox, Field, Icon, Separator, showMessageBox, TextBox } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { CERTIFICATE_FILTERS, KEY_FILTERS, keyTexts, PathField } from '../shared/PathField.tsx'
import { protocolItems, protocolKey } from '../shared/protocols.ts'
import { ENCODINGS, oauthHint, parseLabels, problemOf } from './draft.ts'
import { useHostUrl, useReachability, type HostDraft, type SuggestedField } from './useHostDraft.ts'

const LABEL = 112
const DOTS = '\u2022'.repeat(8)

export interface StoredPassword {
  /** Undefined until it is known. */
  exists: boolean | undefined
  /** The last password was not accepted by the credential store. */
  refused: boolean
  commit(): void
  forget(): void
}

/** All settings of a host, shown as far as its protocol descriptor allows them to be configured. */
export function HostForm({ draft, nickname, stored, onSubmit }: {
  draft: HostDraft
  /** Shows the settings that only bookmarks have. */
  nickname?: boolean
  /** Password in the credential store. Without it the password is only used for one connection. */
  stored?: StoredPassword
  /** Enter in the server field, which would only apply the URL otherwise. */
  onSubmit?: () => void
}) {
  const { host, descriptor: d, protocols, change } = draft
  const [more, setMore] = useState(false)
  const [labels, setLabels] = useState<string>()
  const url = useHostUrl(host)
  const reachability = useReachability(host, d)
  const items = useMemo(() => protocolItems(protocols), [protocols])
  const zones = useMemo(() => ['UTC', ...Intl.supportedValuesOf('timeZone').filter(z => z !== 'UTC')].map(z => ({ value: z, label: z })), [])
  useEffect(() => { window.duck.engine.call('prefs.all').then(p => setMore(p['bookmark.toggle.options'] === 'true'), () => {}) }, [])
  if (!host || !d) return null

  const toggle = () => { setMore(!more); window.duck.engine.call('prefs.set', 'bookmark.toggle.options', String(!more)).catch(showError) }
  // An empty form is not a mistake yet.
  const problem = draft.touched || host.nickname || host.hostname ? problemOf(host, d) : undefined
  const alert = problem ? t(problem) : reachability.state === 'unreachable' ? reachability.reason ? t(reachability.reason) : t('The server cannot be reached.') : undefined
  const explain = () => void showMessageBox({
    caption: t('Reachability'), icon: 'warning', message: alert ?? '', ...(!problem && { detail: t('Check the server name, the port, and your network connection.') }),
    buttons: [{ id: 'ok', label: t('OK'), default: true, cancel: true }],
  })
  const anonymous = Boolean(host.anonymous)
  const key = keyTexts(d.category)
  const hint = oauthHint(d)
  const byDefault = { value: '', label: t('Default') }
  const suggestion = (field: SuggestedField) => draft.suggested.has(field) && 'ud-suggested'

  return (
    <div className="ud-stack">
      <ComboBox width="100%" value={protocolKey(d)} items={items} onChange={draft.selectProtocol} />
      <Separator />
      {nickname && <Field label={t('&Nickname:')} labelWidth={LABEL}><TextBox width="100%" value={host.nickname ?? ''} placeholder={d.defaultNickname ?? host.hostname} onChange={v => change({ nickname: v })} /></Field>}
      <Field label={t('S&erver:')} labelWidth={LABEL}>
        <div className="ud-row">
          <div className="ud-grow">
            <TextBox width="100%" value={draft.server} disabled={!d.hostnameConfigurable} placeholder={d.hostnamePlaceholder ?? d.defaultHostname} autoFocus={!nickname && d.hostnameConfigurable}
              onChange={draft.setServer} onCommit={() => void draft.settle().then(draft.suggest)} onKeyDown={e => { if (onSubmit && e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); onSubmit() } }} />
          </div>
          <span>{t('Port:')}</span>
          <TextBox className={`ud-port ${suggestion('port') || ''}`} width={48} value={host.port > 0 ? String(host.port) : ''} disabled={!d.portConfigurable} onChange={v => { if (/^\d*$/.test(v)) change({ port: Number(v) }) }} />
        </div>
      </Field>
      <Field label={t('URL:')} labelWidth={LABEL}>
        <div className="ud-row" style={{ minHeight: 20 }}>
          <span className="ud-ellipsis" data-tip={url}>{url}</span>
          {alert && <button type="button" className="ud-alert" data-tip={alert} aria-label={alert} onClick={explain}><Icon name="warning" /></button>}
        </div>
      </Field>
      {d.usernameConfigurable && (
        <Field label={t('&Username:')} labelWidth={LABEL}>
          <TextBox className={suggestion('username') || undefined} width="100%" value={anonymous ? 'anonymous' : host.username ?? ''} disabled={anonymous} placeholder={d.usernamePlaceholder && t(d.usernamePlaceholder)} onChange={v => change({ username: v })} />
        </Field>
      )}
      {d.passwordConfigurable && (
        <Field label={t('&Password:')} labelWidth={LABEL}>
          <div className="ud-row">
            <div className="ud-grow"><TextBox width="100%" password value={anonymous ? '' : draft.password} disabled={anonymous} placeholder={stored ? stored.exists ? DOTS : stored.exists === false ? t('Not saved') : '' : d.passwordPlaceholder && t(d.passwordPlaceholder)} onChange={draft.setPassword} onCommit={stored?.commit} /></div>
            {stored && <Button label={t('Forget')} title={t('Delete the saved password')} disabled={anonymous || !stored.exists} onClick={stored.forget} />}
          </div>
        </Field>
      )}
      {stored?.refused && <Field label="" labelWidth={LABEL}><span role="alert">{t('The password was not saved. Saving passwords may be switched off in the preferences.')}</span></Field>}
      {draft.suggested.size > 0 && <Field label="" labelWidth={LABEL}><span>{host.protocol.startsWith('s3') ? t('Suggested by the configuration of the AWS CLI.') : t('Suggested by the configuration of OpenSSH.')}</span></Field>}
      {d.anonymousConfigurable && (
        <Field label="" labelWidth={LABEL}>
          <CheckBox label={t('&Anonymous Login')} checked={anonymous} onChange={on => change({ anonymous: on || undefined, username: on ? 'anonymous' : undefined })} />
        </Field>
      )}
      {hint && <Field label="" labelWidth={LABEL}><span>{t(hint)}</span></Field>}
      <div className="ud-row"><div className="ud-grow"><Separator /></div><Button label={more ? t('<< Fewer &Options') : t('More &Options >>')} onClick={toggle} /></div>
      {more && (
        <>
          {d.identityConfigurable && (
            <Field label={key.label} labelWidth={LABEL}>
              <PathField className={suggestion('identityFile') || undefined} title={key.title} filters={KEY_FILTERS} value={host.identityFile ?? ''} onChange={v => change({ identityFile: v })} />
            </Field>
          )}
          {d.certificateConfigurable && (
            <Field label={t('&Client Certificate:')} labelWidth={LABEL}>
              <PathField title={t('Select the client certificate')} filters={CERTIFICATE_FILTERS} value={host.clientCertificate ?? ''} onChange={v => change({ clientCertificate: v })} />
            </Field>
          )}
          {d.pathConfigurable && <Field label={t('Pat&h:')} labelWidth={LABEL}><TextBox width="100%" value={host.defaultPath ?? ''} placeholder={d.defaultPath} onChange={v => change({ defaultPath: v })} /></Field>}
          {d.webUrlConfigurable && <Field label={t('&Web URL:')} labelWidth={LABEL}><TextBox width="100%" value={host.webUrl ?? ''} placeholder={host.hostname && `http://${host.hostname}`} onChange={v => change({ webUrl: v })} /></Field>}
          <Field label={t('&Download Folder:')} labelWidth={LABEL}>
            <PathField directory title={t('Select the download folder')} placeholder={t('Default')} value={host.downloadFolder ?? ''} onChange={v => change({ downloadFolder: v })} />
          </Field>
          <Field label={t('&Transfer Files:')} labelWidth={LABEL}>
            <ComboBox width="100%" value={host.transferMode ?? ''} onChange={v => change({ transferMode: v as TransferConnectionMode })}
              items={[byDefault, { value: 'multiple', label: t('Open multiple connections') }, { value: 'single', label: t('Open single connection') }, { value: 'browser', label: t('Use browser connection') }]} />
          </Field>
          {d.ftpModeConfigurable && (
            <Field label={t('Connect &Mode:')} labelWidth={LABEL}>
              <ComboBox width="100%" value={host.ftpConnectMode ?? 'default'} onChange={v => change({ ftpConnectMode: v === 'default' ? undefined : v as FtpConnectMode })}
                items={[{ value: 'default', label: t('Default') }, { value: 'active', label: t('Active') }, { value: 'passive', label: t('Passive') }]} />
            </Field>
          )}
          {d.encodingConfigurable && (
            <Field label={t('Encod&ing:')} labelWidth={LABEL}>
              <ComboBox width="100%" value={host.encoding ?? ''} items={[byDefault, ...ENCODINGS.map(e => ({ value: e, label: e }))]} onChange={v => change({ encoding: v })} />
            </Field>
          )}
          {d.timezoneConfigurable && (
            <Field label={t('Time&zone:')} labelWidth={LABEL}>
              <ComboBox width="100%" value={host.timezone ?? ''} items={[{ value: '', label: t('Auto') }, ...zones]} onChange={v => change({ timezone: v })} />
            </Field>
          )}
          {d.regions && d.regions.length > 0 && (
            <Field label={t('&Region:')} labelWidth={LABEL}>
              <ComboBox width="100%" value={host.region ?? ''} items={[byDefault, ...d.regions.map(r => ({ value: r, label: r }))]} onChange={v => change({ region: v })} />
            </Field>
          )}
          {d.regionLabel && !d.regions?.length && <Field label={`${t(d.regionLabel)}:`} labelWidth={LABEL}><TextBox width="100%" value={host.region ?? ''} placeholder={d.region ?? t('Default')} onChange={v => change({ region: v.trim() })} /></Field>}
          {d.roleConfigurable && <Field label={t('Role ARN:')} labelWidth={LABEL}><TextBox width="100%" value={host.role ?? ''} placeholder="arn:aws:iam::123456789012:role/name" onChange={v => change({ role: v })} /></Field>}
          {d.kerberosConfigurable && <Field label={t('Kerberos Realm:')} labelWidth={LABEL}><TextBox width="100%" value={host.kerberosRealm ?? ''} placeholder="EXAMPLE.NET" onChange={v => change({ kerberosRealm: v })} /></Field>}
          {nickname && (
            <>
              <Field label={t('&Labels:')} labelWidth={LABEL}>
                <TextBox width="100%" value={labels ?? host.labels?.join(', ') ?? ''} placeholder={t('Separated by commas')} onChange={v => { setLabels(v); change({ labels: parseLabels(v) }) }} onCommit={() => setLabels(undefined)} />
              </Field>
              <Field label={t('Note&s:')} labelWidth={LABEL}><TextBox width="100%" multiline rows={4} value={host.comment ?? ''} onChange={v => change({ comment: v })} /></Field>
            </>
          )}
          <Field label="" labelWidth={LABEL}><CheckBox label={t('Read onl&y')} checked={Boolean(host.readOnly)} onChange={on => change({ readOnly: on || undefined })} /></Field>
        </>
      )}
    </div>
  )
}
