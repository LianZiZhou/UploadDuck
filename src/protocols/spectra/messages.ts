import { child, childrenOf, escapeXml, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { BackendError } from '../../core/errors.ts'

/** Part of an object that is stored in one piece and transferred with one request. */
export interface Blob { name: string; offset: number; length: number; inCache: boolean; versionId?: string; chunk: string }
export interface Chunk { id: string; number: number; blobs: Blob[] }
/** `MasterObjectList`: a job, or the part of it that is ready for transfer. */
export interface JobList { jobId: string; status: string; chunks: Chunk[] }

export interface ObjectSpec { name: string; /** Total size, for PUT jobs. */ size?: number; offset?: number; length?: number; versionId?: string }

function attribute(name: string, value: string | number | undefined): string {
  // Parsers replace raw line breaks and tabs in attributes with spaces.
  return value === undefined ? '' : ` ${name}="${escapeXml(String(value)).replace(/[\t\n\r]/g, c => `&#${c.charCodeAt(0)};`)}"`
}

/** The API reference calls the version attribute `Version_Id`, but the gateway and the vendor's SDKs use `VersionId`. */
export function objectsXml(objects: ObjectSpec[]): string {
  return '<Objects>' + objects.map(o => '<Object' + attribute('Name', o.name) + attribute('Size', o.size) + attribute('Length', o.length)
    + attribute('Offset', o.offset) + attribute('VersionId', o.versionId) + '/>').join('') + '</Objects>'
}

export const isTrue = (value: string | undefined): boolean => value?.trim().toLowerCase() === 'true'

function integer(value: string | undefined): number {
  const n = value === undefined || value.trim() === '' ? NaN : Number(value)
  if (!Number.isSafeInteger(n) || n < 0) throw new BackendError('interoperability', 'Invalid number in the job description of the server')
  return n
}

export function parseJob(root: XmlNode): JobList {
  const jobId = root.attrs.JobId
  if (root.name !== 'MasterObjectList' || !jobId) throw new BackendError('interoperability', 'The server did not return a job')
  const chunks = childrenOf(root, 'Objects').map((o): Chunk => {
    const id = o.attrs.ChunkId ?? ''
    return {
      id, number: integer(o.attrs.ChunkNumber),
      blobs: childrenOf(o, 'Object').map(b => ({
        name: b.attrs.Name ?? '', offset: integer(b.attrs.Offset), length: integer(b.attrs.Length), inCache: isTrue(b.attrs.InCache), chunk: id,
        ...(b.attrs.VersionId && { versionId: b.attrs.VersionId }),
      })),
    }
  })
  return { jobId, status: root.attrs.Status ?? '', chunks: chunks.sort((a, b) => a.number - b.number) }
}

export interface BucketInfo { id: string; name: string; policyId: string }
export function parseBucket(node: XmlNode): BucketInfo {
  return { id: trimmed(node, 'Id') ?? '', name: trimmed(node, 'Name') ?? '', policyId: trimmed(node, 'DataPolicyId') ?? '' }
}

export interface DataPolicy { id: string; name: string; versioning: string; checksumType: string; checksumRequired: boolean }
export function parsePolicy(node: XmlNode): DataPolicy {
  return {
    id: trimmed(node, 'Id') ?? '', name: trimmed(node, 'Name') ?? '', versioning: trimmed(node, 'Versioning')?.toUpperCase() ?? 'NONE',
    checksumType: trimmed(node, 'ChecksumType') ?? 'MD5', checksumRequired: isTrue(trimmed(node, 'EndToEndCrcRequired')),
  }
}

export function trimmed(node: XmlNode | undefined, ...names: string[]): string | undefined { return textOf(node, ...names)?.trim() || undefined }

/** Where an object is stored. */
export interface Placement { cached: boolean; pools: string[]; /** Bar code and state. */ tapes: { barcode: string; state: string }[]; targets: string[] }

/** `full_details` placement: one entry per blob, merged by object name. An object counts as cached when all of its blobs are. */
export function parsePlacement(root: XmlNode): Map<string, Placement> {
  const result = new Map<string, Placement>()
  const add = (list: string[], value: string | undefined) => { if (value && !list.includes(value)) list.push(value) }
  for (const blob of childrenOf(root, 'Object')) {
    const name = blob.attrs.Name ?? ''
    const cached = isTrue(blob.attrs.InCache)
    const entry = result.get(name) ?? { cached: true, pools: [], tapes: [], targets: [] }
    entry.cached &&= cached
    const media = child(blob, 'PhysicalPlacement')
    for (const pool of childrenOf(child(media, 'Pools'), 'Pool')) add(entry.pools, trimmed(pool, 'Name'))
    for (const tape of childrenOf(child(media, 'Tapes'), 'Tape')) {
      const barcode = trimmed(tape, 'BarCode') ?? trimmed(tape, 'Id') ?? ''
      if (!entry.tapes.some(t => t.barcode === barcode)) entry.tapes.push({ barcode, state: trimmed(tape, 'State')?.toUpperCase() ?? 'UNKNOWN' })
    }
    for (const [group, item] of [['AzureTargets', 'AzureTarget'], ['Ds3Targets', 'Ds3Target'], ['S3Targets', 'S3Target']] as const) {
      for (const target of childrenOf(child(media, group), item)) add(entry.targets, trimmed(target, 'Name'))
    }
    result.set(name, entry)
  }
  return result
}
