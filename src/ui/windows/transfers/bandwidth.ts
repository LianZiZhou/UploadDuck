import { formatSpeed } from '../shared/format.ts'
import { t } from '../../../shared/i18n.ts'

export const UNLIMITED = -1

/** Bytes per second from the comma separated `queue.bandwidth.options` preference, ascending. */
export function parseBandwidths(list: string): number[] {
  return [...new Set(list.split(',').map(x => Number(x.trim())).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
}

export function bandwidthLabel(bytesPerSecond: number): string {
  if (bytesPerSecond <= 0) return t('Unlimited Bandwidth')
  const [divisor, unit] = bytesPerSecond % 1_048_576 === 0 ? [1_048_576, 'MB'] : [1024, 'KB']
  return bytesPerSecond % divisor ? formatSpeed(bytesPerSecond) : t('{0}/sec', `${bytesPerSecond / divisor} ${unit}`)
}

/** Menu entries; a current value that is not in the list is added. */
export function bandwidthItems(options: number[], current?: number): { value: string; label: string }[] {
  const all = current !== undefined && current > 0 ? parseBandwidths([...options, current].join(',')) : options
  return [UNLIMITED, ...all].map(n => ({ value: String(n), label: bandwidthLabel(n) }))
}
