/** Context menu of all edit controls, and the clipboard commands behind it. */
import { t } from '../../shared/i18n.ts'
import { isTextInput } from './dom.ts'
import { showContextMenu } from './host.tsx'

export type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'delete' | 'selectAll'

/** Runs an edit command on the focused control. The deprecated API is the only one that keeps the undo history. */
export async function editCommand(command: EditCommand): Promise<void> {
  if (command !== 'paste') { document.execCommand(command); return }
  const target = document.activeElement
  const text = await navigator.clipboard.readText().catch(() => '')
  if (text && document.activeElement === target) document.execCommand('insertText', false, text)
}

function onContextMenu(e: MouseEvent) {
  const input = e.target
  if (e.defaultPrevented || !isTextInput(input) || input.disabled) return
  const some = input.selectionStart !== input.selectionEnd
  const secret = input instanceof HTMLInputElement && input.type === 'password'
  const run = (command: EditCommand) => () => { void editCommand(command) }
  void showContextMenu(e, [
    { label: t('&Undo'), disabled: input.readOnly || !document.queryCommandEnabled('undo'), onClick: run('undo') },
    { separator: true },
    { label: t('Cu&t'), disabled: !some || secret || input.readOnly, onClick: run('cut') },
    { label: t('&Copy'), disabled: !some || secret, onClick: run('copy') },
    { label: t('&Paste'), disabled: input.readOnly, onClick: run('paste') },
    { label: t('&Delete'), disabled: !some || input.readOnly, onClick: run('delete') },
    { separator: true },
    { label: t('Select &All'), disabled: !input.value, onClick: run('selectAll') },
  ])
}
if (typeof window !== 'undefined') window.addEventListener('contextmenu', onContextMenu)
