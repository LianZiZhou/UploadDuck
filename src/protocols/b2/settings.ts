import type { AclFeature, EncryptionFeature, LifecycleFeature, OpOptions, PathRef, RemoteItem, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { isFolder, volumeOf } from '../../core/util/paths.ts'
import { encryptFile, revert } from './copy.ts'
import { versionItem } from './files.ts'
import { attributesOf } from './metadata.ts'
import type { B2Services } from './services.ts'
import type { B2LifecycleRule } from './types.ts'
import { requestedEncryption } from './upload.ts'

const EVERYONE = { kind: 'group', identifier: 'AllUsers' } as const

/** Access is controlled per bucket: public buckets let everyone download, private ones nobody without a token. */
export function aclFeature(b2: B2Services, writable: boolean): AclFeature {
  const editable = (item: PathRef) => item.type === 'volume' && writable
  return {
    async get(item, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      const { bucketType } = await b2.buckets.read(volumeOf(item.path)!, signal)
      return { entries: bucketType === 'allPublic' ? [{ ...EVERYONE, displayName: 'Everyone', role: 'READ', editable: editable(item) }] : [], ...(bucketType && { canned: bucketType }) }
    },
    async set(item, acl, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      if (item.type !== 'volume') throw new BackendError('unsupported', 'Access can only be changed for the whole bucket', { path: item.path })
      if (!writable) throw new BackendError('access-denied', 'The connection does not allow changing buckets', { path: item.path })
      const readable = acl.entries.some(e => e.kind === EVERYONE.kind && e.identifier === EVERYONE.identifier && e.role === 'READ')
      await b2.buckets.update(volumeOf(item.path)!, { bucketType: readable ? 'allPublic' : 'allPrivate' }, signal)
    },
    roles: item => editable(item) ? ['READ'] : [],
    grantees: item => editable(item) ? [{ ...EVERYONE, label: 'Everyone' }] : [],
  }
}

export function encryptionFeature(b2: B2Services): EncryptionFeature {
  return {
    // B2 encrypts new files in any case; there is no unencrypted default to offer.
    options: async () => [{ algorithm: 'AES256', label: 'SSE-B2 (AES-256)' }],
    async get(item, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      if (!isFolder(item)) return attributesOf((await b2.files.find(item, signal)).file).encryption ?? { algorithm: 'none' }
      const setting = (await b2.buckets.read(volumeOf(item.path)!, signal)).defaultServerSideEncryption
      return setting?.isClientAuthorizedToRead ? { algorithm: setting.value?.algorithm ?? 'none' } : undefined
    },
    async set(item, setting, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      if (item.type === 'volume') await b2.buckets.update(volumeOf(item.path)!, { defaultServerSideEncryption: requestedEncryption(setting) ?? { mode: null } }, signal)
      else if (item.type === 'directory') throw new BackendError('unsupported', 'Encryption can be set for buckets and files', { path: item.path })
      else await encryptFile(b2, item, setting, signal)
    },
  }
}

type Days = Omit<B2LifecycleRule, 'fileNamePrefix'>

/** Effective rule for all files of the bucket. When several rules match, B2 applies the smallest number of days. */
function bucketRule(rules: B2LifecycleRule[] = []): Days {
  const all = rules.filter(r => r.fileNamePrefix === '')
  const days = (key: keyof Days) => { const set = all.flatMap(r => r[key] ?? []); return set.length ? Math.min(...set) : null }
  return {
    daysFromHidingToDeleting: days('daysFromHidingToDeleting'), daysFromUploadingToHiding: days('daysFromUploadingToHiding'),
    daysFromStartingToCancelingUnfinishedLargeFiles: days('daysFromStartingToCancelingUnfinishedLargeFiles'),
  }
}

/** Changes the rule for all files of the bucket and leaves those for certain prefixes alone. */
async function changeRule(b2: B2Services, volume: PathRef, days: Partial<Days>, signal?: AbortSignal): Promise<void> {
  const name = volumeOf(volume.path)!
  const { lifecycleRules = [], revision } = await b2.buckets.read(name, signal)
  const rule = { ...bucketRule(lifecycleRules), ...days }
  const rules = lifecycleRules.filter(r => r.fileNamePrefix !== '')
  // Rules without any effect are refused.
  if (Object.values(rule).some(value => value !== null)) rules.push({ fileNamePrefix: '', ...rule })
  await b2.buckets.update(name, { lifecycleRules: rules, ...(revision !== undefined && { ifRevisionIs: revision }) }, signal)
}

/** `transition` hides files some days after uploading, `expiration` deletes them some days after they were hidden or replaced. */
export function lifecycleFeature(b2: B2Services): LifecycleFeature {
  const HIDDEN = 'hidden'
  const valid = (days: number | undefined) => {
    if (days !== undefined && !(Number.isInteger(days) && days > 0)) throw new BackendError('invalid-argument', 'The number of days must be positive')
    return days ?? null
  }
  return {
    transitionClasses: [{ id: HIDDEN, label: 'Hidden' }],
    async get(volume, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      const rule = bucketRule((await b2.buckets.read(volumeOf(volume.path)!, signal)).lifecycleRules)
      return {
        ...(rule.daysFromUploadingToHiding && { transitionDays: rule.daysFromUploadingToHiding, transitionClass: HIDDEN }),
        ...(rule.daysFromHidingToDeleting && { expirationDays: rule.daysFromHidingToDeleting }),
      }
    },
    async set(volume, { transitionDays, expirationDays }, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      await changeRule(b2, volume, { daysFromUploadingToHiding: valid(transitionDays), daysFromHidingToDeleting: valid(expirationDays) }, signal)
    },
  }
}

/**
 * B2 always keeps old versions. The nearest to turning that off is "Keep only the last version" of its web console, a
 * lifecycle rule that deletes them after one day. Unlike with S3 this also affects the existing ones, so the user is asked.
 */
function versioningConfig(b2: B2Services): NonNullable<VersioningFeature['config']> {
  const get = async (volume: PathRef, { signal }: OpOptions = {}) => {
    throwIfAborted(signal)
    const { daysFromHidingToDeleting } = bucketRule((await b2.buckets.read(volumeOf(volume.path)!, signal)).lifecycleRules)
    return { enabled: daysFromHidingToDeleting !== 1 }
  }
  return {
    get,
    async set(volume, { enabled }, { signal }: OpOptions = {}) {
      if ((await get(volume, { ...(signal && { signal }) })).enabled === enabled) return
      const message = 'B2 will delete all previous versions and deleted files in this bucket for good, one day after they were replaced or deleted. This includes the existing ones.'
      if (!enabled && !await b2.confirm('Keep only the last version', message)) throw new BackendError('canceled')
      await changeRule(b2, volume, { daysFromHidingToDeleting: enabled ? null : 1 }, signal)
    },
  }
}

export function versioningFeature(b2: B2Services, can: { revert: boolean; delete: boolean; configure: boolean }): VersioningFeature {
  return {
    ...(can.configure && { config: versioningConfig(b2) }),
    async versions(file, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      const items: RemoteItem[] = []
      for await (const version of b2.files.history(file, signal)) {
        if (!version.current && version.file.action !== 'start') items.push(versionItem(volumeOf(file.path)!, version))
      }
      return items
    },
    ...(can.revert && { revert: (version: PathRef, options?: OpOptions) => revert(b2, version, options) }),
    deletable: can.delete,
  }
}
