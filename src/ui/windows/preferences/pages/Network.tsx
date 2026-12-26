import { t } from '../../../../shared/i18n.ts'
import { Button, CheckBox, Icon, showMessageBox } from '../../../kit/index.ts'
import { bandwidthItems, parseBandwidths } from '../../transfers/bandwidth.ts'
import { showError } from '../../shared/errors.ts'
import { protocolIcon } from '../../shared/protocols.ts'
import { Amount, Check, Choice, Group, Hint, Text, useFlag, useLoaded } from '../controls.tsx'
import { usePref, usePrefs } from '../store.ts'

export function BandwidthPage() {
  const items = bandwidthItems(parseBandwidths(usePrefs().get('queue.bandwidth.options')))
  return (
    <>
      <Group label={t('Maximum Bandwidth')}>
        <Choice k="queue.download.bandwidth.bytes" label={t('Downloads:')} items={items} width={180} />
        <Choice k="queue.upload.bandwidth.bytes" label={t('Uploads:')} items={items} width={180} />
        <Hint>{t('Applies to every transfer without a limit of its own, which can be set in the Transfers window.')}</Hint>
      </Group>
      <Group label={t('Menu Entries')}>
        <Text k="queue.bandwidth.options" label={t('Bytes per second:')} multiline />
      </Group>
    </>
  )
}

/** Turning this on gives up the protection of saved passwords, so it takes a second step. */
function PlaintextPasswords() {
  const [value, set] = usePref('connection.login.plaintext')
  const change = async (on: boolean) => {
    if (on) {
      const { button } = await showMessageBox({
        caption: t('Save Passwords Unencrypted'), icon: 'warning',
        message: t('Without a credential store of the operating system, passwords are saved as readable text. Everyone who can read your files can use them.'),
        buttons: [{ id: 'save', label: t('&Save Unencrypted') }, { id: 'cancel', label: t('Cancel'), default: true, cancel: true }],
      })
      if (button !== 'save') return
    }
    set(String(on))
  }
  return (
    <>
      <CheckBox label={t('Save passwords &unencrypted if there is no credential store')} checked={value === 'true'} onChange={on => { void change(on) }} />
      {value === 'true' && <div className="pref-warning"><Icon name="warning" size={16} /><b>{t('Passwords may be stored as readable text on this computer.')}</b></div>}
    </>
  )
}

export function ConnectionPage() {
  const protocols = useLoaded(() => window.duck.engine.call('protocols.list'), showError) ?? []
  const proxy = useFlag('connection.proxy.enable')
  const showLog = async () => window.duck.shell.call('shell.showItem', (await window.duck.shell.call('app.info')).logFile)
  return (
    <>
      <Group label={t('Connection')}>
        <Choice k="connection.protocol.default" label={t('Default protocol:')} items={protocols.filter(p => !p.vendor).map(p => ({ value: p.id, label: p.description, icon: protocolIcon(p) }))} width={260} />
        <Text k="connection.login.name" label={t('Default user name:')} width={160} />
        <Check k="connection.login.keychain" label={t('&Save passwords in the credential store of the system')} />
        <PlaintextPasswords />
        <Check k="connection.unsecure.warning" label={t('&Warn before sending a password unencrypted')} />
      </Group>
      <Group label={t('Timeouts')}>
        <Amount k="connection.timeout.seconds" label={t('Timeout:')} min={1} max={3600} step={5} unit={t('seconds')} />
        <Amount k="connection.keepalive.seconds" label={t('Keep alive every:')} min={0} max={3600} step={10} unit={t('seconds (0 = off)')} />
      </Group>
      <Group label={t('Repeat Failed Networking Tasks')}>
        <Amount k="connection.retry" label={t('Number of retries:')} min={0} max={100} />
        <Amount k="connection.retry.delay" label={t('Delay:')} min={0} max={3600} unit={t('seconds')} />
      </Group>
      <Group label={t('Network')}>
        <Check k="connection.proxy.enable" label={t('Use a &proxy server')} />
        <Text k="connection.proxy.url" label={t('Address:')} placeholder={t('Settings of the operating system')} disabled={!proxy} />
        <Text k="connection.proxy.bypass" label={t('No proxy for:')} placeholder="<local>, *.example.com, 10.0.0.0/8" disabled={!proxy} />
        <Check k="connection.dns.ipv6" label={t('Prefer &IPv6 addresses')} />
      </Group>
      <Group label={t('Logging')}>
        <Choice k="logging.level" label={t('Log level:')} width={160} items={[{ value: 'error', label: t('Errors') }, { value: 'warn', label: t('Warnings') }, { value: 'info', label: t('Information') }, { value: 'debug', label: t('Debug') }]} />
        <div><Button label={t('Show &Log File')} icon="log" onClick={() => { showLog().catch(showError) }} /></div>
      </Group>
    </>
  )
}
