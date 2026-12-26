import { t } from '../../../../shared/i18n.ts'
import { Check, Choice, Group, Hint, useFlag } from '../controls.tsx'

export function CryptomatorPage() {
  const enabled = useFlag('cryptomator.enable')
  const store = useFlag('connection.login.keychain')
  return (
    <>
      <Group label={t('Cryptomator')}>
        <Check k="cryptomator.enable" label={t('&Enable client-side encryption with Cryptomator vaults')} />
        <Check k="cryptomator.vault.autodetect" label={t('&Auto detect and open vault in browser')} disabled={!enabled} />
        <Hint>{t('You are asked for the password when a folder with a vault is opened.')}</Hint>
      </Group>
      <Group label={t('Passwords')}>
        <Check k="cryptomator.vault.keychain" label={t('&Save vault passwords by default')} disabled={!enabled || !store} />
        <Hint>{t('Selects the option Save Password in the prompt. Vaults without a saved password have to be unlocked again after reconnecting.')}</Hint>
      </Group>
      <Group label={t('New Vaults')}>
        <Choice k="cryptomator.vault.version" label={t('Vault format:')} width={160} disabled={!enabled} items={[{ value: '8', label: t('Format 8 (current)') }, { value: '7', label: t('Format 7') }]} />
      </Group>
    </>
  )
}
