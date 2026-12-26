import type { TransferKind, TransferSnapshot, TransferState } from '../../../core/contracts/index.ts'
import { t } from '../../../shared/i18n.ts'
import { formatDuration, formatNumber, formatProgress, formatSpeed } from '../shared/format.ts'

const ACTIVE: ReadonlySet<TransferState> = new Set(['queued', 'preparing', 'prompt', 'running'])
/** Waiting or working; can be stopped but not removed or started again. */
export const isActive = (x: TransferSnapshot): boolean => ACTIVE.has(x.state)
/** Local file or folder that exists once the transfer is complete. */
export const localPath = (x: TransferSnapshot): string | undefined => x.kind === 'copy' ? undefined : x.roots[0]?.local
export const canOpen = (x: TransferSnapshot): boolean => localPath(x) !== undefined && (x.kind !== 'download' || x.state === 'complete')
/** Partial downloads exist too, so the folder can be shown as soon as something was written. */
export const canShow = (x: TransferSnapshot): boolean => localPath(x) !== undefined && (x.kind !== 'download' || x.state === 'complete' || x.transferred > 0)

const ICONS: Record<TransferKind, string> = { download: 'download', upload: 'upload', sync: 'sync', copy: 'copy' }
const BADGES: Partial<Record<TransferState, string>> = { queued: 'waiting', preparing: 'waiting', prompt: 'warning', complete: 'ok', failed: 'error', stopped: 'stopped' }
export function transferIcon(x: TransferSnapshot): { name: string; badge?: string } {
  const badge = BADGES[x.state]
  return { name: ICONS[x.kind], ...(badge && { badge }) }
}

const STATES: Record<TransferState, string> = {
  queued: 'Waiting...', preparing: 'Preparing...', prompt: 'Waiting for an answer...', running: 'Transferring {0}', stopped: 'Transfer stopped', failed: 'Transfer incomplete', complete: 'Transfer complete',
}
/** First words of the second line: what happens now, or how it ended. */
export function statusText(x: TransferSnapshot): string {
  const status = t(x.message || STATES[x.state], x.currentFile ?? x.name)
  if (x.state === 'failed' && x.error) return `${status}. ${t(x.error.title)}: ${t(x.error.message)}`
  // Counts would only contradict the text while nothing is transferred yet.
  if (x.state === 'queued' || x.state === 'preparing' || x.state === 'prompt') return status
  const { done, failed, skipped, total } = x.files
  const parts = [status]
  if (total > 1) parts.push(t('{0} of {1} files', formatNumber(done), formatNumber(total)))
  if (skipped) parts.push(t('{0} skipped', formatNumber(skipped)))
  if (failed) parts.push(t('{0} failed', formatNumber(failed)))
  return parts.join(', ')
}

/** `1.7 MB of 4.9 MB (35%), 402.6 KB/sec, 8 seconds remaining` */
export function progressText(x: TransferSnapshot): string {
  if (!x.transferred && x.size === undefined) return ''
  const parts = [formatProgress(x.transferred, x.size)]
  if (x.state === 'running') {
    parts.push(formatSpeed(x.speed))
    if (x.remaining !== undefined && x.size !== undefined) parts.push(t('{0} remaining', formatDuration(x.remaining)))
  }
  return parts.join(', ')
}

/** 0..1, undefined for a marquee, `null` when no bar is shown. */
export function progressValue(x: TransferSnapshot): number | undefined | null {
  if (x.state === 'complete' || x.state === 'queued') return null
  if (x.state === 'preparing') return undefined
  if (x.size === undefined) return x.state === 'running' ? undefined : null
  return x.size ? Math.min(1, x.transferred / x.size) : 1
}

export type TransferFilter = 'all' | 'active' | 'incomplete' | 'complete' | TransferKind
/** `filter` and all words of `query` have to match. The query looks at names, servers and paths. */
export function filterTransfers(list: TransferSnapshot[], filter: TransferFilter, query: string): TransferSnapshot[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (filter === 'all' && !words.length) return list
  return list.filter(x => {
    const kind = filter === 'all' || filter === x.kind || (filter === 'active' && isActive(x)) || (filter === 'complete' && x.state === 'complete')
      || (filter === 'incomplete' && (x.state === 'stopped' || x.state === 'failed'))
    if (!kind) return false
    if (!words.length) return true
    const text = [x.name, x.host.nickname, x.host.hostname, x.targetHost?.nickname, x.targetHost?.hostname, ...x.roots.flatMap(r => [r.remote.path, r.local, r.target?.path])].filter(Boolean).join('\n').toLowerCase()
    return words.every(w => text.includes(w))
  })
}

/** Totals of all running transfers for the status bar. */
export function summary(list: TransferSnapshot[]): { active: number; speed: number } {
  let active = 0, speed = 0
  for (const x of list) if (isActive(x)) { active++; if (x.state === 'running') speed += x.speed }
  return { active, speed }
}
