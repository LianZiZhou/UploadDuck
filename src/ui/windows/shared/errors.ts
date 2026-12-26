import { isCanceled, toBackendError, type SerializedError } from '../../../core/errors.ts'
import { t } from '../../../shared/i18n.ts'
import { showMessageBox } from '../../kit/index.ts'

/** Translated message with path and status, for message boxes and tooltips. */
export function errorText(error: unknown): { title: string; message: string; detail?: string } {
  const e = (error as SerializedError | undefined)?.name === 'BackendError' ? error as SerializedError : toBackendError(error).toJSON()
  const detail = [e.path, e.status === undefined ? undefined : t('Status: {0}', e.status)].filter(Boolean).join('\n')
  return { title: t(e.title), message: t(e.message), ...(detail && { detail }) }
}

/** Message box for a failed operation. Cancellation is not reported. Resolves true when the user wants to try again. */
export async function showError(error: unknown, options: { retry?: boolean } = {}): Promise<boolean> {
  if (isCanceled(error) || (error as SerializedError | undefined)?.code === 'canceled') return false
  const { title, message, detail } = errorText(error)
  const { button } = await showMessageBox({
    caption: title, message, icon: 'error', ...(detail && { detail }),
    buttons: options.retry
      ? [{ id: 'retry', label: t('&Try Again'), default: true }, { id: 'close', label: t('Cancel'), cancel: true }]
      : [{ id: 'close', label: t('OK'), default: true, cancel: true }],
  })
  return button === 'retry'
}
