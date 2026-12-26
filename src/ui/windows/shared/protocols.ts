import type { Host, ProtocolDescriptor } from '../../../core/contracts/index.ts'
import { t } from '../../../shared/i18n.ts'
import type { ComboItem } from '../../kit/index.ts'

export function protocolIcon(d: Pick<ProtocolDescriptor, 'id' | 'icon'>): string { return `protocol/${d.icon ?? d.id}` }

/** Value of a descriptor in the protocol drop-down. */
export function protocolKey(d: { id: string; vendor?: string }): string { return d.vendor ? `${d.id}/${d.vendor}` : d.id }

/** Same fallback as the profile registry: a missing profile is edited as its plain protocol. */
export function findDescriptor(all: ProtocolDescriptor[], host: Pick<Host, 'protocol' | 'vendor'>): ProtocolDescriptor | undefined {
  return all.find(d => d.id === host.protocol && d.vendor === host.vendor) ?? all.find(d => d.id === host.protocol && !d.vendor) ?? all.find(d => d.id === host.protocol)
}

export const MORE_PROTOCOLS = '*more'

/** Grouped by category, with `More options...` at the end. */
export function protocolItems(all: ProtocolDescriptor[]): ComboItem[] {
  const items: ComboItem[] = []
  for (const category of ['server', 'storage', 'drive', 'local'] as const) {
    const group = all.filter(d => d.category === category)
    if (group.length && items.length) items.push({ value: `-${category}`, label: '', separator: true })
    items.push(...group.map(d => ({ value: protocolKey(d), label: d.description, icon: protocolIcon(d) })))
  }
  return [...items, { value: '-more', label: '', separator: true }, { value: MORE_PROTOCOLS, label: t('More options...') }]
}
