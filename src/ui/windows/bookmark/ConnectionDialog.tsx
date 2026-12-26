import { useEffect, useState } from 'react'
import type { Credentials, Host } from '../../../core/contracts/index.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, CheckBox, Dialog } from '../../kit/index.ts'
import { problemOf } from './draft.ts'
import { HostForm } from './HostForm.tsx'
import { useHostDraft } from './useHostDraft.ts'
import '../shared/dialogs.css'

/** Modal `Open Connection` dialog. `credentials` are only passed on when a password was entered; they never become part of `host`. */
export function ConnectionDialog({ host: initial, onClose, onConnect }: { host?: Host; onClose: () => void; onConnect: (host: Host, credentials?: Credentials) => void }) {
  const draft = useHostDraft(initial, { create: true })
  /** Undefined while passwords cannot be saved: the credential store is switched off, or this is not known yet. */
  const [save, setSave] = useState<boolean>()
  useEffect(() => { window.duck.engine.call('prefs.all').then(p => { if (p['connection.login.keychain'] !== 'false') setSave(true) }, () => {}) }, [])
  const { host, descriptor, password } = draft

  async function connect() {
    const settled = await draft.settle()
    if (!settled || !descriptor || problemOf(settled, descriptor)) return
    const credentials = password && !settled.anonymous
      ? { ...(settled.username && { username: settled.username }), password, ...(settled.identityFile && { identityFile: settled.identityFile }), ...(settled.clientCertificate && { clientCertificate: settled.clientCertificate }), save: save === true }
      : undefined
    onConnect(settled, credentials)
  }

  // A URL that is still in the server field is applied by `connect`.
  const ready = Boolean(host && descriptor && (draft.server !== host.hostname || !problemOf(host, descriptor)))
  return (
    // The form appears with the protocol list; the new key lets the dialog choose the focus again.
    <Dialog key={descriptor ? 'form' : 'loading'} caption={t('Open Connection')} icon="connect" width={460} onClose={onClose} onSubmit={() => void connect()} footer={
      <div className="ud-footer">
        <div className="ud-footer-left">{save !== undefined && descriptor?.passwordConfigurable && <CheckBox label={t('&Save Password')} checked={save && !host?.anonymous} disabled={Boolean(host?.anonymous)} onChange={setSave} />}</div>
        <Button label={t('Connect')} default disabled={!ready} onClick={() => void connect()} />
        <Button label={t('Cancel')} onClick={onClose} />
      </div>
    }>
      <HostForm draft={draft} onSubmit={() => { if (ready) void connect() }} />
    </Dialog>
  )
}
