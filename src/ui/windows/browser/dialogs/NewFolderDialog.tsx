import { useState } from 'react'
import { t, tn } from '../../../../shared/i18n.ts'
import { CheckBox, ComboBox, Field, ProgressBar, TextBox } from '../../../kit/index.ts'
import { cancelButton, PromptFrame } from '../../shared/PromptFrame.tsx'
import { nameProblem } from '../names.ts'
import type { FolderQuestion } from '../ui.ts'
import { MIN_PASSPHRASE, strength } from './strength.ts'

interface Base extends FolderQuestion { onClose: () => void }
type Props = Base & ({ vault: false; onCreate: (answer: { name: string; region?: string }) => void } | { vault: true; /** Whether the option to save is selected at first; undefined when passwords cannot be saved. */ save: boolean | undefined; onCreate: (answer: { name: string; passphrase: string; save: boolean; region?: string }) => void })
const LABEL = 110

/** New folder or bucket, and new Cryptomator vault. */
export function NewFolderDialog(p: Props) {
  const [name, setName] = useState(p.volume ? '' : p.vault ? t('New Vault') : t('New Folder'))
  const [region, setRegion] = useState(p.defaultRegion ?? p.regions[0]?.id ?? '')
  const [passphrase, setPassphrase] = useState('')
  const [repeated, setRepeated] = useState('')
  const [save, setSave] = useState(p.vault && p.save === true)
  const problem = nameProblem(name) ?? (p.exists(name) ? t('This name already exists.') : undefined)
  const secretProblem = !p.vault || !passphrase ? undefined
    : passphrase.length < MIN_PASSPHRASE ? tn(MIN_PASSPHRASE, 'The passphrase needs at least 1 character.', 'The passphrase needs at least {0} characters.')
    : repeated && repeated !== passphrase ? t('The passphrases do not match.') : undefined
  const ready = !problem && (!p.vault || (passphrase.length >= MIN_PASSPHRASE && passphrase === repeated))
  const create = () => {
    const base = { name, ...(p.regions.length && region ? { region } : {}) }
    if (p.vault) p.onCreate({ ...base, passphrase, save }); else p.onCreate(base)
  }
  const level = strength(passphrase)
  return (
    <PromptFrame caption={p.vault ? t('New Encrypted Vault') : p.volume ? t('New Volume') : t('New Folder')} icon={p.vault ? 'vault' : p.volume ? 'volume' : 'folder-new'} width={p.vault ? 460 : 400} onClose={p.onClose}
      message={p.vault ? t('Create a new Cryptomator vault in {0}. File names and contents are encrypted before they are uploaded.', p.directory.path) : p.volume ? t('Create a new volume. Many services require a unique name with lower-case letters, digits and hyphens.') : t('Create a new folder in {0}.', p.directory.path)}
      aside={p.vault && p.save !== undefined && <CheckBox label={t('&Save Password')} checked={save} onChange={setSave} />}
      buttons={[{ label: t('Create'), default: true, disabled: !ready, onClick: create }, cancelButton(p.onClose)]}>
      <div>
        <Field label={t('&Name:')} labelWidth={LABEL}><TextBox width="100%" value={name} autoFocus selectOnFocus onChange={setName} /></Field>
        {p.regions.length > 0 && <Field label={t('&Region:')} labelWidth={LABEL}><ComboBox width="100%" value={region} items={p.regions.map(r => ({ value: r.id, label: t(r.label) }))} onChange={setRegion} /></Field>}
        {p.vault && <>
          <Field label={t('&Passphrase:')} labelWidth={LABEL}><TextBox width="100%" password value={passphrase} onChange={setPassphrase} /></Field>
          <Field label={t('S&trength:')} labelWidth={LABEL}><ProgressBar width={140} value={level.value} /><span>{t(level.label)}</span></Field>
          <Field label={t('&Confirm:')} labelWidth={LABEL}><TextBox width="100%" password value={repeated} onChange={setRepeated} /></Field>
        </>}
      </div>
      {p.vault && <div className="ud-text">{t('Files cannot be recovered without the passphrase. Keep it in a safe place.')}</div>}
      {(problem && name !== '' ? problem : secretProblem) && <div className="ud-text" role="alert">{(name !== '' ? problem : undefined) ?? secretProblem}</div>}
    </PromptFrame>
  )
}
