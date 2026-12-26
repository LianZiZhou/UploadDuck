import { useState } from 'react'
import { t } from '../../../../shared/i18n.ts'
import { CheckBox } from '../../../kit/index.ts'
import { cancelButton, PromptFrame } from '../../shared/PromptFrame.tsx'
import type { ImporterChoice } from '../ui.ts'

/** Bookmarks of other applications on this computer, or `.duck` files. */
export function ImportDialog({ importers, onClose }: { importers: ImporterChoice[]; onClose: (answer?: { importers: string[]; files: boolean }) => void }) {
  const found = importers.filter(i => i.found)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set(found.map(i => i.id)))
  const toggle = (id: string, on: boolean) => { const next = new Set(chosen); if (on) next.add(id); else next.delete(id); setChosen(next) }
  return (
    <PromptFrame caption={t('Import Bookmarks')} icon="bookmark" width={460} onClose={() => onClose()}
      message={found.length ? t('Bookmarks of these applications were found on this computer. Choose what to import.') : t('No bookmarks of other applications were found on this computer.')}
      buttons={[
        ...(found.length ? [{ label: t('&Import'), default: true, disabled: !chosen.size, onClick: () => onClose({ importers: [...chosen], files: false }) }] : []),
        { label: t('From &File...'), default: !found.length, onClick: () => onClose({ importers: [], files: true }) }, cancelButton(() => onClose()),
      ]}>
      {found.length > 0 && <div className="ub-importers">{found.map(i => (
        <div key={i.id}><CheckBox label={i.name.replace(/&/g, '&&')} checked={chosen.has(i.id)} onChange={on => toggle(i.id, on)} />{i.path && <div className="ub-muted ub-importer-path">{i.path}</div>}</div>
      ))}</div>}
    </PromptFrame>
  )
}
