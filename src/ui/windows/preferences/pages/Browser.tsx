import { t } from '../../../../shared/i18n.ts'
import { showError } from '../../shared/errors.ts'
import { protocolIcon } from '../../shared/protocols.ts'
import { Amount, Check, Choice, Group, Hint, Radio, Text, platform, useFlag, useLoaded } from '../controls.tsx'

export function BrowserPage() {
  // Only on a Mac the application runs without a window.
  const mac = platform() === 'darwin'
  const open = useFlag('browser.open.untitled') || !mac
  const spring = useFlag('browser.springload')
  const bookmarks = useLoaded(() => window.duck.engine.call('bookmarks.list', 'bookmarks'), showError) ?? []
  return (
    <>
      <Group label={t('Startup')}>
        {mac && <Check k="browser.open.untitled" label={t('&Open new browser window on startup')} />}
        <Choice k="browser.open.bookmark.default" label={t('Connect to bookmark:')} disabled={!open} items={[{ value: '', label: t('None') }, ...bookmarks.map(b => ({ value: b.uuid, label: b.nickname || b.hostname, icon: protocolIcon({ id: b.protocol }) }))]} />
      </Group>
      <Group label={t('View')}>
        <Radio k="browser.default.view" inline options={[{ value: 'list', label: t('&List view') }, { value: 'outline', label: t('O&utline view') }]} />
        <Check k="browser.showHidden" label={t('Show &hidden files')} />
        <Amount k="browser.font.size" label={t('Font size:')} min={8} max={24} unit={t('pixels')} />
      </Group>
      <Group label={t('Files and Folders')}>
        <Check k="browser.doubleclick.edit" label={t('Double click opens file in external &editor')} />
        <Check k="browser.enterkey.rename" label={t('&Return key selects folder or file to rename')} />
        <Check k="browser.info.inspector" label={t('&Info window always shows current selection')} />
        <Check k="browser.springload" label={t('Use &spring-loaded folders when dragging files')} />
        <Amount k="browser.springload.delay.seconds" label={t('Delay:')} min={0} max={10} unit={t('seconds')} disabled={!spring} />
        <Text k="browser.duplicate.format" label={t('Name of duplicates:')} width={180} />
        <Hint>{t('{0} is replaced by the name, {1} by the date and time and {2} by the extension.')}</Hint>
      </Group>
      <Group label={t('Confirmation')}>
        <Check k="browser.delete.confirm" label={t('Ask before &deleting files')} />
        <Check k="browser.move.confirm" label={t('Ask before renaming or &moving files')} />
        <Check k="browser.delete.trash" label={t('Move files to the &trash if the server has one')} />
      </Group>
    </>
  )
}
