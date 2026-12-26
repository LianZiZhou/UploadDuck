import type { SessionFeatures } from '../../core/contracts/index.ts'
import { aclFeature } from './acl.ts'
import { accelerationFeature, lifecycleFeature, locationFeature, loggingFeature } from './buckets.ts'
import { copyFeature, moveFeature } from './copy.ts'
import { checksum, mkdir, read, stat, storedChecksum, touch, write } from './files.ts'
import { list, search } from './listing.ts'
import { multipartFeature } from './multipart.ts'
import { encryptionFeature, metadataFeature, restoreFeature, storageClassFeature, versioningFeature } from './properties.ts'
import { deleteFeature } from './remove.ts'
import type { S3Session } from './session.ts'
import { shareFeature, urls } from './urls.ts'

/** Everything a store with the S3 API can do; some features exist at Amazon only. */
export function createFeatures(s: S3Session): SessionFeatures {
  const { cdn } = s
  const { bucket } = s.endpoint
  const verified = storedChecksum(s) ?? (s.legacySignature ? 'md5' : s.credentials ? 'sha256' : undefined)
  return {
    home: async () => bucket ? { path: '/' + bucket, type: 'volume' } : { path: '/', type: 'directory' },
    list: (directory, options) => list(s, directory, options),
    stat: (path, options) => stat(s, path, options),
    read: (file, options) => read(s, file, options),
    write: (file, source, options) => write(s, file, source, options),
    mkdir: (directory, options) => mkdir(s, directory, options),
    touch: (file, options) => touch(s, file, options),
    move: moveFeature(s), copy: copyFeature(s), delete: deleteFeature(s), multipart: multipartFeature(s),
    ...(verified && { checksumAlgorithm: verified }),
    acl: aclFeature(s), metadata: metadataFeature(s), storageClass: storageClassFeature(s), encryption: encryptionFeature(s),
    checksum: (file, algorithm, options) => checksum(s, file, algorithm, options),
    location: locationFeature(s), versioning: versioningFeature(s), lifecycle: lifecycleFeature(s),
    ...(s.aws && s.credentials && { logging: loggingFeature(s), restore: restoreFeature(s) }),
    ...(s.aws && s.credentials && !s.endpoint.dnsSuffix.endsWith('.cn') && s.endpoint.derivable && { transferAcceleration: accelerationFeature(s) }),
    search: (directory, query, options) => search(s, directory, query, options),
    share: shareFeature(s),
    urls: async (file, options) => [...await urls(s, file, options), ...cdn?.urls(file) ?? []],
    ...(cdn && { cdn }),
  }
}
