import { useState } from 'react'
import { t } from '../../../../shared/i18n.ts'
import { Button, Field, ListView, TextBox } from '../../../kit/index.ts'
import type { Column } from '../../../kit/index.ts'
import { showError } from '../../shared/errors.ts'
import { protocolIcon } from '../../shared/protocols.ts'
import { Group, Hint, Text, useLoaded } from '../controls.tsx'
import { oauthProviders, redirectAddress, registrationFor } from '../oauth.ts'
import type { Provider } from '../oauth.ts'
import { usePrefs } from '../store.ts'

function Client({ provider: { descriptor, clientId, clientSecret, inherited, fixed } }: { provider: Provider }) {
  const prefs = usePrefs()
  const { url, steps, secret, noRedirect } = registrationFor(descriptor)
  // DRACOON servers may need another address, see docs/oauth.md.
  const { address, port } = redirectAddress(prefs.get(`${descriptor.id}.oauth.redirecturi`) || descriptor.oauth!.redirectUri)
  const { shell } = window.duck
  const idHint = fixed ? t('Set by the connection profile') : inherited && prefs.get(inherited) ? t('Taken from {0}', inherited) : t('Required')
  const secretHint = secret === undefined ? t('Only if the provider issued one') : secret ? t('Required') : t('Leave empty')
  return (
    <Group label={descriptor.description}>
      <Text k={clientId} label={t('Client ID:')} disabled={fixed} placeholder={idHint} labelWidth={110} />
      <Text k={clientSecret} label={t('Client secret:')} placeholder={fixed ? t('Only if the provider issued one') : secretHint} password labelWidth={110} />
      {!noRedirect && <Field label={t('Redirect address:')} labelWidth={110}>
        <div className="pref-row">
          <TextBox value={address} onChange={() => {}} readOnly width="100%" />
          <Button label={t('&Copy')} onClick={() => { shell.call('clipboard.writeText', address).catch(showError) }} />
        </div>
      </Field>}
      <div>{t(steps)}</div>
      {!noRedirect && port === 'any' && <Hint>{t('This service ignores the port of the redirect address; UploadDuck uses any free one.')}</Hint>}
      {!noRedirect && port === 'fixed' && <Hint>{t('Register the redirect address exactly as shown, including the port.')}</Hint>}
      {url && <div><Button label={t('&Open Registration Page')} icon="globe" onClick={() => { shell.call('shell.openExternal', url).catch(showError) }} /></div>}
    </Group>
  )
}

export function OAuthPage() {
  const prefs = usePrefs()
  const providers = useLoaded(async () => oauthProviders(await window.duck.engine.call('protocols.list'), prefs.get), showError)
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  const selected = providers?.find(p => selection.has(p.key)) ?? providers?.[0]
  const status = (p: Provider) => {
    if (p.fixed) return t('Profile')
    // Without its own client a profile uses the one of its protocol.
    return prefs.get(p.clientId) || (p.inherited && prefs.get(p.inherited)) ? t('Your own') : t('Not set')
  }
  const columns: Column<Provider>[] = [
    { id: 'name', label: t('Provider'), width: 290, render: p => p.descriptor.description },
    { id: 'client', label: t('Client'), width: 120, render: status },
  ]
  return (
    <div className="pref-list-page pref-oauth">
      <div>{t('These providers log you in through your web browser and need an OAuth client that identifies the application. UploadDuck does not use the clients of other programs. Register your own client once and enter it here.')}</div>
      <ListView
        className="pref-list" rows={providers ?? []} rowKey={p => p.key} columns={columns} icon={p => ({ name: protocolIcon(p.descriptor) })}
        selection={new Set(selected ? [selected.key] : [])} onSelectionChange={keys => { if (keys.size) setSelection(keys) }}
        emptyText={providers ? t('No enabled protocol uses OAuth.') : t('Loading...')}
      />
      {selected && <Client key={selected.key} provider={selected} />}
      <Hint>{t('The client is stored unencrypted in the preferences. Access tokens are kept in the credential store of the system.')}</Hint>
    </div>
  )
}
