import type { DragEvent } from 'react'
import { t } from '../../../shared/i18n.ts'
import type { Controller } from './controller.ts'
import { writePayload } from './drop.ts'
import type { RemotePayload } from './drop.ts'

/** Files dragged from this window; their data cannot be read from the drag board before the drop. */
let dragged: RemotePayload | undefined
export const draggedHere = (): RemotePayload | undefined => dragged
const URLS = ['text/uri-list', 'text/x-moz-url']

export function startDrag(e: DragEvent, controller: Controller, items: RemotePayload['items']): void {
  const { host } = controller.session.store.get()
  if (!host) { e.preventDefault(); return }
  if (e.altKey) {
    // Other applications need files on the local disk, so these are fetched before the system's drag starts.
    e.preventDefault()
    controller.showHint(t('Preparing files. Keep the mouse button pressed...'))
    void controller.attempt(async () => {
      let hint: string | undefined
      try { if (!await controller.operations.dragOut(items)) hint = t('The files are ready now. Drag them again while holding down Alt.') } finally { controller.showHint(hint) }
    })
    return
  }
  dragged = { browserId: controller.id, host, items }
  writePayload(e.dataTransfer, dragged)
  e.dataTransfer.effectAllowed = 'copyMove'
  window.addEventListener('dragend', () => { dragged = undefined }, { once: true })
  hintOutside(controller, t('Hold down Alt while dragging to copy files to other applications.'))
}
/** Tells how it works after a drag that ended outside of the window without a result. */
export function hintOutside(controller: Controller, hint: string): void {
  window.addEventListener('dragend', end => {
    const outside = end.clientX < 0 || end.clientY < 0 || end.clientX > innerWidth || end.clientY > innerHeight
    if (outside && end.dataTransfer?.dropEffect === 'none') controller.showHint(hint)
  }, { once: true })
}
/** Ctrl copies; on the Mac it is the Option key. */
export const wantsCopy = (e: { ctrlKey: boolean; altKey: boolean }, platform: string): boolean => platform === 'darwin' ? e.altKey : e.ctrlKey
export const hasUrl = (types: readonly string[]): boolean => !types.includes('Files') && URLS.some(x => types.includes(x))
export const droppedText = (e: DragEvent): string => e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')
/** Paths of dropped local files; must be read before the first `await` of the drop handler. */
export const droppedFiles = (e: DragEvent): string[] => [...e.dataTransfer.files].map(f => window.duck.pathForFile(f)).filter(Boolean)
