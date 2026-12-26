import { useMemo, useState } from 'react'
import { DEFAULTS } from '../../../../shared/defaults.ts'
import { t } from '../../../../shared/i18n.ts'
import { Button, CheckBox, ComboBox, Dialog, Field, ListView, TextBox, showContextMenu, showDialog } from '../../../kit/index.ts'
import type { Column } from '../../../kit/index.ts'
import { AUTOMATIC, ENUMS, describeKey, isSecret, kindOf, validatorOf } from '../catalogue.ts'
import { Hint, Problem } from '../controls.tsx'
import { usePrefs } from '../store.ts'
import type { PrefStore } from '../store.ts'

/** Text for a missing value. */
const nothing = (key: string) => AUTOMATIC.includes(key) ? t('(automatic)') : t('(empty)')

/** Searches keys, values and descriptions. Secrets are only found by their key. */
export function filterKeys(store: Pick<PrefStore, 'keys' | 'get' | 'modified'>, query: string, modifiedOnly: boolean): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return store.keys().sort().filter(key => {
    if (modifiedOnly && !store.modified(key)) return false
    const text = `${key}\n${isSecret(key) ? '' : store.get(key)}\n${describeKey(key)}`.toLowerCase()
    return words.every(w => text.includes(w))
  })
}

/** `name` is given when an existing key is edited. */
function EditDialog({ name, value, onClose }: { name?: string; value: string; onClose: (result?: { key: string; value: string }) => void }) {
  const [key, setKey] = useState(name ?? '')
  const [text, setText] = useState(value)
  const values = kindOf(key) === 'boolean' ? ['true', 'false'] : ENUMS[key]
  const keyError = name === undefined && key !== '' && !/^[\w-]+(\.[\w-]+)+$/.test(key.trim()) ? t('A key consists of words separated by dots, for example connection.retry.') : undefined
  const error = keyError ?? validatorOf(key)?.(text)
  const submit = () => { if (key && !error) onClose({ key: key.trim(), value: text }) }
  return (
    <Dialog
      caption={name === undefined ? t('New Option') : t('Edit Option')} icon="advanced" width={420} onClose={() => onClose()} onSubmit={submit}
      footer={<><Button label={t('OK')} default disabled={!key || !!error} onClick={submit} /><Button label={t('Cancel')} onClick={() => onClose()} /></>}
    >
      <div className="pref-group">
        <Field label={t('Key:')} labelWidth={60}><TextBox value={key} onChange={setKey} readOnly={name !== undefined} autoFocus={name === undefined} width="100%" /></Field>
        <Field label={t('Value:')} labelWidth={60}>
          {values ? <ComboBox value={text} items={values.map(v => ({ value: v, label: v || nothing(key) }))} onChange={setText} width={200} />
            : <TextBox value={text} onChange={setText} autoFocus={name !== undefined} selectOnFocus width="100%" password={isSecret(key)} />}
        </Field>
        <Hint>{describeKey(key)}</Hint>
        {name !== undefined && (DEFAULTS[name] !== undefined || AUTOMATIC.includes(name)) && <Hint>{t('Default: {0}', DEFAULTS[name] || nothing(name))}</Hint>}
        <Problem text={error} />
      </div>
    </Dialog>
  )
}

export function AdvancedPage() {
  const prefs = usePrefs()
  const [query, setQuery] = useState('')
  const [modifiedOnly, setModifiedOnly] = useState(false)
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  const version = prefs.version()
  const keys = useMemo(() => filterKeys(prefs, query, modifiedOnly), [prefs, version, query, modifiedOnly])
  const selected = keys.filter(k => selection.has(k))
  const one = selected.length === 1 ? selected[0] : undefined

  const edit = async (key?: string) => {
    const result = await showDialog<{ key: string; value: string } | undefined>(close => <EditDialog {...(key !== undefined && { name: key })} value={key === undefined ? '' : prefs.get(key)} onClose={close} />)
    if (!result) return
    prefs.set(result.key, result.value)
    setSelection(new Set([result.key]))
  }
  /** Double click flips switches at once, like the option editors of web browsers. */
  const activate = (key: string) => {
    if (kindOf(key) === 'boolean') prefs.set(key, prefs.get(key) === 'true' ? 'false' : 'true'); else void edit(key)
  }
  const resettable = selected.filter(k => prefs.modified(k))
  const reset = () => prefs.reset(resettable)
  const columns: Column<string>[] = [
    { id: 'key', label: t('Key'), width: 250, render: k => prefs.modified(k) ? <b>{k}</b> : k },
    { id: 'value', label: t('Value'), width: 150, render: k => isSecret(k) && prefs.get(k) ? '••••••' : prefs.get(k) || (AUTOMATIC.includes(k) ? <span className="pref-nothing">{nothing(k)}</span> : '') },
    { id: 'state', label: t('Status'), width: 80, render: k => prefs.modified(k) ? t('Changed') : t('Default') },
  ]
  return (
    <div className="pref-list-page">
      <div className="pref-row">
        <TextBox value={query} onChange={setQuery} placeholder={t('Search')} width="100%" autoFocus />
        <CheckBox label={t('Modified &only')} checked={modifiedOnly} onChange={setModifiedOnly} />
      </div>
      <ListView
        className="pref-list" rows={keys} rowKey={k => k} columns={columns} selection={selection} onSelectionChange={setSelection} multiple onActivate={activate}
        onKeyDown={e => {
          if (e.key === 'F2' && one) void edit(one)
          else if (e.key === 'Delete') reset()
          else return
          e.preventDefault()
        }}
        onContextMenu={(e, key) => {
          e.preventDefault()
          if (key === undefined) return
          const targets = selection.has(key) ? selected : [key]
          setSelection(new Set(targets))
          void showContextMenu(e, [
            { label: t('&Edit...'), icon: 'edit', shortcut: 'F2', default: true, disabled: targets.length > 1, onClick: () => { void edit(key) } },
            { label: t('&Restore Default'), shortcut: 'Del', disabled: !targets.some(k => prefs.modified(k)), onClick: () => prefs.reset(targets) },
            { separator: true },
            { label: t('&Copy'), icon: 'copy', onClick: () => { void window.duck.shell.call('clipboard.writeText', targets.map(k => isSecret(k) ? k : `${k}=${prefs.get(k)}`).join('\n')) } },
          ])
        }}
        emptyText={t('No option matches the search.')}
      />
      <div className="pref-description">{one ? describeKey(one) || t('No description available.') : t('These options are meant for experienced users. Changed options are shown in bold.')}</div>
      <div className="pref-row">
        <Button label={t('&New...')} onClick={() => { void edit() }} />
        <Button label={t('&Edit...')} disabled={!one} onClick={() => { void edit(one) }} />
        <Button label={t('&Restore Default')} disabled={!resettable.length} onClick={reset} />
      </div>
    </div>
  )
}
