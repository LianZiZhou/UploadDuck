import { useEffect, useState } from 'react'
import type { Choice, UrlEntry } from '../../../../core/contracts/index.ts'
import { t, tn } from '../../../../shared/i18n.ts'
import { Button, CheckBox, ComboBox, Field, ListView, ProgressBar, SpinBox, TextBox } from '../../../kit/index.ts'
import { formatDate } from '../../shared/format.ts'
import { showError } from '../../shared/errors.ts'
import { PromptFrame } from '../../shared/PromptFrame.tsx'
import { displayName } from '../items.ts'
import type { ShareRequest } from '../ui.ts'

const DAY = 86_400_000
const LABEL = 100
const LONGEST = 3650
/** Shorter terms are refused by the servers. */
const MIN_QUERY = 3
const TYPING_MS = 300

/** Servers with many accounts do not list them but answer searches. */
function RecipientSearch({ find, recipient, onChange }: { find: (query: string) => Promise<Choice[]>; recipient: string; onChange: (id: string, searching: boolean) => void }) {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<Choice[]>()
  const term = query.trim()
  useEffect(() => {
    setFound(undefined)
    onChange('', term !== '')
    if (term.length < MIN_QUERY) return
    let current = true
    const timer = setTimeout(() => { find(term).then(list => { if (current) setFound(list) }, e => { if (current) void showError(e) }) }, TYPING_MS)
    return () => { current = false; clearTimeout(timer) }
  }, [term])
  return (
    <>
      <Field label={t('Share &with:')} labelWidth={LABEL}><TextBox width="100%" value={query} onChange={setQuery} placeholder={t('Everyone with the link')} /></Field>
      {term !== '' && (
        <ListView<Choice> style={{ height: 90, marginTop: 5 }} headerHidden rows={found ?? []} rowKey={c => c.id} columns={[{ id: 'name', label: '', width: 380, render: c => c.label }]}
          emptyText={term.length < MIN_QUERY ? tn(MIN_QUERY, 'Enter at least 1 character.', 'Enter at least {0} characters.') : found ? t('Nobody was found.') : t('Searching...')}
          selection={new Set(recipient ? [recipient] : [])} onSelectionChange={keys => onChange([...keys][0] ?? '', true)} />
      )}
    </>
  )
}

/** Creates a link to a file (Share) or an upload link to a folder (Request Files) and shows it. */
export function ShareDialog({ item, direction, password: canProtect, maxDays = LONGEST, search, recipients, create, copy, open, onClose }: ShareRequest & { onClose: () => void }) {
  const [people, setPeople] = useState<Choice[]>([])
  const [recipient, setRecipient] = useState('')
  const [protect, setProtect] = useState(false)
  const [password, setPassword] = useState('')
  const [limited, setLimited] = useState(false)
  const [days, setDays] = useState(Math.min(7, maxDays))
  const [working, setWorking] = useState(false)
  const [link, setLink] = useState<UrlEntry>()
  /** A name was typed. Without a choice from the results the link would be open to everyone. */
  const [searching, setSearching] = useState(false)
  useEffect(() => { if (!search) recipients().then(setPeople, e => void showError(e)) }, [])
  async function submit() {
    if (working) return
    if (link) { copy(link.url); onClose(); return }
    setWorking(true)
    try {
      setLink(await create({ ...(protect && password && { password }), ...(limited && { expires: Date.now() + days * DAY }), ...(recipient && { recipient }) }))
      setPassword('')
    } catch (e) { void showError(e) } finally { setWorking(false) }
  }
  const name = displayName(item)
  const expiry = !link ? '' : link.expires ? t('The link expires on {0}.', formatDate(link.expires)) : limited ? t('The server did not set an expiry date for this link.') : t('The link does not expire.')
  return (
    <PromptFrame caption={direction === 'download' ? t('Share') : t('Request Files')} icon="share" width={460} onClose={onClose}
      message={link ? t('The link to {0} is ready.', name) : direction === 'download' ? t('Create a link that gives others access to {0}.', name) : t('Create a link that lets others upload files to {0}.', name)}
      buttons={link
        ? [{ label: t('&Copy and Close'), default: true, onClick: () => void submit() }, { label: t('Close'), onClick: onClose }]
        : [{ label: t('Create Link'), default: true, disabled: working || (protect && !password) || (searching && !recipient), onClick: () => void submit() }, { label: t('Cancel'), onClick: onClose }]}>
      {link ? <>
        <TextBox width="100%" readOnly autoFocus selectOnFocus value={link.url} onChange={() => {}} />
        <div className="ud-row"><div className="ud-grow ud-text">{expiry}</div><Button label={t('&Open in Browser')} icon="globe" onClick={() => open(link.url)} /></div>
      </> : <div>
        {search && <RecipientSearch find={recipients} recipient={recipient} onChange={(id, typed) => { setRecipient(id); setSearching(typed) }} />}
        {people.length > 0 && <Field label={t('Share &with:')} labelWidth={LABEL}><ComboBox width="100%" value={recipient} items={[{ value: '', label: t('Everyone with the link') }, ...people.map(c => ({ value: c.id, label: t(c.label) }))]} onChange={setRecipient} /></Field>}
        {canProtect && <div className="k-field"><CheckBox style={{ width: LABEL }} label={t('&Password:')} checked={protect} onChange={setProtect} /><TextBox style={{ flex: 1 }} password value={password} disabled={!protect} onChange={setPassword} /></div>}
        {maxDays > 0 && <div className="k-field"><CheckBox style={{ width: LABEL }} label={t('&Expires after:')} checked={limited} onChange={setLimited} /><SpinBox min={1} max={Math.min(maxDays, LONGEST)} value={days} disabled={!limited} onChange={setDays} /><span style={{ paddingTop: 4 }}>{t('days')}</span></div>}
        {working && <ProgressBar width="100%" style={{ marginTop: 8 }} />}
      </div>}
    </PromptFrame>
  )
}
