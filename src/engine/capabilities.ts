import type { DeleteFeature, OptionReader, ProtocolDescriptor, Session, SessionFeatures } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { throwIfAborted } from '../core/util/async.ts'
import { isRoot } from '../core/util/paths.ts'
import { isVolume, toNativePath } from '../protocols/local/paths.ts'
import type { Capabilities } from '../shared/api.ts'

/** CloudFront can serve the contents of any web server, which is what file servers usually hold. */
export function customOrigin(descriptor: ProtocolDescriptor, features: SessionFeatures): boolean {
  return descriptor.category === 'server' && descriptor.webUrlConfigurable && !features.cdn
}

export function customVersions(features: SessionFeatures, options: OptionReader): boolean {
  return options.getBoolean('versioning.enable', false) && !features.versioning
    && Boolean(features.write && features.mkdir && features.delete && (features.move || features.copy))
}

/** What the user can do on this connection, including what the engine makes up for. */
export function capabilitiesOf(session: Session, options: OptionReader): Capabilities {
  const { features: f, descriptor } = session
  const own = customVersions(f, options)
  const copy = Boolean(f.copy || f.write)
  return {
    write: Boolean(f.write), mkdir: Boolean(f.mkdir), touch: Boolean(f.touch || f.write), move: Boolean(f.move || (copy && f.delete)), copy,
    delete: Boolean(f.delete), trash: Boolean(f.delete?.trash), symlink: Boolean(f.symlink),
    permissions: Boolean(f.permissions), owner: Boolean(f.permissions?.setOwner), group: Boolean(f.permissions?.setGroup), timestamps: Boolean(f.timestamps),
    acl: Boolean(f.acl), metadata: Boolean(f.metadata), storageClass: Boolean(f.storageClass), encryption: Boolean(f.encryption), location: Boolean(f.location),
    versions: Boolean(f.versioning) || own, revert: Boolean(f.versioning?.revert) || own, versioningConfig: Boolean(f.versioning?.config),
    lifecycle: Boolean(f.lifecycle), logging: Boolean(f.logging), transferAcceleration: Boolean(f.transferAcceleration), serverSearch: Boolean(f.search), quota: Boolean(f.quota),
    shareDownload: Boolean(f.share?.download), shareUpload: Boolean(f.share?.upload), sharePassword: Boolean(f.share?.password), shareSearch: f.share?.recipientSearch === true,
    ...(f.share?.maxDays && { shareMaxDays: f.share.maxDays }),
    command: Boolean(f.command), restore: Boolean(f.restore), cdn: Boolean(f.cdn) || customOrigin(descriptor, f),
    archive: f.archive ? [...f.archive.formats] : [],
    regions: f.location ? f.location.options() : [], ...(f.location?.defaultRegion !== undefined && { defaultRegion: f.location.defaultRegion }),
  }
}

const READING = ['home', 'list', 'stat', 'read', 'checksum', 'search', 'quota', 'urls', 'location'] as const satisfies (keyof SessionFeatures)[]

/** Files on this computer are deleted like in its file manager. When the system refuses that, nothing is deleted. */
export function withSystemTrash(session: Session, moveToTrash: (path: string) => Promise<void>): Session {
  const trash: DeleteFeature['trash'] = async (items, { signal, onDeleted } = {}) => {
    for (const item of items) {
      throwIfAborted(signal)
      if (isRoot(item) || isVolume(item.path)) throw new BackendError('unsupported', 'A drive cannot be moved or deleted', { path: item.path })
      try { await moveToTrash(toNativePath(item.path)) } catch (e) {
        const { code, message } = toBackendError(e, { fallback: 'local-io' })
        throw new BackendError(code === 'local-not-found' ? 'not-found' : code, message, { path: item.path, cause: e })
      }
      onDeleted?.(item)
    }
  }
  return replaceFeatures(session, f => f.delete ? { ...f, delete: { ...f.delete, trash } } : f)
}

export function replaceFeatures(session: Session, replace: (features: SessionFeatures) => SessionFeatures): Session {
  return new Proxy(session, {
    get(target, key) {
      if (key === 'features') return replace(target.features)
      const value = Reflect.get(target, key, target) as unknown
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

/** A session that can only look, for bookmarks marked as read-only. */
export function readOnly(session: Session): Session {
  return replaceFeatures(session, f => Object.fromEntries(READING.filter(k => f[k] !== undefined).map(k => [k, f[k]])) as unknown as SessionFeatures)
}
