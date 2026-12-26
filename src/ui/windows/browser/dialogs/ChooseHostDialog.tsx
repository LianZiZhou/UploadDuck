import { useEffect, useState } from 'react'
import type { Host, ProtocolDescriptor } from '../../../../core/contracts/index.ts'
import { t } from '../../../../shared/i18n.ts'
import { Button, Dialog, ListView } from '../../../kit/index.ts'
import { protocolIcon } from '../../shared/protocols.ts'
import { descriptorOf, hostAddress, hostTitle } from '../bookmark-list.ts'

/** Asks for the bookmark that receives files opened with the application. */
export function ChooseHostDialog({ hosts, descriptors, selected: initial, onClose }: { hosts: Host[]; descriptors: ProtocolDescriptor[]; selected: string; onClose: (host?: Host) => void }) {
  const [selected, setSelected] = useState<string>()
  // The list scrolls to a selection that is set after it was shown.
  useEffect(() => setSelected(initial), [])
  const host = hosts.find(h => h.uuid === selected)
  const submit = () => { if (host) onClose(host) }
  return (
    <Dialog caption={t('Upload')} icon="upload" width={440} onClose={() => onClose()} onSubmit={submit} footer={<>
      <Button label={t('&Upload')} default disabled={!host} onClick={submit} />
      <Button label={t('Cancel')} onClick={() => onClose()} />
    </>}>
      <div className="ub-dialog">
        <div>{t('Choose the bookmark of the server that receives the opened files.')}</div>
        <ListView<Host> className="ub-box" style={{ height: 180 }} headerHidden autoFocus rows={hosts} rowKey={h => h.uuid}
          columns={[{ id: 'host', label: t('Bookmarks'), width: 380, editText: h => hostTitle(h, descriptors), render: h => <><b>{hostTitle(h, descriptors)}</b> <span className="ub-address">{hostAddress(h, descriptors)}</span></> }]}
          icon={h => ({ name: protocolIcon(descriptorOf(h, descriptors) ?? { id: h.protocol }) })}
          selection={new Set(selected ? [selected] : [])} onSelectionChange={keys => setSelected([...keys][0])} onActivate={onClose} />
      </div>
    </Dialog>
  )
}
