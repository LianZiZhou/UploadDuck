import { showDialog, showMessageBox } from '../../kit/index.ts'
import { t } from '../../../shared/i18n.ts'
import { ConnectionDialog } from '../bookmark/ConnectionDialog.tsx'
import { showError } from '../shared/errors.ts'
import { askText } from '../shared/TextDialog.tsx'
import { ChooseHostDialog } from './dialogs/ChooseHostDialog.tsx'
import { CommandDialog } from './dialogs/CommandDialog.tsx'
import { ImportDialog } from './dialogs/ImportDialog.tsx'
import { NewFolderDialog } from './dialogs/NewFolderDialog.tsx'
import { ShareDialog } from './dialogs/ShareDialog.tsx'
import { ToolbarDialog } from './dialogs/ToolbarDialog.tsx'
import { DownloadDialog, RestoreDialog, SynchronizeDialog } from './dialogs/TransferDialogs.tsx'
import { UploadDialog } from './dialogs/UploadDialog.tsx'
import type { Ui } from './ui.ts'

/** Dialogs of the window; `saveVault` tells whether to offer saving the password of a new vault, and whether that is selected at first. */
export function createPageUi(saveVault: () => boolean | undefined): Ui {
  return {
    error: (error, options) => showError(error, options),
    async message(title, message) { await showMessageBox({ caption: title, message, icon: 'info', buttons: [{ id: 'ok', label: t('OK'), default: true, cancel: true }] }) },
    async confirm({ title, message, detail, icon, ok, checkbox, dangerous }) {
      const { button, checked } = await showMessageBox({
        caption: title, message, ...(detail && { detail }), ...(icon && { icon }), ...(checkbox && { checkbox: { label: checkbox } }),
        buttons: [{ id: 'ok', label: ok, default: !dangerous }, { id: 'cancel', label: t('Cancel'), cancel: true, default: !!dangerous }],
      })
      return { ok: button === 'ok', checked }
    },
    text: async question => (await askText(question))?.value,
    newFolder: question => showDialog(close => <NewFolderDialog {...question} vault={false} onCreate={close} onClose={() => close(undefined)} />),
    newVault: question => showDialog(close => <NewFolderDialog {...question} vault save={saveVault()} onCreate={close} onClose={() => close(undefined)} />),
    upload: question => showDialog(close => <UploadDialog {...question} onClose={close} />),
    synchronize: question => showDialog(close => <SynchronizeDialog {...question} onClose={close} />),
    download: () => showDialog(close => <DownloadDialog onClose={close} />),
    restoreDays: (items, days) => showDialog(close => <RestoreDialog items={items} proposed={days} onClose={close} />),
    share: request => showDialog<void>(close => <ShareDialog {...request} onClose={() => close()} />),
    command: request => showDialog<void>(close => <CommandDialog {...request} onClose={() => close()} />),
    chooseHost: question => showDialog(close => <ChooseHostDialog {...question} onClose={close} />),
    connection: host => showDialog(close => <ConnectionDialog {...(host && { host })} onClose={() => close(undefined)} onConnect={(h, credentials) => close({ host: h, ...(credentials && { credentials }) })} />),
    importBookmarks: importers => showDialog(close => <ImportDialog importers={importers} onClose={close} />),
    toolbar: (items, labels) => showDialog(close => <ToolbarDialog items={items} labels={labels} onClose={close} />),
  }
}
