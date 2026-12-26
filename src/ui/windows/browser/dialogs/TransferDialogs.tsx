import { useState } from 'react'
import type { PathRef, RemoteItem } from '../../../../core/contracts/index.ts'
import { t } from '../../../../shared/i18n.ts'
import { Field, SpinBox, TextBox } from '../../../kit/index.ts'
import { PathField } from '../../shared/PathField.tsx'
import { cancelButton, PromptFrame } from '../../shared/PromptFrame.tsx'
import { nameList } from '../operations.ts'

/** Chooses the local side of a synchronisation; the direction is asked after both sides were compared. */
export function SynchronizeDialog({ directory, server, onClose }: { directory: PathRef; server: string; onClose: (local?: string) => void }) {
  const [local, setLocal] = useState('')
  return (
    <PromptFrame caption={t('Synchronize')} icon="sync" width={470} onClose={() => onClose()}
      message={t('Compare a folder on this computer with the folder on the server. You can choose the direction and the files before anything is changed.')}
      buttons={[{ label: t('Continue'), default: true, disabled: !local.trim(), onClick: () => onClose(local.trim()) }, cancelButton(() => onClose())]}>
      <div>
        <Field label={t('Server folder:')} labelWidth={90}><span className="ud-text">{`${server}:${directory.path}`}</span></Field>
        <Field label={t('&Local folder:')} labelWidth={90}><PathField value={local} onChange={setLocal} directory title={t('Synchronize')} /></Field>
      </div>
    </PromptFrame>
  )
}

const URL_PATTERN = /^[a-z][a-z\d+.-]*:\/\/[^/\s]+\/\S+/i
export function DownloadDialog({ onClose }: { onClose: (answer?: { url: string; folder?: string }) => void }) {
  const [url, setUrl] = useState('')
  const [folder, setFolder] = useState('')
  const valid = URL_PATTERN.test(url.trim())
  return (
    <PromptFrame caption={t('New Download')} icon="download" width={470} onClose={() => onClose()}
      message={t('Enter the complete address of the file, for example {0}. An address that ends with a slash downloads the folder.', 'ftp://ftp.example.net/pub/file.zip')}
      buttons={[{ label: t('Download'), default: true, disabled: !valid, onClick: () => onClose({ url: url.trim(), ...(folder.trim() && { folder: folder.trim() }) }) }, cancelButton(() => onClose())]}>
      <div>
        <Field label={t('&URL:')} labelWidth={70}><TextBox width="100%" autoFocus value={url} onChange={setUrl} /></Field>
        <Field label={t('&Save in:')} labelWidth={70}><PathField value={folder} onChange={setFolder} directory title={t('Download To')} placeholder={t('Default download folder')} /></Field>
      </div>
    </PromptFrame>
  )
}

export function RestoreDialog({ items, proposed, onClose }: { items: RemoteItem[]; proposed: number; onClose: (days?: number) => void }) {
  const [days, setDays] = useState(proposed)
  return (
    <PromptFrame caption={t('Restore')} icon="question" onClose={() => onClose()} message={t('Request a temporary copy of the archived files. It can take several hours until they are available.') + '\n\n' + nameList(items, 5)}
      buttons={[{ label: t('Restore'), default: true, onClick: () => onClose(days) }, cancelButton(() => onClose())]}>
      <Field label={t('Keep the copy for (&days):')}><SpinBox min={1} max={9999} value={days} onChange={setDays} /></Field>
    </PromptFrame>
  )
}
