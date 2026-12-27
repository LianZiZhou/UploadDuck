import { useState } from 'react'
import type { ShellMethods } from '../../../../shared/api.ts'
import { t } from '../../../../shared/i18n.ts'
import { Button, showMessageBox } from '../../../kit/index.ts'
import { showError } from '../../shared/errors.ts'
import { isActive } from '../../transfers/model.ts'
import { Check, Choice, Group, Hint, Radio, useFlag, useLoaded } from '../controls.tsx'
import { usePref } from '../store.ts'

/** `Deutsch`, `日本語`: every language in its own words, so that it is found without knowing the current one. */
export function languageName(tag: string): string {
  const name = new Intl.DisplayNames([tag], { type: 'language', languageDisplay: 'standard' }).of(tag) ?? tag
  return name.slice(0, 1).toLocaleUpperCase(tag) + name.slice(1)
}

async function relaunch() {
  const active = (await window.duck.engine.call('transfers.list')).some(isActive)
  if (active) {
    const { button } = await showMessageBox({
      caption: t('Restart UploadDuck'), message: t('Transfers are still running. They are stopped and can be resumed later.'), icon: 'warning',
      buttons: [{ id: 'restart', label: t('&Restart') }, { id: 'cancel', label: t('Cancel'), default: true, cancel: true }],
    })
    if (button !== 'restart') return
  }
  await window.duck.shell.call('app.relaunch')
}

export function LanguagePage() {
  const [language] = usePref('application.language')
  const [initial] = useState(language)
  const locales = useLoaded(async () => (await window.duck.shell.call('app.info')).locales, showError) ?? []
  const items = locales.map(tag => ({ value: tag, label: languageName(tag) })).sort((a, b) => a.label.localeCompare(b.label, 'en'))
  return (
    <Group label={t('Language')}>
      <Choice k="application.language" label={t('User interface:')} width={220} items={[{ value: '', label: t('Default') }, ...items]} />
      <Hint>{t('Default follows the language of the operating system. The change takes effect after a restart.')}</Hint>
      <div><Button label={t('&Restart Now')} disabled={language === initial} onClick={() => { relaunch().catch(showError) }} /></div>
    </Group>
  )
}

type UpdateResult = Awaited<ReturnType<ShellMethods['updates.check']>>
export function UpdatePage() {
  const automatic = useFlag('update.check')
  const [state, setState] = useState<'idle' | 'checking' | 'installing' | UpdateResult>('idle')
  const run = async () => {
    setState('checking')
    try { setState(await window.duck.shell.call('updates.check')) } catch (e) { setState('idle'); await showError(e) }
  }
  const install = async () => {
    const found = state
    setState('installing')
    try { await window.duck.shell.call('updates.install') } catch (e) { setState(found); await showError(e) }
  }
  const result = typeof state === 'object' ? state : undefined
  const text = state === 'checking' ? t('Checking for updates...') : state === 'installing' ? t('Downloading the update...')
    : result?.available ? t('Version {0} is available.', result.version ?? '') : result ? t('UploadDuck is up to date.') : ''
  return (
    <>
      <Group label={t('Automatic Updates')}>
        <Check k="update.check" label={t('&Automatically check for updates')} />
        <Choice k="update.check.interval" label={t('Check:')} width={160} disabled={!automatic} items={[{ value: '86400', label: t('Daily') }, { value: '604800', label: t('Weekly') }, { value: '2592000', label: t('Monthly') }]} />
      </Group>
      <Group label={t('Update Channel')}>
        <Radio k="update.feed" options={[{ value: 'release', label: t('&Release: tested versions') }, { value: 'beta', label: t('&Beta: newest features, tested but not final') }, { value: 'nightly', label: t('&Snapshot builds: latest changes, untested') }]} />
      </Group>
      <Group label={t('Installed Version')}>
        <div>{t('UploadDuck {0}', __VERSION__)}</div>
        <div className="pref-row">
          <Button label={t('&Check Now')} disabled={state === 'checking' || state === 'installing'} onClick={() => { void run() }} />
          {result?.available && (result.page
            ? <Button label={t('&Download')} default onClick={() => { window.duck.shell.call('shell.openExternal', result.page!).catch(showError) }} />
            : <Button label={t('&Install and Restart')} default onClick={() => { void install() }} />)}
          <span role="status">{text}</span>
        </div>
        {result?.available && result.notes && <div className="pref-notes">{result.notes}</div>}
      </Group>
    </>
  )
}
