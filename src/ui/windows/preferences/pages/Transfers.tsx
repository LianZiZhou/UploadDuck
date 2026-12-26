import { useState } from 'react'
import { t } from '../../../../shared/i18n.ts'
import { Field, Tabs, TextBox } from '../../../kit/index.ts'
import { PermissionGrid } from '../../shared/PermissionGrid.tsx'
import { formatOctal, parseOctal } from '../../shared/permissions.ts'
import { existsActions, syncActions, transferModes } from '../choices.ts'
import { Amount, Check, Choice, Folder, Group, Hint, Problem, Radio, Text, platform, useDraft, useFlag } from '../controls.tsx'
import { usePrefs } from '../store.ts'

function GeneralTab() {
  const temporary = useFlag('queue.upload.file.temporary')
  return (
    <>
      <Group label={t('Transfers')}>
        <Choice k="queue.transfer.type" label={t('Transfer files:')} items={transferModes()} />
        <Amount k="queue.maxtransfers" label={t('Parallel transfers:')} min={1} max={100} />
        <Amount k="queue.connections.limit" label={t('Connections:')} min={1} max={100} unit={t('per transfer')} />
        <div className="pref-columns">
          <Check k="queue.window.open.transfer.start" label={t('&Open window when a transfer starts')} />
          <Check k="queue.window.open.transfer.stop" label={t('Open &window when a transfer ends')} />
        </div>
        <Check k="queue.removeItemWhenComplete" label={t('&Remove from list when complete')} />
      </Group>
      <Group label={t('Downloads')}>
        <Choice k="queue.download.action" label={t('Existing files:')} items={existsActions()} width={160} />
        <Choice k="queue.download.reload.action" label={t('When reloading:')} items={existsActions()} width={160} />
        <Folder k="queue.download.folder" label={t('Download folder:')} title={t('Download Folder')} placeholder={t('Default')} />
        <Check k="queue.download.segments" label={t('&Segmented downloads with multiple connections per file')} />
        <Check k="queue.download.listing.parallel" label={t('&Transfer files while listing folders')} />
        <Check k="queue.download.complete.open" label={t('Open &downloaded files')} />
        {platform() !== 'linux' && <Check k="queue.download.quarantine" label={t('&Mark files as downloaded from the internet')} />}
      </Group>
      <Group label={t('Uploads')}>
        <Choice k="queue.upload.action" label={t('Existing files:')} items={existsActions()} width={160} />
        <Choice k="queue.upload.reload.action" label={t('When reloading:')} items={existsActions()} width={160} />
        <Check k="queue.upload.listing.parallel" label={t('Transfer &files while listing folders')} />
        <Check k="queue.upload.file.temporary" label={t('&Upload with temporary filename')} />
        <Text k="queue.upload.file.temporary.format" label={t('Temporary name:')} width={160} disabled={!temporary} />
      </Group>
      <Group label={t('Copy and Synchronize')}>
        <Choice k="queue.copy.action" label={t('Existing files:')} items={existsActions()} width={160} />
        <Choice k="queue.sync.action.default" label={t('Synchronize:')} items={syncActions()} width={160} />
      </Group>
    </>
  )
}

function ModeEditor({ k, label, disabled }: { k: string; label: string; disabled: boolean }) {
  const { box, error, set } = useDraft(k)
  const stored = usePrefs().get(k)
  const mode = parseOctal(error ? stored : box.value)?.mode ?? 0
  return (
    <div className="pref-mode">
      <div className="pref-row"><b>{label}</b><TextBox {...box} disabled={disabled} width={50} title={t('Octal')} /></div>
      <PermissionGrid value={{ mode, mixed: 0 }} onChange={v => set(formatOctal(v.mode))} disabled={disabled} />
      <Problem text={error} />
    </div>
  )
}

function PermissionGroup({ direction, label, same }: { direction: 'download' | 'upload'; label: string; same: string }) {
  const key = `queue.${direction}.permissions`
  const change = useFlag(`${key}.change`)
  const defaults = useFlag(`${key}.default`)
  return (
    <Group label={label}>
      <Check k={`${key}.change`} label={t('Change permissions')} />
      <div className="pref-indent"><Radio k={`${key}.default`} disabled={!change} options={[{ value: 'false', label: same }, { value: 'true', label: t('Use default permissions') }]} /></div>
      <div className="pref-columns pref-indent">
        <ModeEditor k={`${key}.file.default`} label={t('Files')} disabled={!change || !defaults} />
        <ModeEditor k={`${key}.folder.default`} label={t('Folders')} disabled={!change || !defaults} />
      </div>
    </Group>
  )
}
function PermissionsTab() {
  return (
    <>
      {platform() !== 'win32' && <PermissionGroup direction="download" label={t('Downloads')} same={t('Same as on the server')} />}
      {/* Files on Windows have no such permissions. There the option keeps those of replaced files, and of files copied between servers. */}
      <PermissionGroup direction="upload" label={t('Uploads')} same={platform() === 'win32' ? t('Same as on the server') : t('Same as the local file or folder')} />
      <Hint>{t('Permissions apply to servers with UNIX permissions. They never make files on S3, Google Cloud Storage or Azure public: that is decided by the default ACL of the protocol or by sharing a file. Changing permissions slows down uploads of many files with FTP.')}</Hint>
    </>
  )
}

function TimestampsTab() {
  return (
    <>
      <Group label={t('Downloads')}><Check k="queue.download.timestamp.change" label={t('&Preserve modification date')} /></Group>
      <Group label={t('Uploads')}><Check k="queue.upload.timestamp.change" label={t('Preserve &modification date')} /></Group>
      <Hint>{t('Changing the modification date slows down uploads of many files with FTP.')}</Hint>
    </>
  )
}

function matches(expression: string, name: string): boolean {
  try { return expression !== '' && new RegExp(`^(?:${expression})$`).test(name) } catch { return false }
}
function FilterGroup({ direction, label }: { direction: 'download' | 'upload'; label: string }) {
  const key = `queue.${direction}`
  const enabled = useFlag(`${key}.skip.enable`)
  return (
    <Group label={label}>
      <Check k={`${key}.skip.enable`} label={t('Skip files that match the regular expression')} />
      <Text k={`${key}.skip.regex`} label={t('Skip:')} multiline disabled={!enabled} labelWidth={80} />
      <Text k={`${key}.include.regex`} label={t('Only:')} placeholder={t('All files')} labelWidth={80} />
      <Text k={`${key}.priority.regex`} label={t('Transfer first:')} placeholder={t('None')} labelWidth={80} />
    </Group>
  )
}
function FilterTab() {
  const prefs = usePrefs()
  const [name, setName] = useState('')
  const verdict = (direction: 'download' | 'upload') => {
    const key = `queue.${direction}`
    const only = prefs.get(`${key}.include.regex`)
    if ((only && !matches(only, name)) || (prefs.get(`${key}.skip.enable`) === 'true' && matches(prefs.get(`${key}.skip.regex`), name))) return t('skipped')
    return matches(prefs.get(`${key}.priority.regex`), name) ? t('transferred first') : t('transferred')
  }
  return (
    <>
      <FilterGroup direction="download" label={t('Downloads')} />
      <FilterGroup direction="upload" label={t('Uploads')} />
      <Group label={t('Test')}>
        <Field label={t('File name:')} labelWidth={80}><TextBox value={name} onChange={setName} width={220} placeholder=".DS_Store" /></Field>
        <div>{name ? t('Download: {0}. Upload: {1}.', verdict('download'), verdict('upload')) : t('Enter a file name to try the expressions.')}</div>
      </Group>
      <Hint>{t('The expression has to match the whole name. Examples: . any character, \\d a digit, X|Y either X or Y, X* zero or more times, X+ one or more times.')}</Hint>
    </>
  )
}

function ChecksumTab() {
  return (
    <>
      <Group label={t('Downloads')}><Check k="queue.download.checksum.calculate" label={t('&Verify checksum')} /></Group>
      <Group label={t('Uploads')}><Check k="queue.upload.checksum.calculate" label={t('V&erify checksum')} /></Group>
      <Hint>{t('Checksums are compared when the server supports them. For uploads the file may have to be read completely before it is sent.')}</Hint>
    </>
  )
}

const TABS = { general: GeneralTab, permissions: PermissionsTab, timestamps: TimestampsTab, filter: FilterTab, checksum: ChecksumTab }
type TabId = keyof typeof TABS

export function TransfersPage({ tab }: { tab?: string }) {
  const [id, setId] = useState<TabId>(tab && tab in TABS ? tab as TabId : 'general')
  const Content = TABS[id]
  return (
    <Tabs className="pref-tabs" value={id} onChange={v => setId(v as TabId)} tabs={[
      { id: 'general', label: t('General') }, { id: 'permissions', label: t('Permissions') }, { id: 'timestamps', label: t('Timestamps') }, { id: 'filter', label: t('Filter') }, { id: 'checksum', label: t('Checksum') },
    ]}>
      <div className="pref-page"><Content /></div>
    </Tabs>
  )
}
