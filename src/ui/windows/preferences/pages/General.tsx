import { t } from '../../../../shared/i18n.ts'
import { Amount, Check, Group, Radio, useFlag } from '../controls.tsx'

export function GeneralPage() {
  const bonjour = useFlag('rendezvous.enable')
  return (
    <>
      <Group label={t('Browser')}>
        <Check k="browser.serialize" label={t('&Save workspace: restore open connections on startup')} />
        <Check k="browser.confirm.disconnect" label={t('&Confirm disconnect')} />
        <Check k="browser.disconnect.bookmarks.show" label={t('Show &bookmarks after disconnecting')} />
      </Group>
      <Group label={t('Colours')}>
        <Radio k="browser.appearance.scheme" inline options={[{ value: '95', label: t('Classic (Windows &95)') }, { value: '2000', label: t('&Windows 2000') }]} />
      </Group>
      <Group label={t('Bookmarks')}>
        <Radio k="bookmark.icon.size" inline options={[{ value: '16', label: t('S&mall icons') }, { value: '32', label: t('M&edium icons') }, { value: '64', label: t('&Large icons') }]} />
        <Check k="bookmark.favicon.download" label={t('Use website icons (&favicons) for bookmarks with a web URL')} />
      </Group>
      <Group label={t('Bonjour')}>
        <Check k="rendezvous.enable" label={t('Find servers in the local &network')} />
        <Amount k="rendezvous.notification.limit" label={t('Notifications:')} min={0} max={1000} step={10} unit={t('at most per minute')} disabled={!bonjour} />
      </Group>
      <Group label={t('Notifications')}>
        <Check k="queue.dock.badge" label={t('Show the number of running transfers on the application &icon')} />
        <Check k="queue.sleep.prevent" label={t('&Keep the computer awake during transfers')} />
      </Group>
    </>
  )
}
