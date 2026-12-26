import type { ShareFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { isFolder, isRoot } from '../../core/util/paths.ts'
import type { PCloudApi } from './api.ts'
import type { Answer } from './errors.ts'
import { addressOf } from './model.ts'

export function share(api: PCloudApi): ShareFeature {
  const expiry = (expires?: number) => expires !== undefined ? { expire: Math.floor(expires / 1000) } : {}
  return {
    password: true,
    download: {
      supported: item => !isRoot(item) && item.versionId === undefined,
      async create(item, options = {}) {
        const { password, expires, signal } = options
        const { link } = await api.call<Answer & { link: string }>(isFolder(item) ? 'getfolderpublink' : 'getfilepublink', {
          ...addressOf(item), ...expiry(expires), linkpassword: password,
        }, { signal, path: item.path, form: true })
        return { kind: 'share', url: link, label: password ? 'Public Link (password protected)' : 'Public Link', ...(expires !== undefined && { expires }) }
      },
    },
    upload: {
      supported: item => isFolder(item) && item.versionId === undefined,
      async create(item, options = {}) {
        const { password, expires, signal } = options
        if (password) throw new BackendError('unsupported', 'Upload links of pCloud cannot have a password', { path: item.path })
        // The comment is mandatory and the only thing that visitors see. It must not reveal the name of the folder.
        const { link } = await api.call<Answer & { link: string }>('createuploadlink', { ...addressOf(item), comment: 'Please upload your files here.', ...expiry(expires) }, { signal, path: item.path, form: true })
        return { kind: 'share', url: link, label: 'Upload Link', ...(expires !== undefined && { expires }) }
      },
    },
  }
}
