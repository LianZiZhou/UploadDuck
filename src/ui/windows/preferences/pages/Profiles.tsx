import { useEffect, useMemo, useState } from 'react'
import type { ProfileEntry } from '../../../../core/contracts/index.ts'
import { t } from '../../../../shared/i18n.ts'
import { Button, CheckBox, ListView, TextBox } from '../../../kit/index.ts'
import type { Column } from '../../../kit/index.ts'
import { showError } from '../../shared/errors.ts'
import { protocolIcon } from '../../shared/protocols.ts'
import { Hint, Text } from '../controls.tsx'
import { usePrefs } from '../store.ts'

/** Installed profiles first, then by name. All words of `query` have to match. */
export function filterProfiles(entries: ProfileEntry[], query: string): ProfileEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return entries
    .filter(({ descriptor: d }) => {
      const text = [d.description, d.name, d.id, d.vendor, d.defaultHostname].filter(Boolean).join('\n').toLowerCase()
      return words.every(w => text.includes(w))
    })
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.descriptor.description.localeCompare(b.descriptor.description, 'en'))
}

const ORIGINS: Record<ProfileEntry['origin'], string> = { default: 'Included', file: 'Installed from file', registry: 'Online' }

export function ProfilesPage() {
  const registry = usePrefs().get('profiles.registry.url')
  const [entries, setEntries] = useState<ProfileEntry[]>()
  const [offline, setOffline] = useState(false)
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())

  useEffect(() => {
    let current = true
    const show = (list: ProfileEntry[]) => { if (current) setEntries(list) }
    const load = async () => {
      const { engine } = window.duck
      // Local profiles appear at once; the online list follows when it can be reached.
      show(await engine.call('profiles.list'))
      if (current) setOffline(false)
      if (!registry) return
      try { show(await engine.call('profiles.list', { online: true })) } catch { if (current) setOffline(true) }
    }
    load().catch(showError)
    const off = window.duck.engine.on('protocols.changed', () => { load().catch(showError) })
    return () => { current = false; off() }
  }, [registry])

  const visible = useMemo(() => filterProfiles(entries ?? [], query), [entries, query])
  const mark = (id: string, enabled: boolean) => setEntries(list => list?.map(e => e.id === id ? { ...e, enabled } : e))
  const setEnabled = async (entry: ProfileEntry, enabled: boolean) => {
    if (entry.locked || entry.enabled === enabled) return
    mark(entry.id, enabled)
    try { await window.duck.engine.call('profiles.setEnabled', entry.id, enabled) } catch (e) { mark(entry.id, !enabled); await showError(e) }
  }
  const install = async () => {
    const paths = await window.duck.shell.call('dialog.open', { title: t('Install Connection Profile'), files: true, multiple: true, filters: [{ name: t('Connection Profiles'), extensions: ['cyberduckprofile'] }] })
    let last: string | undefined
    for (const path of paths) {
      const descriptor = await window.duck.engine.call('profiles.install', path)
      last = descriptor.vendor ? `${descriptor.id}-${descriptor.vendor}` : descriptor.id
    }
    if (last === undefined) return
    setEntries(await window.duck.engine.call('profiles.list'))
    setQuery('')
    setSelection(new Set([last]))
  }

  const columns: Column<ProfileEntry>[] = [
    {
      id: 'name', label: t('Connection Profile'), width: 270,
      render: e => <CheckBox label={e.descriptor.description.replaceAll('&', '&&')} checked={e.enabled} disabled={e.locked} title={e.locked ? t('Default protocols and profiles used by a bookmark cannot be disabled.') : undefined} onChange={on => { void setEnabled(e, on) }} />,
    },
    { id: 'server', label: t('Server'), width: 130, render: e => e.descriptor.defaultHostname ?? '' },
    { id: 'origin', label: t('Source'), width: 90, render: e => t(ORIGINS[e.origin]) },
  ]
  const chosen = visible.filter(e => selection.has(e.id))
  const help = chosen.length === 1 ? chosen[0]!.descriptor.help : undefined
  return (
    <div className="pref-list-page">
      <div className="pref-row">
        <TextBox value={query} onChange={setQuery} placeholder={t('Search')} width="100%" autoFocus />
        <Button label={t('&Install from File...')} onClick={() => { install().catch(showError) }} />
      </div>
      <ListView
        className="pref-list" rows={visible} rowKey={e => e.id} columns={columns} icon={e => ({ name: protocolIcon(e.descriptor) })}
        selection={selection} onSelectionChange={setSelection} multiple
        onKeyDown={e => {
          if (e.key !== ' ' || !chosen.length) return
          e.preventDefault()
          const on = !chosen.every(x => x.enabled)
          for (const x of chosen) void setEnabled(x, on)
        }}
        emptyText={entries ? t('No profile matches the search.') : t('Loading...')}
      />
      <Text k="profiles.registry.url" label={t('Online list:')} placeholder={t('None')} labelWidth={70} />
      <div className="pref-row">
        <Hint>{offline ? t('The online list of profiles cannot be reached. Only installed profiles are shown.') : t('Checked profiles appear in the protocol list of the connection and bookmark windows.')}</Hint>
        <Button label={t('&More Information')} disabled={!help} onClick={() => { window.duck.shell.call('shell.openExternal', help!).catch(showError) }} />
      </div>
    </div>
  )
}
