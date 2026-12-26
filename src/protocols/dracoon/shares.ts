import type { Choice, OpOptions, PathRef, ShareFeature, ShareOptions, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpClient } from '../../core/net/http.ts'
import { basename, dirname, isRoot } from '../../core/util/paths.ts'
import { formatDate, pages, parseDate } from './api.ts'
import type { Account, Share, UserInfo } from './api.ts'
import { encryptFileKey, generateUserKeyPair } from './crypto.ts'
import type { KeyRing } from './keys.ts'
import { userName } from './nodes.ts'
import type { NodeTree } from './nodes.ts'

/** Download and upload shares. Both are links that work without an account. */
export function shareFeature(http: HttpClient, tree: NodeTree, keys: KeyRing, account: Account, origin: string): ShareFeature {
  const finish = async (kind: 'download' | 'upload', item: PathRef, share: Share, { recipient, signal }: ShareOptions): Promise<UrlEntry> => {
    const url = `${origin}/public/${kind}-shares/${share.accessKey}`
    if (recipient) {
      await http.send({
        method: 'POST', url: `/shares/${kind}s/${share.id}/email`, retries: 0, ...(signal && { signal }),
        json: { recipients: [recipient], body: `${userName(account)} ${kind === 'download' ? 'has shared' : 'asks you to upload files to'} "${basename(item.path)}":\n\n${url}` },
      })
    }
    const expires = parseDate(share.expireAt)
    return { kind: 'share', url, label: kind === 'download' ? 'Download Share' : 'Upload Share', ...(expires !== undefined && { expires }) }
  }
  const expiration = ({ expires }: ShareOptions) => expires === undefined ? { enableExpiration: false } : { enableExpiration: true, expireAt: formatDate(expires) }

  return {
    password: true,
    download: {
      supported(item) {
        const known = tree.cached(item)
        return !isRoot(item) && item.versionId === undefined && known?.permissions?.manageDownloadShare !== false && !(known?.encrypted && known.type !== 'file')
      },
      async create(item, options = {}) {
        const { password, signal } = options
        const share = await tree.with(item, signal, async node => {
          const request = { nodeId: node.id, expiration: expiration(options) }
          const create = (more: object) => http.json<Share>({ method: 'POST', url: '/shares/downloads', retries: 0, json: { ...request, ...more }, ...(signal && { signal }) })
          if (!node.encrypted) return create(password ? { password } : {})
          if (node.type !== 'file') throw new BackendError('unsupported', 'Only single files of an encrypted data room can be shared.', { path: item.path })
          if (!password) throw new BackendError('invalid-argument', 'Encrypted files can only be shared with a password.', { path: item.path })
          const problem = await keys.checkPassword(password, signal)
          if (problem) throw new BackendError('invalid-argument', problem, { path: item.path })
          // The password opens a key pair made for this share, and the server must not learn it.
          const key = await keys.fileKey(node.id, signal)
          const keyPair = await generateUserKeyPair(await keys.newVersion(signal), password)
          return create({ keyPair, fileKey: encryptFileKey(key, keyPair.publicKeyContainer) })
        })
        return finish('download', item, share, options)
      },
    },
    upload: {
      supported(item) {
        return !isRoot(item) && item.type !== 'file' && item.versionId === undefined && tree.cached(item)?.permissions?.manageUploadShare !== false
      },
      async create(item, options = {}) {
        const { password, signal } = options
        const share = await tree.with(item, signal, node => {
          if (node.type === 'file') throw new BackendError('unsupported', 'Files can only be uploaded to folders and data rooms.', { path: item.path })
          return http.json<Share>({
            method: 'POST', url: '/shares/uploads', retries: 0, ...(signal && { signal }),
            json: { targetId: node.id, name: basename(item.path), expiration: expiration(options), ...(password && { password }) },
          })
        })
        return finish('upload', item, share, options)
      },
    },
    /** Users of the data room, by email address. */
    async recipients(item, { signal }: OpOptions = {}) {
      const room = await tree.roomOf(item.type === 'file' ? dirname(item.path) : item.path, signal)
      const out: Choice[] = []
      for await (const users of pages<{ userInfo: UserInfo }>(http, `/nodes/rooms/${room.id}/users`, { filter: 'isGranted:eq:true|effectivePerm:eq:any' }, signal)) {
        for (const { userInfo: user } of users) if (user.email && user.id !== account.id) out.push({ id: user.email, label: `${userName(user)} <${user.email}>` })
      }
      return out.sort((a, b) => a.label.localeCompare(b.label))
    },
  }
}