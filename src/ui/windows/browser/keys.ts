import type { Controller } from './controller.ts'
import { commandForKey } from './accelerators.ts'
import type { KeyInput } from './accelerators.ts'

export type KeyPress = KeyInput & { defaultPrevented: boolean; preventDefault(): void }

/** Executes the shortcut of a key press. Known keys never reach the page, where Ctrl+R would reload it. */
export function handleKey(e: KeyPress, controller: Controller, textFocused: boolean): void {
  if (e.defaultPrevented) return
  const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey
  const id = plain && e.key === 'F5' ? 'go.refresh' : plain && e.key === 'Backspace' && !textFocused ? 'go.up'
    : commandForKey(e, { editing: textFocused, mac: controller.info.platform === 'darwin' })
  if (!id) return
  // Escape has other meanings while nothing is running.
  if (id === 'go.stop' && !controller.context().busy) return
  e.preventDefault()
  void controller.run(id)
}
