import type { Checksum, ChecksumAlgorithm, MetadataFeature, OpOptions, PathRef, Quota, RemoteItem, ShareFeature, TimestampFeature, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { isRoot } from '../../core/util/paths.ts'
import { FILES, located } from './api.ts'
import { inTrash, isFixed, isSharedDrive, MY_DRIVE } from './tree.ts'
import type { DriveTree } from './tree.ts'
import type { About, DriveFile, Revision } from './types.ts'
import { getRevision } from './versions.ts'

async function patch(tree: DriveTree, id: string, json: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
  const response = await tree.api.request({ method: 'PATCH', url: `${FILES}/${encodeURIComponent(id)}`, query: { supportsAllDrives: true, fields: 'id' }, json, ids: [id], ...(signal && { signal }) })
  await response.discard()
}

function readFields<K extends keyof DriveFile>(tree: DriveTree, id: string, fields: K[], signal?: AbortSignal): Promise<Pick<DriveFile, K>> {
  return tree.api.json({ url: `${FILES}/${encodeURIComponent(id)}`, query: { supportsAllDrives: true, fields: fields.join(',') }, ids: [id], ...(signal && { signal }) })
}

/** Runs `fn` with the id of the item at `ref`. */
async function on<T>(tree: DriveTree, ref: PathRef, options: OpOptions | undefined, fn: (id: string, signal?: AbortSignal) => Promise<T>): Promise<T> {
  const signal = options?.signal
  try {
    throwIfAborted(signal)
    if (isFixed(ref.path) || isSharedDrive(ref.path)) throw new BackendError('unsupported', 'This is not possible for top-level folders')
    return await fn(ref.fileId ?? (await tree.find(ref, signal)).id, signal)
  } catch (e) {
    throw located(e, ref.path, signal)
  }
}

export function timestamps(tree: DriveTree): TimestampFeature {
  return {
    set: (item, { modified }, options) => on(tree, item, options, async (id, signal) => {
      if (modified === undefined) throw new BackendError('unsupported', 'Google Drive only accepts a creation date for new files')
      await patch(tree, id, { modifiedTime: new Date(modified).toISOString() }, signal)
    }),
  }
}

/** Custom properties. `appProperties` are only visible to the application that has set them, `properties` to all. */
export function metadata(tree: DriveTree): MetadataFeature {
  const get = (id: string, signal?: AbortSignal) => readFields(tree, id, ['properties', 'appProperties'], signal)
  return {
    get: (item, options) => on(tree, item, options, async (id, signal) => { const file = await get(id, signal); return { ...file.appProperties, ...file.properties } }),
    set: (item, values, options) => on(tree, item, options, async (id, signal) => {
      const { properties = {}, appProperties = {} } = await get(id, signal)
      const isPrivate = (key: string) => Object.hasOwn(appProperties, key) && !Object.hasOwn(properties, key)
      // Properties that are left out stay unchanged; null removes them.
      const cleared = (old: object) => Object.fromEntries(Object.keys(old).filter(key => !Object.hasOwn(values, key)).map(key => [key, null]))
      const pick = (wanted: boolean) => Object.fromEntries(Object.entries(values).filter(([key]) => isPrivate(key) === wanted))
      await patch(tree, id, { properties: { ...cleared(properties), ...pick(false) }, appProperties: { ...cleared(appProperties), ...pick(true) } }, signal)
    }),
  }
}

export function checksum(tree: DriveTree, file: PathRef, algorithm: ChecksumAlgorithm = 'md5', options: OpOptions = {}): Promise<Checksum | undefined> {
  return on(tree, file, options, async (id, signal) => {
    const { fileId, versionId } = file
    const target = fileId !== undefined && versionId !== undefined ? undefined : (await tree.follow(await tree.find(file, signal), signal)).id
    const hashes: Pick<DriveFile, 'md5Checksum' | 'sha1Checksum' | 'sha256Checksum'> | Revision = versionId !== undefined
      ? await getRevision(tree, id, versionId, signal) : await readFields(tree, target ?? id, ['md5Checksum', 'sha1Checksum', 'sha256Checksum'], signal)
    const hash = { md5: hashes.md5Checksum, sha1: 'sha1Checksum' in hashes ? hashes.sha1Checksum : undefined, sha256: 'sha256Checksum' in hashes ? hashes.sha256Checksum : undefined }[algorithm as string]
    return hash ? { algorithm, hash: hash.toLowerCase() } : undefined
  })
}

export async function quota(tree: DriveTree, options: OpOptions = {}): Promise<Quota> {
  throwIfAborted(options.signal)
  const { storageQuota } = await tree.api.json<About>({ url: '/drive/v3/about', query: { fields: 'storageQuota(limit,usage)' }, ...(options.signal && { signal: options.signal }) })
  const used = Number(storageQuota?.usage ?? 0)
  // Accounts with unlimited storage have no limit.
  return { used, ...(storageQuota?.limit !== undefined && { available: Math.max(0, Number(storageQuota.limit) - used) }) }
}

/** Makes a file readable for everyone who knows its link. */
export function share(tree: DriveTree): ShareFeature {
  return {
    password: false,
    maxDays: { download: 0 },
    download: {
      supported: item => !isFixed(item.path) && !isSharedDrive(item.path) && !inTrash(item.path) && item.versionId === undefined,
      create: (item, options = {}) => on(tree, item, options, async (_id, signal) => {
        // Ignoring these would publish the file with less protection than asked for.
        if (options.password !== undefined) throw new BackendError('unsupported', 'Google Drive links cannot be protected with a password')
        if (options.expires !== undefined) throw new BackendError('unsupported', 'Google Drive links do not expire')
        const { id } = await tree.follow(await tree.select(item, signal), signal)
        const permissions = { url: `${FILES}/${encodeURIComponent(id)}/permissions`, ids: [id], ...(signal && { signal }) }
        let shared = false
        for await (const page of tree.api.pages<{ type: string }>('permissions', 'type', { ...permissions, query: { supportsAllDrives: true, pageSize: 100 } })) shared ||= page.some(p => p.type === 'anyone')
        // An existing link may allow more than reading and stays as it is.
        if (!shared) {
          const response = await tree.api.request({ ...permissions, method: 'POST', query: { supportsAllDrives: true, fields: 'id' }, json: { type: 'anyone', role: 'reader', allowFileDiscovery: false } })
          await response.discard()
        }
        // The link may contain a resource key, which exists only now.
        const { webViewLink } = await readFields(tree, id, ['webViewLink'], signal)
        if (!webViewLink) throw new BackendError('interoperability', 'Google Drive did not return a link')
        return { kind: 'share', url: webViewLink, label: 'Shared Link' }
      }),
    },
  }
}

export async function urls(item: RemoteItem): Promise<UrlEntry[]> {
  const url = item.attributes.link ?? (isRoot(item) || item.path === MY_DRIVE ? 'https://drive.google.com/drive/my-drive'
    : item.fileId === undefined ? undefined : `https://drive.google.com/open?id=${encodeURIComponent(item.fileId)}`)
  return url === undefined ? [] : [{ kind: 'web', url, label: 'Google Drive Web URL' }]
}
