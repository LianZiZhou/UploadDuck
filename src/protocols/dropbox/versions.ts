import type { OpOptions, PathRef, RemoteItem, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { makeItem } from '../../core/util/paths.ts'
import type { DropboxApi } from './api.ts'
import { fileAttributes } from './model.ts'
import type { FileMetadata } from './model.ts'

/** Maximum of the endpoint. */
const PAGE = 100

interface Revisions { is_deleted: boolean; entries: FileMetadata[]; has_more?: boolean }

function revisions(api: DropboxApi, file: PathRef, limit: number, before: string | undefined, options: OpOptions): Promise<Revisions> {
  return api.rpc<Revisions>('files/list_revisions', { path: file.path, mode: 'path', limit, ...(before !== undefined && { before_rev: before }) },
    { signal: options.signal, path: file.path })
}

export function versioning(api: DropboxApi): VersioningFeature {
  return {
    deletable: false,
    async versions(file, options = {}) {
      const items: RemoteItem[] = []
      let page = await revisions(api, file, PAGE, undefined, options)
      // The first revision is the current file unless the file has been deleted.
      let entries = page.is_deleted ? page.entries : page.entries.slice(1)
      for (;;) {
        items.push(...entries.map(m => makeItem(file.path, 'file', { ...fileAttributes(m), previousVersion: true }, { fileId: m.id, versionId: m.rev })))
        const last = page.entries.at(-1)
        if (!page.has_more || !last) return items
        page = await revisions(api, file, PAGE, last.rev, options)
        entries = page.entries
      }
    },
    async revert(version, options = {}) {
      // Deleted files are listed without a revision. Bring back their latest content.
      const rev = version.versionId ?? (await revisions(api, version, 1, undefined, options)).entries[0]?.rev
      if (rev === undefined) throw new BackendError('not-found', 'There is no version to restore', { path: version.path })
      await api.rpc('files/restore', { path: version.path, rev }, { signal: options.signal, path: version.path })
    },
  }
}
