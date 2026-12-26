import type { PathRef, ShareFeature, ShareOptions, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { isFolder, isRoot } from '../../core/util/paths.ts'
import type { StoregateApi } from './api.ts'
import { parseDate } from './shared.ts'
import { FLAG, SHARE_AUTH } from './types.ts'
import type { FileShare, ShareSettings, StoregateFile } from './types.ts'

/** A file has at most one public link, which serves downloads and, for folders, uploads. */
export function shareFeature(api: StoregateApi, fileOf: (item: PathRef, signal?: AbortSignal) => Promise<StoregateFile>, passwordRequired: boolean): ShareFeature {
  async function create(item: PathRef, upload: boolean, { password, expires, signal }: ShareOptions = {}): Promise<UrlEntry> {
    const { id: fileId, flags = 0 } = await fileOf(item, signal)
    const options = signal ? { signal } : {}
    const existing = (flags & FLAG.shared) === 0 ? undefined : await api.json<FileShare>({ resource: `fileshares/fileid/${encodeURIComponent(fileId)}`, ...options })
    if (passwordRequired && !password && !existing?.password) {
      throw new BackendError('invalid-argument', 'This Storegate account only allows links that are protected with a password', { path: item.path })
    }
    // An existing link keeps what it has: it must not lose its protection because of a second one.
    const changes: Partial<ShareSettings> = {
      ...(password && { password, authMethod: SHARE_AUTH.password }),
      ...(expires !== undefined && { accessUntil: new Date(expires).toISOString() }),
      ...(upload ? !existing?.allowUpload && { allowUpload: true } : existing?.allowDownload === false && { allowDownload: true }),
    }
    let share = existing
    if (!share) {
      const settings: ShareSettings = {
        password: '', accessLimit: -1, accessUntil: null, authMethod: SHARE_AUTH.none,
        allowDownload: !upload, allowUpload: false, uploadHideContents: upload, uploadNotificationEmails: [],
        allowOfficeOnline: false, allowOfficeOnlineEdit: false, bankIDContacts: [], hideSharerName: false, allowComments: false, ...changes,
      }
      share = await api.json<FileShare>({ method: 'POST', resource: 'fileshares', json: { fileId, ...settings }, ...options })
    } else if (Object.keys(changes).length) {
      share = await api.json<FileShare>({ method: 'PUT', resource: `fileshares/${encodeURIComponent(share.id)}`, json: { ...share, ...changes }, ...options })
    }
    if (!share.url) throw new BackendError('interoperability', 'Storegate did not return the address of the link', { path: item.path })
    const until = parseDate(share.accessUntil)
    return { kind: 'share', url: share.url, label: upload ? 'Upload Link' : 'Download Link', ...(until !== undefined && until > 0 && { expires: until }) }
  }
  const inside = (item: PathRef) => !isRoot(item)
  return {
    password: true,
    download: { supported: inside, create: (item, options) => create(item, false, options) },
    upload: { supported: item => inside(item) && isFolder(item), create: (item, options) => create(item, true, options) },
  }
}
