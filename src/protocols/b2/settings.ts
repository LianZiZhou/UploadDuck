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
export function aclFeature(b2: B2Services): AclFeature {
  const editable = (item: PathRef) => item.type === 'volume' && b2.client.can('writeBuckets')
  return {
    async get(item, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      const { bucketType } = await b2.buckets.read(volumeOf(item.path)!, signal)
      return { entries: bucketType === 'allPublic' ? [{ ...EVERYONE, displayName: 'Everyone', role: 'READ', editable: editable(item) }] : [], ...(bucketType && { canned: bucketType }) }
    },
    async set(item, acl, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      if (item.type !== 'volume') throw new BackendError('unsupported', 'Access can only be changed for the whole bucket', { path: item.path })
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
      const days = { daysFromUploadingToHiding: valid(transitionDays), daysFromHidingToDeleting: valid(expirationDays) }
      const name = volumeOf(volume.path)!
      const { lifecycleRules = [], revision } = await b2.buckets.read(name, signal)
      const rule = { ...bucketRule(lifecycleRules), ...days }
      // Rules for certain prefixes are left alone.
      const rules = lifecycleRules.filter(r => r.fileNamePrefix !== '')
      // Rules without any effect are refused.
      if (Object.values(rule).some(value => value !== null)) rules.push({ fileNamePrefix: '', ...rule })
      await b2.buckets.update(name, { lifecycleRules: rules, ...(revision !== undefined && { ifRevisionIs: revision }) }, signal)
    },
  }
}

/**
 * There is nothing to configure: B2 always keeps old versions. "Keep only the last version" of its web console is the
 * lifecycle rule that deletes files one day after they were hidden or replaced.
 */
export function versioningFeature(b2: B2Services, can: { revert: boolean; delete: boolean }): VersioningFeature {
  return {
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
