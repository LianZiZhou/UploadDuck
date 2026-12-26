import { BackendError } from '../../core/errors.ts'
import { formatDate, parseDate } from './api.ts'
import type { ApiNode, Expiration } from './api.ts'

/* Properties of nodes that the metadata editor shows. */

export const CLASSIFICATION = 'Classification', EXPIRES = 'Expires', NOTES = 'Notes'
const CLASSIFICATIONS = ['public', 'internal', 'confidential', 'strictly confidential']

export interface NodeAttributes { classification?: number; expiration?: Expiration; notes?: string }

export function toMetadata(node: ApiNode): Record<string, string> {
  return {
    ...(node.classification && { [CLASSIFICATION]: CLASSIFICATIONS[node.classification - 1] ?? String(node.classification) }),
    ...(node.expireAt && { [EXPIRES]: node.expireAt }),
    ...(node.notes && { [NOTES]: node.notes }),
  }
}

/** Unknown names are ignored, unless `strict`. */
export function fromMetadata(metadata: Record<string, string>, strict = false): NodeAttributes {
  const out: NodeAttributes = {}
  for (const [name, value] of Object.entries(metadata)) {
    const text = value.trim()
    switch (name.toLowerCase()) {
      case 'classification': {
        const level = CLASSIFICATIONS.indexOf(text.toLowerCase()) + 1 || Number(text)
        if (![1, 2, 3, 4].includes(level)) throw new BackendError('invalid-argument', `The classification must be one of ${CLASSIFICATIONS.join(', ')}.`)
        out.classification = level
        break
      }
      case 'expires': {
        const time = parseDate(text)
        if (time === undefined) throw new BackendError('invalid-argument', 'The expiration must be a date like 2030-12-31.')
        out.expiration = { enableExpiration: true, expireAt: formatDate(time) }
        break
      }
      case 'notes': out.notes = value; break
      default: if (strict) throw new BackendError('invalid-argument', `DRACOON has no attribute "${name}". Possible are ${CLASSIFICATION}, ${EXPIRES} and ${NOTES}.`)
    }
  }
  return out
}

/** Properties that a new version or a changed node would otherwise lose. */
export function attributesOf(node: ApiNode): NodeAttributes {
  return {
    ...(node.classification && { classification: node.classification }), ...(node.notes && { notes: node.notes }),
    ...(node.expireAt && { expiration: { enableExpiration: true, expireAt: node.expireAt } }),
  }
}

/** Dates have to be sent with every change, since the server replaces them by the current time otherwise. */
export function timestampsOf(node: ApiNode, times: { modified?: number | undefined; created?: number | undefined } = {}): { timestampCreation?: string; timestampModification?: string } {
  const created = times.created !== undefined ? formatDate(times.created) : node.timestampCreation
  const modified = times.modified !== undefined ? formatDate(times.modified) : node.timestampModification
  return { ...(created && { timestampCreation: created }), ...(modified && { timestampModification: modified }) }
}
