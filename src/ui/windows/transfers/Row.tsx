import { memo } from 'react'
import type { TransferSnapshot } from '../../../core/contracts/index.ts'
import { Icon, ProgressBar } from '../../kit/index.ts'
import { progressText, progressValue, statusText, transferIcon } from './model.ts'

/** Unchanged snapshots keep their identity, so only transfers that made progress are rendered again. */
export const TransferRow = memo(function TransferRow({ transfer }: { transfer: TransferSnapshot }) {
  const bar = progressValue(transfer)
  const status = statusText(transfer)
  return (
    <div className="transfer-row" data-state={transfer.state}>
      <Icon {...transferIcon(transfer)} size={32} />
      <div className="transfer-text">
        <div className="transfer-line">
          <span className="transfer-name" title={transfer.name}>{transfer.name}</span>
          <span className="transfer-host">{transfer.host.nickname || transfer.host.hostname}</span>
        </div>
        <div className="transfer-status" title={status}>{status}</div>
      </div>
      <div className="transfer-progress">
        <div className="transfer-line">{bar !== null && <ProgressBar {...(bar !== undefined && { value: bar })} width="100%" />}</div>
        <div className="transfer-numbers">{progressText(transfer)}</div>
      </div>
    </div>
  )
})
