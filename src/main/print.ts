import { BrowserWindow } from 'electron'
import { BackendError } from '../core/errors.ts'
import { publishPrintout } from './security.ts'

/** Shows the system's print dialog for an HTML document. Scripts and external content in it are disabled. */
export async function printHtml(html: string, parent: BrowserWindow): Promise<void> {
  const { url, release } = publishPrintout(html)
  const win = new BrowserWindow({ parent, show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } })
  try {
    await win.loadURL(url)
    await new Promise<void>((resolve, reject) => {
      // Together with its parent; the dialog does not answer then.
      win.once('closed', resolve)
      win.webContents.print({ printBackground: false }, (printed, reason) => {
        if (printed || /cancel/i.test(reason)) resolve(); else reject(new BackendError('local-io', `Printing failed: ${reason}`))
      })
    })
  } finally {
    release()
    if (!win.isDestroyed()) win.destroy()
  }
}
