/** Keyboard shortcuts of the panel windows in Electron accelerator syntax, e.g. `CmdOrCtrl+Shift+R`. */
const isMac = () => document.documentElement.dataset.platform === 'darwin'

interface KeyEvent { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; target?: unknown }

export function matchesKey(accelerator: string, e: KeyEvent, mac = isMac()): boolean {
  const parts = accelerator.split('+')
  const key = parts.pop()!
  const command = parts.includes('CmdOrCtrl')
  return e.key.toLowerCase() === key.toLowerCase()
    && (mac ? e.metaKey : e.ctrlKey) === command && !(mac ? e.ctrlKey : e.metaKey)
    && e.shiftKey === parts.includes('Shift') && e.altKey === parts.includes('Alt')
}

/** Text next to a menu entry: `Ctrl+R` or `⌘R`. */
export function keyLabel(accelerator: string, mac = isMac()): string {
  const names: Record<string, string> = mac ? { CmdOrCtrl: '⌘', Shift: '⇧', Alt: '⌥', Delete: '⌦', Enter: '↩' } : { CmdOrCtrl: 'Ctrl', Delete: 'Del' }
  return accelerator.split('+').map(p => names[p] ?? p).join(mac ? '' : '+')
}

/** Keys that belong to the text box while the user types. */
export function isTyping(e: KeyEvent): boolean {
  const element = e.target as { tagName?: string } | undefined
  return (element?.tagName === 'INPUT' || element?.tagName === 'TEXTAREA') && !e.ctrlKey && !e.metaKey
}
