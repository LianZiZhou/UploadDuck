import { useContext, useEffect, useRef, useState } from 'react'
import type { PointerEvent, ReactNode, RefObject } from 'react'
import { Icon } from '../icons/index.tsx'
import { t } from '../../shared/i18n.ts'
import { Sizable } from './context.ts'
import { cx, root, trackPointer } from './dom.ts'
import { Glyph } from './glyph.tsx'
import type { GlyphName } from './glyph.tsx'
import { MenuTree } from './menu.tsx'
import { visibleText } from './text.ts'
import type { Anchor } from './menu.tsx'
import { modals, registerSystemMenu, windowActive } from './runtime.ts'
import type { MenuItem, StatusBarProps, WindowFrameProps } from './types.ts'

const control = (action: 'minimize' | 'maximize' | 'restore' | 'close') => { void window.duck?.shell.call('window.control', action) }

interface CaptionButton { glyph: GlyphName; label: string; onClick?: () => void; disabled?: boolean }
interface CaptionProps { id?: string; text: string; icon?: string; active: boolean; buttons: CaptionButton[]; onPointerDown?: (e: PointerEvent<HTMLDivElement>) => void; iconRef?: RefObject<HTMLSpanElement | null>; onIconPress?: () => void; onIconDoubleClick?: () => void }
export function Caption(p: CaptionProps) {
  return <div className={cx('k-caption', !p.active && 'k-inactive')} onPointerDown={p.onPointerDown}>
    {p.icon && <span ref={p.iconRef} className="k-caption-icon" onMouseDown={e => { if (e.button === 0) p.onIconPress?.() }} onDoubleClick={p.onIconDoubleClick}><Icon name={p.icon} /></span>}
    <span id={p.id} className="k-caption-text">{visibleText(p.text)}</span>
    <span className="k-caption-buttons" onPointerDown={e => e.stopPropagation()}>
      {p.buttons.map(b => <button key={b.glyph} type="button" tabIndex={-1} className={`k-cap k-cap-${b.glyph}`} disabled={b.disabled} aria-label={b.label} onMouseDown={e => e.preventDefault()} onClick={b.onClick}><Glyph name={b.glyph} /></button>)}
    </span>
  </div>
}

export function WindowFrame(p: WindowFrameProps) {
  const active = windowActive.use()
  const modal = modals.use().length > 0
  const [state, setState] = useState({ maximized: false, fullscreen: false })
  const [menu, setMenu] = useState<{ anchor: Anchor; owner: Element | null }>()
  const icon = useRef<HTMLSpanElement>(null)
  useEffect(() => window.duck?.shell.on('window.state', s => { setState({ maximized: s.maximized, fullscreen: s.fullscreen }); windowActive.set(s.focused) }), [])
  useEffect(() => { void window.duck?.shell.call('window.setTitle', visibleText(p.caption)) }, [p.caption])
  const has = { minimize: true, maximize: true, close: true, ...p.buttons }
  const sizable = p.resizable !== false
  const close = p.onClose ?? (() => control('close'))
  const toggle = () => control(state.maximized ? 'restore' : 'maximize')
  const openMenu = () => setMenu(old => old ? undefined : { owner: icon.current, anchor: icon.current?.getBoundingClientRect() ?? { left: 4, right: 4, top: 4, bottom: 22 } })
  useEffect(() => registerSystemMenu(openMenu), [])
  const buttons: CaptionButton[] = [
    ...(has.help ? [{ glyph: 'help' as const, label: t('Help'), onClick: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F1', code: 'F1' })) }] : []),
    ...(has.minimize || has.maximize ? [
      { glyph: 'minimize' as const, label: t('Minimize'), onClick: () => control('minimize'), disabled: !has.minimize },
      { glyph: state.maximized ? 'restore' as const : 'maximize' as const, label: state.maximized ? t('Restore') : t('Maximize'), onClick: toggle, disabled: !has.maximize || !sizable },
    ] : []),
    { glyph: 'close', label: t('Close'), onClick: close, disabled: !has.close },
  ]
  const system: MenuItem[] = [
    { label: t('&Restore'), disabled: !state.maximized, onClick: () => control('restore') },
    { label: t('Mi&nimize'), disabled: !has.minimize, onClick: () => control('minimize') },
    { label: t('Ma&ximize'), disabled: state.maximized || !has.maximize || !sizable, onClick: () => control('maximize') },
    { separator: true },
    { label: t('&Close'), shortcut: 'Alt+F4', default: true, disabled: !has.close, onClick: close },
  ]
  return <div {...root(cx('k-window', state.maximized && 'k-maximized', !sizable && 'k-fixed'), p)}>
    {!state.fullscreen && <Caption text={p.caption} icon={p.icon} active={active && !modal} buttons={buttons} iconRef={icon} onIconPress={openMenu} onIconDoubleClick={close} />}
    {menu && <MenuTree items={system} {...menu} onClose={() => setMenu(undefined)} />}
    {p.menu}
    <div className="k-client"><Sizable value={sizable && !state.maximized && !state.fullscreen}>{p.children}</Sizable></div>
  </div>
}

/** Enlarges the window by dragging the grip; the frame itself is sized by the system. */
function resizeWindow(e: PointerEvent<HTMLDivElement>) {
  if (e.button !== 0) return
  e.preventDefault()
  const { outerWidth, outerHeight } = window
  let next: { width: number; height: number } | undefined
  trackPointer(e, (dx, dy) => {
    if (!next) requestAnimationFrame(() => { if (next) void window.duck?.shell.call('window.setBounds', next); next = undefined })
    next = { width: Math.round(outerWidth + dx), height: Math.round(outerHeight + dy) }
  })
}

export function StatusBar(p: StatusBarProps) {
  const sizable = useContext(Sizable)
  return <div {...root('k-status', p)} role="status">
    {p.panels.map((panel): ReactNode => <div key={panel.id} className={cx('k-panel', panel.onClick && 'k-clickable')} style={panel.width === undefined ? { flex: '1 1 0' } : { width: panel.width }} onClick={panel.onClick}>{panel.content}</div>)}
    {sizable && p.grip !== false && <div className="k-grip" onPointerDown={resizeWindow}>
      <svg width={12} height={12} viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden>{[0, 4, 8].map(d => <g key={d}><path d={`M${d} 12L12 ${d}V${d + 1}L${d + 1} 12z`} fill="var(--highlight)" /><path d={`M${d + 1} 12L12 ${d + 1}V${d + 3}L${d + 3} 12z`} fill="var(--shadow)" /></g>)}</svg>
    </div>}
  </div>
}
