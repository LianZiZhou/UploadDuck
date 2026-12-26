import { useEffect, useState } from 'react'
import type { Credentials } from '../../../core/contracts/index.ts'
import type { PromptRequest } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { CheckBox, ComboBox, Field, TextBox } from '../../kit/index.ts'
import { loginAnswer, type LoginState } from './loginAnswer.ts'
import { CERTIFICATE_FILTERS, KEY_FILTERS, keyTexts, PathField } from './PathField.tsx'
import { cancelButton, PromptFrame } from './PromptFrame.tsx'
import { protocolIcon } from './protocols.ts'

/** The protocols name their fields without a colon. */
const fieldLabel = (label: string): string => /\p{P}$/u.test(label) ? t(label) : t('{0}:', t(label))

export function LoginDialog({ request, onClose }: { request: Extract<PromptRequest, { kind: 'login' }>; onClose: (answer: Credentials | null) => void }) {
  const { host, descriptor, prompt } = request
  const { fields } = prompt
  const choices = fields.username?.choices
  const [state, setState] = useState<LoginState>({
    username: fields.username?.value ?? choices?.[0]?.id ?? host.username ?? '', password: '', anonymous: Boolean(fields.anonymous && host.anonymous),
    identityFile: host.identityFile ?? '', clientCertificate: host.clientCertificate ?? '', save: false,
  })
  const set = (change: Partial<LoginState>) => setState(s => ({ ...s, ...change }))
  useEffect(() => {
    if (fields.save) window.duck.engine.call('prefs.all').then(p => set({ save: p['connection.login.keychain'] !== 'false' }), () => {})
  }, [])

  const incomplete = Boolean(fields.username) && !state.anonymous && !state.username.trim()
  const label = { labelWidth: 110 }
  const key = keyTexts(descriptor.category)
  return (
    <PromptFrame caption={t('Login - {0}', host.nickname || host.hostname)} icon={protocolIcon(descriptor)} heading={t(prompt.title)} message={t(prompt.reason)} width={440}
      onClose={() => onClose(null)}
      buttons={[{ label: t('Login'), default: true, disabled: incomplete, onClick: () => onClose(loginAnswer(fields, state)) }, cancelButton(() => onClose(null))]}
      aside={fields.save && <CheckBox label={t('&Save Password')} checked={state.save && !state.anonymous} disabled={state.anonymous} onChange={save => set({ save })} />}>
      {fields.username && (
        <Field label={fieldLabel(fields.username.label)} {...label}>
          {choices
            ? <ComboBox width="100%" value={state.username} items={choices.map(c => ({ value: c.id, label: c.label }))} onChange={username => set({ username })} />
            : <TextBox width="100%" value={state.anonymous ? 'anonymous' : state.username} disabled={state.anonymous} autoFocus={!state.username} placeholder={descriptor.usernamePlaceholder && t(descriptor.usernamePlaceholder)} onChange={username => set({ username })} />}
        </Field>
      )}
      {fields.password && (
        <Field label={fieldLabel(fields.password.label)} {...label}>
          <TextBox width="100%" value={state.anonymous ? '' : state.password} password={fields.password.secret !== false} disabled={state.anonymous}
            autoFocus={!fields.username || Boolean(state.username)} onChange={password => set({ password })} />
        </Field>
      )}
      {fields.anonymous && <Field label="" {...label}><CheckBox label={t('&Anonymous Login')} checked={state.anonymous} onChange={anonymous => set({ anonymous })} /></Field>}
      {fields.identity && (
        <Field label={key.label} {...label}>
          <PathField title={key.title} filters={KEY_FILTERS} disabled={state.anonymous} value={state.identityFile} onChange={identityFile => set({ identityFile })} />
        </Field>
      )}
      {fields.certificate && (
        <Field label={t('Client Certificate:')} {...label}>
          <PathField title={t('Select the client certificate')} filters={CERTIFICATE_FILTERS} disabled={state.anonymous} value={state.clientCertificate} onChange={clientCertificate => set({ clientCertificate })} />
        </Field>
      )}
    </PromptFrame>
  )
}
