import { basename } from '../../../../core/util/paths.ts'
import { t } from '../../../../shared/i18n.ts'
import { Button, ComboBox, Field } from '../../../kit/index.ts'
import { showError } from '../../shared/errors.ts'
import { Amount, Check, Group, Hint, Text, useFlag, useLoaded } from '../controls.tsx'
import { usePref } from '../store.ts'

const fileName = (path: string) => basename(path.replaceAll('\\', '/')).replace(/\.(exe|app)$/i, '')

/** Editors found on this computer, or any other program by its path. */
function EditorChoice() {
  const [id, setId] = usePref('editor.id')
  const editors = useLoaded(() => window.duck.engine.call('editor.list', 'untitled.txt'), showError) ?? []
  const items = [{ value: '', label: t('Default application of the system') }, ...editors.map(e => ({ value: e.id, label: e.name }))]
  if (!items.some(i => i.value === id)) items.push({ value: id, label: fileName(id) })
  const choose = async () => {
    const { platform } = await window.duck.shell.call('app.info')
    const filters = platform === 'win32' ? [{ name: t('Programs'), extensions: ['exe', 'cmd', 'bat'] }] : platform === 'darwin' ? [{ name: t('Applications'), extensions: ['app'] }] : undefined
    const [path] = await window.duck.shell.call('dialog.open', { title: t('Choose Editor'), files: true, ...(filters && { filters }) })
    if (path) setId(path)
  }
  return (
    <Field label={t('Default editor:')} labelWidth={150}>
      <div className="pref-row">
        <ComboBox value={id} items={items} onChange={setId} width={260} />
        <Button label={t('Browse...')} onClick={() => { choose().catch(showError) }} />
      </div>
    </Field>
  )
}

export function EditorPage() {
  const versioning = useFlag('versioning.enable')
  return (
    <>
      <Group label={t('Editor')}>
        <EditorChoice />
        <Check k="editor.alwaysUseDefault" label={t('&Always use default editor')} />
        <Hint>{t('Without this option files open in the application of the operating system for their type, and in the default editor if there is none.')}</Hint>
        <Check k="editor.upload.temporary" label={t('&Upload with a temporary filename when saving')} />
      </Group>
      <Group label={t('Versioning')}>
        <Check k="versioning.enable" label={t('&Keep previous versions of edited files')} />
        <Amount k="versioning.limit" label={t('Number of versions:')} min={1} max={1000} disabled={!versioning} />
        <Text k="versioning.include.regex" label={t('Files:')} disabled={!versioning} width={220} />
        <Hint>{t('Versions are stored on the server in the hidden folder .duckversions. The option applies to protocols without versions of their own, such as FTP, SFTP, WebDAV, SMB and OpenStack Swift.')}</Hint>
      </Group>
    </>
  )
}
