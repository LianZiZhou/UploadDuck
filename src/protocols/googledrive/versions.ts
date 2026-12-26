import type { OpOptions, PathRef, RemoteItem, VersioningFeature } from '../../core/contracts/index.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { joinPath } from '../../core/util/paths.ts'
import { FILES, isNotFound, located } from './api.ts'
import { revisionItem } from './items.ts'
import { parentIdOf } from './tree.ts'
import type { DriveTree } from './tree.ts'
import { FOLDER, GOOGLE_TYPE } from './types.ts'
import type { DriveFile, Revision } from './types.ts'

const REVISION_FIELDS = 'id,modifiedTime,size,md5Checksum,lastModifyingUser(displayName,emailAddress)'

export const revisionUrl = (file: string, revision: string): string => `${FILES}/${encodeURIComponent(file)}/revisions/${encodeURIComponent(revision)}`

export function getRevision(tree: DriveTree, file: string, revision: string, signal?: AbortSignal): Promise<Revision> {
  return tree.api.json<Revision>({ url: revisionUrl(file, revision), query: { fields: REVISION_FIELDS }, ids: [file], ...(signal && { signal }) })
}

const listUrl = (file: DriveFile): string => `${FILES}/${encodeURIComponent(file.id)}/revisions`

/** All revisions but the current one, newest first. */
function previous(ref: PathRef, file: DriveFile, revisions: Revision[]): RemoteItem[] {
  revisions.sort((a, b) => (b.modifiedTime ?? '').localeCompare(a.modifiedTime ?? ''))
  const current = file.headRevisionId ?? revisions[0]?.id
  return revisions.filter(r => r.id !== current).map(revision => revisionItem(ref, file.id, revision))
}

/** Previous versions of the files among `files`, which are in the folder at `parent`, with as few requests as possible. */
export async function previousVersions(tree: DriveTree, parent: string, files: DriveFile[], signal?: AbortSignal): Promise<RemoteItem[]> {
  const wanted = files.filter(f => !f.mimeType.startsWith(GOOGLE_TYPE) && f.capabilities?.canReadRevisions)
  const results = await tree.api.batch<{ revisions?: Revision[]; nextPageToken?: string }>(wanted.map(f => ({
    method: 'GET', url: listUrl(f), query: { pageSize: 1000, fields: `nextPageToken,revisions(${REVISION_FIELDS})` }, ids: [f.id],
  })), signal)
  const items: RemoteItem[] = []
  for (const [i, { value, error }] of results.entries()) {
    const file = wanted[i]!
    const path = joinPath(parent, tree.segment(file)), parentId = parentIdOf(path, file)
    const ref: PathRef = { path, type: 'file', fileId: file.id, ...(parentId !== undefined && { parentId }) }
    if (value) items.push(...value.nextPageToken ? await versions(tree, ref, signal && { signal }) : previous(ref, file, value.revisions ?? []))
    // Deleted or no longer shared since the folder was read.
    else if (error && !isNotFound(error) && error.code !== 'access-denied') throw error
  }
  return items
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
    const pages = tree.api.pages<Revision>('revisions', REVISION_FIELDS, { url: listUrl(file), query: { pageSize: 1000 }, ids: [file.id], ...(signal && { signal }) })
    for await (const page of pages) revisions.push(...page)
    return previous(ref, file, revisions)
  } catch (e) {
    throw located(e, ref.path, signal)
  }
}

/** Drive has no request that makes an old revision current. */
export function versioning(tree: DriveTree): VersioningFeature {
  return { deletable: true, versions: (file, options) => versions(tree, file, options) }
}
