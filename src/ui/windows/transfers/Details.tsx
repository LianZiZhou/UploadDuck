import { useEffect, useState } from 'react'
import type { TransferSnapshot } from '../../../core/contracts/index.ts'
import { t, tn } from '../../../shared/i18n.ts'
import { formatDate, formatNumber, formatProgress } from '../shared/format.ts'
import { visibleText } from '../../kit/index.ts'
import { localPath } from './model.ts'

async function remoteUrls(x: TransferSnapshot): Promise<{ source: string; target?: string }> {
  const root = x.roots[0]
  const [source, target] = await Promise.all([
    window.duck.engine.call('host.url', x.host, root?.remote.path),
    x.targetHost && root?.target ? window.duck.engine.call('host.url', x.targetHost, root.target.path) : undefined,
  ])
  return { source, ...(target !== undefined && { target }) }
}

function Line({ label, value }: { label: string; value: string }) {
  const text = visibleText(value)
  return <><dt>{label}</dt><dd title={text}>{text}</dd></>
}

/** Facts about the selected transfer, or totals for several. */
export function Details({ selected }: { selected: TransferSnapshot[] }) {
  const one = selected.length === 1 ? selected[0] : undefined
  const [urls, setUrls] = useState<{ id: string; source: string; target?: string }>()
  useEffect(() => {
    if (!one) return
    let current = true
    remoteUrls(one).then(u => { if (current) setUrls({ id: one.id, ...u }) }, () => {})
    return () => { current = false }
    // The addresses of a transfer never change, only its progress does.
  }, [one?.id])

  if (!one) {
    const sizes = selected.map(x => x.size)
    const total = sizes.includes(undefined) ? undefined : sizes.reduce<number>((a, b) => a + b!, 0)
    return (
      <dl className="transfer-details">
        <Line label={t('Selection:')} value={selected.length ? tn(selected.length, '1 transfer', '{0} transfers') : t('No transfer selected')} />
        {selected.length > 0 && <Line label={t('Transferred:')} value={formatProgress(selected.reduce((a, x) => a + x.transferred, 0), total)} />}
      </dl>
    )
  }
  const shown = urls?.id === one.id ? urls : undefined
  const more = one.roots.length > 1 ? ' ' + t('(and {0} more)', formatNumber(one.roots.length - 1)) : ''
  const local = localPath(one)
  return (
    <dl className="transfer-details">
      <Line label={t('URL:')} value={shown ? shown.source + more : ''} />
      {one.kind === 'copy' ? <Line label={t('Target:')} value={shown?.target ?? ''} /> : <Line label={t('Local File:')} value={local ? local + more : ''} />}
      <Line label={t('Started:')} value={formatDate(one.createdAt) + (one.finishedAt ? ' - ' + formatDate(one.finishedAt) : '')} />
      {one.error && <Line label={t('Error:')} value={`${t(one.error.title)}: ${t(one.error.message)}${one.error.path ? ` (${one.error.path})` : ''}`} />}
    </dl>
  )
}
