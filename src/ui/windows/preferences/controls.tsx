import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { t } from '../../../shared/i18n.ts'
import { Button, CheckBox, ComboBox, Field, GroupBox, RadioGroup, SpinBox, TextBox } from '../../kit/index.ts'
import type { ComboItem } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { validatorOf } from './catalogue.ts'
import { usePref, usePrefs } from './store.ts'
import type { Validator } from './validate.ts'

/** Controls bound to one preference key `k`. Changes are applied at once. */
interface Bound { k: string; disabled?: boolean }
const LABEL_WIDTH = 150

export function Group({ label, children }: { label: string; children: ReactNode }) {
  return <GroupBox label={label}><div className="pref-group">{children}</div></GroupBox>
}

export function Hint({ children }: { children: ReactNode }) {
  return <div className="pref-hint">{children}</div>
}

/** `indent` shows that the option refines the one above. */
export function Check({ k, label, disabled, indent }: Bound & { label: string; indent?: boolean }) {
  const [value, set] = usePref(k)
  return <CheckBox className={indent ? 'pref-indent' : undefined} label={label} disabled={disabled} checked={value === 'true'} onChange={on => set(String(on))} />
}

export function Radio({ k, options, disabled, inline }: Bound & { options: { value: string; label: string }[]; inline?: boolean }) {
  const [value, set] = usePref(k)
  return <RadioGroup value={value} options={options} onChange={set} disabled={disabled} inline={inline} />
}

/** Drop-down list. A stored value that is not in the list is shown as it is. */
export function Choice({ k, label, items, disabled, width = 240, labelWidth = LABEL_WIDTH }: Bound & { label: string; items: ComboItem[]; width?: number; labelWidth?: number }) {
  const [value, set] = usePref(k)
  const all = items.some(i => i.value === value) ? items : [...items, { value, label: value }]
  return <Field label={label} labelWidth={labelWidth}><ComboBox value={value} items={all} onChange={set} disabled={disabled} width={width} /></Field>
}

/**
 * Text is checked while it is typed but saved when the box is left or Enter is pressed: half of a filter such as
 * `.*\.tmp` is valid too and would act on running transfers. Text that is not valid stays in the box and is not saved.
 */
export function useDraft(k: string, validate: Validator | undefined = validatorOf(k)) {
  const [value, set] = usePref(k)
  const prefs = usePrefs()
  const epoch = prefs.epoch()
  const [draft, setDraft] = useState<string>()
  useEffect(() => setDraft(undefined), [value, epoch])
  const commit = (text: string | undefined) => {
    if (text === undefined || validate?.(text)) return
    setDraft(undefined)
    if (text !== value) set(text)
  }
  // The keyboard can close the window or change the page without leaving the box.
  const save = useRef(() => {})
  useEffect(() => { save.current = () => commit(draft) })
  useEffect(() => {
    const run = () => save.current()
    prefs.drafts.add(run)
    return () => { prefs.drafts.delete(run); run() }
  }, [prefs])
  return {
    error: draft === undefined ? undefined : validate?.(draft),
    set,
    /** Properties of the text box. Line breaks only make long text easier to read. */
    box: {
      value: draft ?? value,
      onChange: (text: string) => setDraft(text.replace(/[\r\n]+/g, '')),
      onCommit: commit,
    },
  }
}

export function Problem({ text }: { text: string | undefined }) {
  return text ? <div className="pref-error" role="alert">{text}</div> : null
}

export function Text({ k, label, disabled, multiline, placeholder, width = '100%', labelWidth = LABEL_WIDTH, password, children }: Bound & { label: string; multiline?: boolean; placeholder?: string; width?: number | string; labelWidth?: number; password?: boolean; children?: ReactNode }) {
  const { box, error } = useDraft(k)
  return (
    <Field label={label} labelWidth={labelWidth}>
      <div className="pref-text">
        <div className="pref-row">
          <TextBox {...box} disabled={disabled} placeholder={placeholder} width={width} password={password} {...(multiline && { multiline: true, rows: 2 })} />
          {children}
        </div>
        <Problem text={error} />
      </div>
    </Field>
  )
}

export function Folder({ k, label, title, placeholder }: { k: string; label: string; title: string; placeholder: string }) {
  const { box, set } = useDraft(k)
  const browse = async () => {
    const [path] = await window.duck.shell.call('dialog.open', { title, directories: true, ...(box.value && { defaultPath: box.value }) })
    if (path) set(path)
  }
  return (
    <Field label={label} labelWidth={LABEL_WIDTH}>
      <div className="pref-row">
        <TextBox {...box} placeholder={placeholder} width="100%" />
        <Button label={t('Browse...')} onClick={() => { browse().catch(showError) }} />
      </div>
    </Field>
  )
}

/** `scale` converts from the unit shown to the unit stored, e.g. MB to bytes. */
export function Amount({ k, label, min, max, step, unit, scale = 1, disabled, labelWidth = LABEL_WIDTH }: Bound & { label: string; min: number; max: number; step?: number; unit?: string; scale?: number; labelWidth?: number }) {
  const [value, set] = usePref(k)
  return (
    <Field label={label} labelWidth={labelWidth}>
      <div className="pref-row">
        <SpinBox value={scale === 1 ? Number(value) : Math.round(Number(value) / scale)} min={min} max={max} step={step} disabled={disabled} width={70} onChange={n => set(String(n * scale))} />
        {unit && <span>{unit}</span>}
      </div>
    </Field>
  )
}

/** Options without an effect on this system are not shown. The Advanced page lists all of them. */
export const platform = (): string | undefined => document.documentElement.dataset.platform

/** Reads a boolean that enables other controls. */
export const useFlag = (k: string): boolean => usePrefs().get(k) === 'true'

/** Loads data once; `undefined` while loading. */
export function useLoaded<T>(load: () => Promise<T>, onError: (e: unknown) => void, deps: unknown[] = []): T | undefined {
  const [data, setData] = useState<T>()
  useEffect(() => {
    let current = true
    load().then(d => { if (current) setData(d) }, e => { if (current) onError(e) })
    return () => { current = false }
  }, deps)
  return data
}
