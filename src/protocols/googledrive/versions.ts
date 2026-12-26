import type { OpOptions, PathRef, RemoteItem, VersioningFeature } from '../../core/contracts/index.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { FILES, located } from './api.ts'
import { revisionItem } from './items.ts'
import type { DriveTree } from './tree.ts'
import { FOLDER } from './types.ts'
import type { Revision } from './types.ts'

const REVISION_FIELDS = 'id,modifiedTime,size,md5Checksum,lastModifyingUser(displayName,emailAddress)'

export const revisionUrl = (file: string, revision: string): string => `${FILES}/${encodeURIComponent(file)}/revisions/${encodeURIComponent(revision)}`

export function getRevision(tree: DriveTree, file: string, revision: string, signal?: AbortSignal): Promise<Revision> {
  return tree.api.json<Revision>({ url: revisionUrl(file, revision), query: { fields: REVISION_FIELDS }, ids: [file], ...(signal && { signal }) })
}

async function versions(tree: DriveTree, ref: PathRef, options: OpOptions = {}): Promise<RemoteItem[]> {
  const { signal } = options
  try {
    throwIfAborted(signal)
    const file = await tree.follow(await tree.find(ref, signal), signal)
    // A link to the online editor always shows the current document.
    const view = tree.viewOf(file.mimeType)
    if (file.mimeType === FOLDER || (view && !view.exportType)) return []
    const revisions: Revision[] = []
    const pages = tree.api.pages<Revision>('revisions', REVISION_FIELDS, { url: `${FILES}/${encodeURIComponent(file.id)}/revisions`, query: { pageSize: 1000 }, ids: [file.id], ...(signal && { signal }) })
    for await (const page of pages) revisions.push(...page)
    revisions.sort((a, b) => (b.modifiedTime ?? '').localeCompare(a.modifiedTime ?? ''))
    const current = file.headRevisionId ?? revisions[0]?.id
    return revisions.filter(r => r.id !== current).map(revision => revisionItem(ref, file.id, revision))
  } catch (e) {
    throw located(e, ref.path, signal)
  }
}

/** Drive has no request that makes an old revision current. */
export function versioning(tree: DriveTree): VersioningFeature {
  return { deletable: true, versions: (file, options) => versions(tree, file, options) }
}
