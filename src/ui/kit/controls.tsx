import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { FocusEvent, KeyboardEvent, PointerEvent } from 'react'
import { Icon } from '../icons/index.tsx'
import { FieldLabel, Submit, useFieldLabel } from './context.ts'
import { clamp, cx, parseLabel, plain, root, tabStops, trackPointer } from './dom.ts'
import { Glyph, RadioGlyph } from './glyph.tsx'
import { LabelText } from './label.tsx'
import type * as K from './types.ts'

export function Button(p: K.ButtonProps) {
  const submit = useContext(Submit)
  return <button {...root('k-button', p)} type={p.type ?? 'button'} disabled={p.disabled} autoFocus={p.autoFocus} onClick={e => { p.onClick?.(e); if (p.type === 'submit' && !e.defaultPrevented) submit?.() }} data-default={p.default ? '' : undefined}
    data-mnemonic={p.label && parseLabel(p.label).key} aria-label={!p.label && !p.children ? p.title : undefined}>
    <span className="k-button-in">
      {p.icon && <Icon name={p.icon} disabled={p.disabled} />}
      {p.label && <span className="k-label"><LabelText label={p.label} /></span>}
      {p.children}
    </span>
  </button>
}

export function CheckBox(p: K.CheckBoxProps) {
  const input = useRef<HTMLInputElement>(null)
  const mixed = p.checked === 'mixed'
  useLayoutEffect(() => { input.current!.indeterminate = mixed }, [mixed])
  return <label {...root(cx('k-check', p.disabled && 'k-disabled'), { ...p, id: undefined })} data-mnemonic={parseLabel(p.label).key}>
    <input id={p.id} ref={input} type="checkbox" checked={p.checked === true} disabled={p.disabled} aria-label={p.label ? undefined : p.title} onChange={e => p.onChange(mixed || e.target.checked)} />
    <span className={cx('k-box', mixed && 'k-mixed')}>{p.checked && <Glyph name="check" />}</span>
    {p.label && <span className="k-label k-focus"><LabelText label={p.label} /></span>}
  </label>
}

export function RadioGroup<T extends string>(p: K.RadioGroupProps<T>) {
  const name = useId()
  const label = useFieldLabel()
  return <div {...root(cx('k-radios', p.inline && 'k-inline'), p)} role="radiogroup" aria-labelledby={label}>
    {p.options.map(o => {
      const disabled = p.disabled || o.disabled
      const checked = o.value === p.value
      return <label key={o.value} className={cx('k-check', disabled && 'k-disabled')} data-mnemonic={parseLabel(o.label).key}>
        <input type="radio" name={name} checked={checked} disabled={disabled} onChange={() => p.onChange(o.value)} />
        <RadioGlyph checked={checked} disabled={disabled} />
        <span className="k-label k-focus"><LabelText label={o.label} /></span>
      </label>
    })}
  </div>
}

export function TextBox(p: K.TextBoxProps) {
  const label = useFieldLabel()
  // The value at focus time decides whether leaving the control commits a change.
  const committed = useRef(p.value)
  const commit = (text: string) => { if (text !== committed.current) { committed.current = text; p.onCommit?.(text) } }
  const shared = {
    id: p.id, value: p.value, disabled: p.disabled, readOnly: p.readOnly, placeholder: p.placeholder, autoFocus: p.autoFocus, spellCheck: false, 'aria-labelledby': label,
    onChange: (e: { target: { value: string } }) => p.onChange(e.target.value),
    onFocus: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => { committed.current = p.value; if (p.selectOnFocus) e.target.select() },
    onBlur: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => commit(e.target.value),
    onKeyDown: (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      p.onKeyDown?.(e)
      if (e.defaultPrevented || e.key !== 'Enter' || e.nativeEvent.isComposing || p.multiline || !p.onCommit) return
      e.preventDefault()
      committed.current = e.currentTarget.value
      p.onCommit(e.currentTarget.value)
    },
  }
  return <span {...root(cx('k-edit', p.multiline && 'k-multiline', p.disabled && 'k-disabled', p.readOnly && 'k-readonly'), { ...p, id: undefined, style: { width: p.width, ...p.style } })}>
    {p.multiline ? <textarea {...shared} rows={p.rows ?? 4} /> : <input {...shared} type={p.password ? 'password' : 'text'} />}
  </span>
}

/** Fires at once and then repeatedly while the button is held, with the delays of the up-down control. */
export function useRepeat(action: () => void) {
  const latest = useRef(action)
  useLayoutEffect(() => { latest.current = action })
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const stop = () => clearTimeout(timer.current)
  useEffect(() => stop, [])
  return {
    onPointerDown: (e: PointerEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      const tick = (delay: number) => { latest.current(); timer.current = setTimeout(tick, delay, 50) }
      tick(400)
    },
    onPointerUp: stop, onPointerLeave: stop, onPointerCancel: stop,
  }
}

export function SpinBox(p: K.SpinBoxProps) {
  const min = p.min ?? -Infinity
  const max = p.max ?? Infinity
  const step = p.step ?? 1
  const label = useFieldLabel()
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<string>()
  const set = (v: number) => { setDraft(undefined); const next = clamp(Number(v.toFixed(6)), min, max); if (next !== p.value) p.onChange(next) }
  const up = useRepeat(() => { input.current?.focus(); set(p.value + step) })
  const down = useRepeat(() => { input.current?.focus(); set(p.value - step) })
  const onKeyDown = (e: KeyboardEvent) => {
    const delta = { ArrowUp: step, ArrowDown: -step, PageUp: step * 10, PageDown: -step * 10 }[e.key]
    if (delta === undefined || e.altKey || e.ctrlKey) return
    e.preventDefault()
    set(p.value + delta)
  }
  return <span {...root(cx('k-edit k-spin', p.disabled && 'k-disabled'), { ...p, id: undefined, style: { width: p.width ?? 60, ...p.style } })}>
    <input id={p.id} ref={input} value={draft ?? String(p.value)} disabled={p.disabled} inputMode="decimal" role="spinbutton" aria-labelledby={label} aria-valuenow={p.value} aria-valuemin={p.min} aria-valuemax={p.max} spellCheck={false}
      onChange={e => {
        setDraft(e.target.value)
        const v = Number(e.target.value)
        if (e.target.value.trim() && Number.isFinite(v) && v >= min && v <= max && v !== p.value) p.onChange(v)
      }}
      onBlur={() => { if (draft !== undefined) { const v = Number(draft); if (draft.trim() && Number.isFinite(v)) set(v); else setDraft(undefined) } }}
      onKeyDown={onKeyDown} />
    <span className="k-updown" aria-hidden>
      <button type="button" tabIndex={-1} disabled={p.disabled} {...up}><Glyph name="spinUp" /></button>
      <button type="button" tabIndex={-1} disabled={p.disabled} {...down}><Glyph name="spinDown" /></button>
    </span>
  </span>
}

export function GroupBox(p: K.GroupBoxProps) {
  return <div {...root(cx('k-group', p.disabled && 'k-disabled'), p)} role="group" aria-label={plain(p.label)}>
    <div className="k-group-label"><span className="k-label"><LabelText label={p.label} /></span></div>
    {p.children}
  </div>
}

export function Field(p: K.FieldProps) {
  const id = useId()
  const row = useRef<HTMLDivElement>(null)
  return <div {...root(cx('k-field', p.disabled && 'k-disabled'), p)} ref={row}>
    <span id={id} className="k-field-label" style={{ width: p.labelWidth }} data-field="" data-mnemonic={parseLabel(p.label).key} onClick={() => tabStops(row.current!)[0]?.focus()}>
      <span className="k-label"><LabelText label={p.label} /></span>
    </span>
    <div className="k-field-content"><FieldLabel value={id}>{p.children}</FieldLabel></div>
  </div>
}

export function ProgressBar(p: K.ProgressBarProps) {
  const known = p.value !== undefined
  const value = clamp(p.value ?? 0, 0, 1)
  return <div {...root(cx('k-progress', !known && 'k-marquee'), { ...p, style: { width: p.width, ...p.style } })} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={known ? Math.round(value * 100) : undefined}>
    <div style={known ? { width: `round(up, ${(value * 100).toFixed(2)}%, var(--block))` } : undefined} />
  </div>
}

export function Separator(p: K.SeparatorProps) {
  return <div {...root(cx('k-separator', p.vertical && 'k-vertical'), p)} role="separator" aria-orientation={p.vertical ? 'vertical' : 'horizontal'} />
}

const THUMB = 11
export function Slider(p: K.SliderProps) {
  const label = useFieldLabel()
  const el = useRef<HTMLDivElement>(null)
  const span = p.max - p.min || 1
  const at = (v: number) => (clamp(v, p.min, p.max) - p.min) / span
  const step = Number.isInteger(p.min) && Number.isInteger(p.max) ? 1 : span / 100
  const set = (v: number) => { const next = clamp(step === 1 ? Math.round(v) : v, p.min, p.max); if (next !== p.value) p.onChange(next) }
  const onKeyDown = (e: KeyboardEvent) => {
    const page = Math.max(step, span / 5)
    const next = { ArrowRight: p.value + step, ArrowUp: p.value - step, ArrowLeft: p.value - step, ArrowDown: p.value + step, PageUp: p.value - page, PageDown: p.value + page, Home: p.min, End: p.max }[e.key]
    if (next === undefined || p.disabled || e.altKey || e.ctrlKey) return
    e.preventDefault()
    set(next)
  }
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || p.disabled) return
    e.preventDefault()
    el.current!.focus()
    const box = el.current!.getBoundingClientRect()
    const valueAt = (x: number) => p.min + (x - box.left - THUMB / 2) / (box.width - THUMB) * span
    const start = p.value
    // A click beside the thumb moves by a page, a drag of the thumb follows the pointer.
    if (!(e.target as Element).closest('.k-thumb')) { set(p.value + Math.sign(valueAt(e.clientX) - p.value) * Math.max(step, span / 5)); return }
    trackPointer(e, dx => set(start + dx / (box.width - THUMB) * span), cancelled => { if (cancelled) set(start) })
  }
  const ticks = p.ticks ?? 0
  return <div {...root(cx('k-slider', p.disabled && 'k-disabled'), p)} ref={el} role="slider" tabIndex={p.disabled ? -1 : 0} aria-disabled={p.disabled} aria-labelledby={label} aria-valuemin={p.min} aria-valuemax={p.max} aria-valuenow={p.value} onKeyDown={onKeyDown} onPointerDown={onPointerDown}>
    <div className="k-channel" />
    <svg className="k-thumb" style={{ left: `calc(${at(p.value) * 100}% - ${at(p.value) * THUMB}px)` }} width={11} height={21} viewBox="0 0 11 21" shapeRendering="crispEdges">
      <path fill="var(--dkshadow)" d="M0 0h11v16L5.500 21L0 16z" /><path fill="var(--highlight)" d="M0 0h10v1H1v15l4.500 4L5 21L0 16z" /><path fill="var(--shadow)" d="M9 1h1v15L5.500 20V19L9 15.500z" /><path fill="var(--face)" d="M1 1h8v14.500L5.500 19L1 15.500z" />
    </svg>
    {ticks > 1 && <div className="k-ticks">{Array.from({ length: ticks }, (_, i) => <i key={i} />)}</div>}
  </div>
}
