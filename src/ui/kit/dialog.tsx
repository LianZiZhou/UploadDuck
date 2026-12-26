import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react'
import { t } from '../../shared/i18n.ts'
import { Submit } from './context.ts'
import { clamp, focusFirst, isTextInput, mnemonicKey, root, tabStops, trackPointer } from './dom.ts'
import { activateMnemonic, modals, pressDefault, windowActive } from './runtime.ts'
import { Caption } from './window.tsx'
import type { DialogProps } from './types.ts'

export function Dialog(p: DialogProps): ReactNode {
  const id = useId()
  const el = useRef<HTMLDivElement>(null)
  const [flash, setFlash] = useState(0)
  const active = windowActive.use()
  const top = modals.use().at(-1)
  const [mounted, setMounted] = useState(false)
  // Read while rendering: `autoFocus` children take the focus before the layout effect runs.
  const [before] = useState(() => typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null)

  useLayoutEffect(() => {
    const box = el.current!
    // Layout effects of children run first, so an outer dialog mounted together with an inner one belongs below it.
    modals.set([...modals.get().filter(m => !box.contains(m)), box, ...modals.get().filter(m => box.contains(m))])
    setMounted(true)
    if (!box.contains(document.activeElement) && !focusFirst(box.querySelector('.k-dialog-main')!)) box.focus()
    return () => {
      modals.set(modals.get().filter(m => m !== box))
      if (before?.isConnected && (document.activeElement === document.body || box.contains(document.activeElement))) before.focus()
    }
  }, [])

  // Centred once, then moved by the user; size changes only keep it reachable.
  useLayoutEffect(() => {
    const box = el.current!
    const place = (left: number, y: number) => {
      box.style.left = `${Math.round(clamp(left, 0, Math.max(0, innerWidth - box.offsetWidth)))}px`
      box.style.top = `${Math.round(clamp(y, 0, Math.max(0, innerHeight - box.offsetHeight)))}px`
    }
    const centre = () => place((innerWidth - box.offsetWidth) / 2, (innerHeight - box.offsetHeight) / 2)
    centre()
    const observer = new ResizeObserver(() => { if (box.dataset.moved) place(box.offsetLeft, box.offsetTop); else centre() })
    observer.observe(box)
    observer.observe(document.documentElement)
    return () => observer.disconnect()
  }, [])
  useEffect(() => { if (!flash) return; const timer = setTimeout(() => setFlash(flash - 1), 70); return () => clearTimeout(timer) }, [flash])

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    const box = el.current!
    const { offsetLeft, offsetTop } = box
    trackPointer(e, (dx, dy) => {
      box.dataset.moved = '1'
      box.style.left = `${Math.round(clamp(offsetLeft + dx, 40 - box.offsetWidth, innerWidth - 40))}px`
      box.style.top = `${Math.round(clamp(offsetTop + dy, 0, innerHeight - 20))}px`
    })
  }
  const submit = () => { if (p.onSubmit) p.onSubmit(); else pressDefault(el.current!) }
  // A submit button that is the default button itself must not press itself again.
  const submitButton = () => p.onSubmit?.()
  const onKeyDown = (e: KeyboardEvent) => {
    // Shortcuts of the window must not act while the dialog is open.
    e.stopPropagation()
    if (e.defaultPrevented || e.nativeEvent.isComposing) return
    const target = e.target as HTMLElement
    // The key that opened the dialog may still be held down.
    if (e.key === 'Enter' && e.repeat && !(target instanceof HTMLTextAreaElement)) { e.preventDefault(); return }
    if (e.key === 'Escape') p.onClose()
    else if (e.key === 'Enter' && !e.altKey && !(target instanceof HTMLTextAreaElement) && !(target instanceof HTMLButtonElement) && !(target instanceof HTMLAnchorElement)) submit()
    else if (e.key === 'Tab' && !e.ctrlKey) {
      const stops = tabStops(el.current!)
      const edge = e.shiftKey ? stops[0] : stops.at(-1)
      if (stops.length && target !== edge && target !== el.current) return
      ;(e.shiftKey ? stops.at(-1) : stops[0])?.focus()
    } else {
      // Outside of edit controls the plain letter is enough.
      const key = !e.altKey && !e.ctrlKey && !e.metaKey && !isTextInput(target) ? mnemonicKey(e) : undefined
      if (!key || key === ' ' || !activateMnemonic(el.current!, key)) return
    }
    e.preventDefault()
  }
  const isTop = !mounted || top === el.current
  return <div className="k-dialog-layer" onPointerDown={e => { if (e.target === e.currentTarget) { e.preventDefault(); setFlash(5) } }} onMouseDown={e => { if (e.target === e.currentTarget) e.preventDefault() }} onContextMenu={e => { if (e.target === e.currentTarget) e.preventDefault() }}>
    <div {...root('k-dialog', { ...p, style: { width: p.width, height: p.height, ...p.style } })} ref={el} role="dialog" aria-modal aria-labelledby={id} tabIndex={-1} onKeyDown={onKeyDown}>
      <Caption id={id} text={p.caption} icon={p.icon} active={active && isTop && flash % 2 === 0} onPointerDown={onPointerDown} buttons={[{ glyph: 'close', label: t('Close'), onClick: p.onClose, disabled: p.disabled }]} />
      <Submit value={submitButton}><div className="k-dialog-main">
        <div className="k-dialog-body">{p.children}</div>
        {p.footer && <div className="k-dialog-footer">{p.footer}</div>}
      </div></Submit>
    </div>
  </div>
}
