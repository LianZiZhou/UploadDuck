import type { ProtocolDescriptor } from '../../../core/contracts/index.ts'
import type { FileFilter } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, TextBox } from '../../kit/index.ts'
import { showError } from './errors.ts'
import './dialogs.css'

export const KEY_FILTERS: FileFilter[] = [{ name: 'Private Keys', extensions: ['*'] }]
export const CERTIFICATE_FILTERS: FileFilter[] = [{ name: 'PKCS#12', extensions: ['p12', 'pfx'] }, { name: 'All Files', extensions: ['*'] }]

/** Servers use SSH keys, cloud services other key files (e.g. of a Google service account). */
export function keyTexts(category: ProtocolDescriptor['category']): { label: string; title: string } {
  return category === 'server'
    ? { label: t('SSH Private &Key:'), title: t('Select the private key in PuTTY or OpenSSH format') }
    : { label: t('Private &Key:'), title: t('Select the private key') }
}

/** Local file or folder: the path can be typed, chosen or cleared. */
export function PathField({ value, onChange, title, directory, filters, placeholder, disabled, className }: {
  value: string; onChange: (path: string) => void; title: string; directory?: boolean; filters?: FileFilter[]; placeholder?: string; disabled?: boolean; className?: string
}) {
  async function browse() {
    try {
      const [path] = await window.duck.shell.call('dialog.open', {
        title, files: !directory, directories: Boolean(directory),
        ...(value && { defaultPath: value }), ...(filters && { filters: filters.map(f => ({ ...f, name: t(f.name) })) }),
      })
      if (path) onChange(path)
    } catch (e) { void showError(e) }
  }
  return (
    <div className="ud-row">
      <div className="ud-grow"><TextBox className={className} value={value} onChange={onChange} disabled={disabled} width="100%" placeholder={placeholder ?? t('None')} /></div>
      <Button label={t('Browse...')} disabled={disabled} onClick={() => void browse()} />
    </div>
  )
}
