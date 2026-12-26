import { useState } from 'react'
import { t } from '../../../shared/i18n.ts'
import { CheckBox, Field, showDialog, TextBox } from '../../kit/index.ts'
import { cancelButton, PromptFrame } from './PromptFrame.tsx'

export interface TextQuestion {
  title: string
  message: string
  value?: string
  /** Hidden input. */
  secret?: boolean
  /** Offers to save the secret. */
  save?: boolean
  /** The option to save is selected at first. */
  saveDefault?: boolean
  /** Adds a Skip button that answers with an empty text. */
  optional?: boolean
  /** The secret has to be typed twice. */
  confirmSecret?: boolean
  icon?: string
  ok?: string
  /** Returns what is wrong with the input, already translated. */
  validate?: (value: string) => string | undefined
}
export type TextAnswer = { value: string; save?: boolean } | null

export function TextDialog({ title, message, value: initial = '', secret, save, saveDefault = false, optional, confirmSecret, icon, ok, validate, onClose }: TextQuestion & { onClose: (answer: TextAnswer) => void }) {
  const [value, setValue] = useState(initial)
  const [repeated, setRepeated] = useState('')
  const [keep, setKeep] = useState(saveDefault)
  const mismatch = Boolean(confirmSecret) && value !== repeated
  const problem = value ? validate?.(value) ?? (mismatch && repeated ? t('The passphrases do not match.') : undefined) : undefined
  const answer = (text: string) => onClose({ value: text, ...(save && { save: keep && text !== '' }) })
  const input = <TextBox width="100%" value={value} password={secret} autoFocus selectOnFocus onChange={setValue} />
  return (
    <PromptFrame caption={title} icon={icon ?? (secret ? 'key' : 'question')} message={message} onClose={() => onClose(null)}
      aside={save && <CheckBox label={t('&Save Password')} checked={keep} onChange={setKeep} />}
      buttons={[
        { label: ok ?? t('OK'), default: true, disabled: !value || mismatch || Boolean(problem), onClick: () => answer(value) },
        ...(optional ? [{ label: t('Skip'), onClick: () => answer('') }] : []),
        cancelButton(() => onClose(null)),
      ]}>
      {confirmSecret ? (
        <>
          <Field label={t('Passphrase:')} labelWidth={110}>{input}</Field>
          <Field label={t('Confirm Passphrase:')} labelWidth={110}><TextBox width="100%" value={repeated} password={secret} onChange={setRepeated} /></Field>
        </>
      ) : input}
      {problem && <div className="ud-text" role="alert">{problem}</div>}
    </PromptFrame>
  )
}

/** Asks for one line of text. Resolves with null when canceled. */
export function askText(question: TextQuestion): Promise<TextAnswer> {
  return showDialog<TextAnswer>(close => <TextDialog {...question} onClose={close} />)
}
