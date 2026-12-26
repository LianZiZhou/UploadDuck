import { useState } from 'react'
import type { PromptAnswers, PromptRequest } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, CheckBox, ProgressBar, visibleText } from '../../kit/index.ts'
import { errorText, showError } from './errors.ts'
import { cancelButton, PromptFrame } from './PromptFrame.tsx'

type Props<K extends keyof PromptAnswers> = { request: Extract<PromptRequest, { kind: K }>; onClose: (answer: PromptAnswers[K]) => void }

export function ConfirmPrompt({ request, onClose }: Props<'confirm'>) {
  const [suppress, setSuppress] = useState(false)
  const close = (ok: boolean) => onClose({ ok, ...(request.suppressKey && { suppress }) })
  const { other, cautious = false } = request
  return (
    <PromptFrame caption="UploadDuck" icon="warning" heading={t(request.title)} message={t(request.message)} onClose={() => close(false)}
      aside={request.suppressKey && <CheckBox label={t('&Do not show again')} checked={suppress} onChange={setSuppress} />}
      buttons={[
        { label: t(request.ok), default: !cautious, onClick: () => close(true) },
        ...(other ? [{ label: t(other), onClick: () => onClose({ ok: false, other: true }) }] : []),
        { label: t(request.cancel), default: cautious, onClick: () => close(false) },
      ]} />
  )
}

export function HostKeyPrompt({ request, onClose }: Props<'host-key'>) {
  const { hostname, port, type, fingerprint, changed } = request
  const [always, setAlways] = useState(!changed)
  const server = port === 22 ? hostname : `${hostname}:${port}`
  return (
    <PromptFrame width={460} icon={changed ? 'error' : 'question'} caption={changed ? t('Changed fingerprint') : t('Unknown fingerprint')}
      heading={changed ? t('The host key of {0} has changed.', server) : t('The host key of {0} is not known.', server)}
      message={changed
        ? t('Someone may be intercepting the connection, or the server was reinstalled. Only continue when the administrator of the server confirms the new fingerprint.')
        : t('Compare the fingerprint with the one published by the administrator of the server before you continue.')}
      onClose={() => onClose({ accept: false, always: false })}
      aside={<CheckBox label={t('&Remember this key')} checked={always} onChange={setAlways} />}
      // The safe answer is the default one when the key has changed.
      buttons={[
        { label: t('Allow'), default: !changed, onClick: () => onClose({ accept: true, always }) },
        { label: t('Deny'), default: changed, onClick: () => onClose({ accept: false, always: false }) },
      ]}>
      <dl className="ud-properties">
        <dt>{t('Key type:')}</dt><dd>{type}</dd>
        <dt>{t('Fingerprint:')}</dt><dd className="ud-mono">{fingerprint}</dd>
      </dl>
    </PromptFrame>
  )
}

export function TransferErrorPrompt({ request, onClose }: Props<'transfer-error'>) {
  const { title, message, detail } = errorText(request.error)
  return (
    <PromptFrame width={460} icon="error" caption={t('Transfer - {0}', request.transfer.name)} heading={title} message={detail ? `${message}\n${detail}` : message} onClose={() => onClose('cancel')}
      buttons={[
        { label: t('&Try Again'), onClick: () => onClose('retry') },
        { label: t('&Continue'), default: true, onClick: () => onClose('continue') },
        cancelButton(() => onClose('cancel')),
      ]}>
      <dl className="ud-properties"><dt>{t('File:')}</dt><dd>{visibleText(request.file)}</dd></dl>
      <div className="ud-text">{t('Continue skips this file and transfers the remaining files.')}</div>
    </PromptFrame>
  )
}

export function OAuthPrompt({ request, onClose }: Props<'oauth'>) {
  const { shell } = window.duck
  return (
    <PromptFrame caption={t('Login - {0}', request.provider)} icon="globe" heading={t('Waiting for the login in your web browser')}
      message={t('Log in to {0} in the web browser window that was opened and grant access. This dialog closes by itself when the login is complete.', request.provider)}
      onClose={() => onClose({ cancel: true })} buttons={[cancelButton(() => onClose({ cancel: true }))]}
      aside={
        <div className="ud-row">
          <Button label={t('&Open Again')} onClick={() => { shell.call('shell.openExternal', request.url).catch(showError) }} />
          <Button label={t('Copy &URL')} onClick={() => { shell.call('clipboard.writeText', request.url).catch(showError) }} />
        </div>
      }>
      <ProgressBar width="100%" />
    </PromptFrame>
  )
}
