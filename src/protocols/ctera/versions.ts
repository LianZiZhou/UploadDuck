import { BackendError } from '../../core/errors.ts'
import { textAt } from './values.ts'
import type { PortalValue } from './values.ts'

export interface PortalVersion {
  /** Encoded server path under which the content can be downloaded. */
  href: string
  current: boolean
  /** The file did not exist at that time. */
  deleted: boolean
  size?: number
  /** Epoch ms. */
  modified?: number
}

const list = (answer: PortalValue): PortalValue[] => {
  if (answer === undefined) return []
  if (!Array.isArray(answer)) throw new BackendError('interoperability', 'The portal sent an unexpected list of versions')
  return answer
}
const flag = (value: PortalValue, name: string): boolean => textAt(value, name) === 'true'
const numberAt = (value: PortalValue, name: string): number | undefined => {
  const n = Number(textAt(value, name) ?? NaN)
  return Number.isFinite(n) ? n : undefined
}

/** Answer of `listVersions` (API guide): one `VersionsResp` per version. `timestamp` has no time zone, `fileRelativeTime` is exact. */
export function readVersions(answer: PortalValue): PortalVersion[] {
  return list(answer).flatMap(entry => {
    const href = textAt(entry, 'fullUrl')
    if (href === undefined) return []
    const size = numberAt(entry, 'getcontentlength')
    const modified = numberAt(entry, 'fileRelativeTime')
    return [{ href, current: flag(entry, 'current'), deleted: flag(entry, 'deleted'), ...(size !== undefined && { size }), ...(modified !== undefined && { modified }) }]
  })
}

/** Answer of `listSnapshots` (Python SDK): one `SnapshotResp` per version, without size and in the time zone of the portal. */
export function readSnapshots(answer: PortalValue): PortalVersion[] {
  return list(answer).flatMap(entry => {
    const url = textAt(entry, 'url'), path = textAt(entry, 'path')
    if (url === undefined || path === undefined) return []
    const modified = Date.parse(textAt(entry, 'startTimestamp') ?? '')
    return [{ href: `${url}/${path}`, current: flag(entry, 'current'), deleted: false, ...(Number.isFinite(modified) && { modified }) }]
  })
}
