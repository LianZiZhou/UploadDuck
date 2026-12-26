import type { EncryptionFeature, EncryptionSetting, MetadataFeature, OpOptions, PathRef, RestoreFeature, StorageClassFeature, VersioningFeature } from '../../core/contracts/index.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { child, escapeXml, textOf } from '../../core/net/xml.ts'
import { listKmsKeys } from './auth/kms.ts'
import { versioningConfig } from './buckets.ts'
import { ARCHIVED, storageClassChoices } from './choices.ts'
import { copyObject, rewrite } from './copy.ts'
import { hasCode } from './errors.ts'
import { head, rejectPending } from './files.ts'
import { versions } from './listing.ts'
import { bucketOf, encryptionFrom, isBucket, metadataFrom, METADATA_SUGGESTIONS, objectOf, versionQuery, xmlBody } from './objects.ts'
import { deleteKeys } from './remove.ts'
import type { S3Session } from './session.ts'

/** Properties of objects that are shown and changed in the info window. */

/** Undefined for buckets and for folders that exist only as prefix. */
async function headOf(s: S3Session, item: PathRef, options: OpOptions = {}): Promise<HttpResponse | undefined> {
  if (isBucket(item)) return undefined
  const response = await head(s, objectOf(item), { version: item, ...(item.type === 'directory' && { allow: [404] }), ...(options.signal && { signal: options.signal }) })
  return response.ok ? response : undefined
}

export function metadataFeature(s: S3Session): MetadataFeature {
  return {
    get: async (item, options) => { const response = await headOf(s, item, options); return response ? metadataFrom(response) : {} },
    set: (item, metadata, options) => rewrite(s, item, { metadata }, options),
    suggestions: METADATA_SUGGESTIONS,
  }
}

export function storageClassFeature(s: S3Session): StorageClassFeature {
  return {
    // Buckets have none.
    options: item => item && isBucket(item) ? [] : storageClassChoices(s.storageClasses),
    async get(item, options) {
      const response = await headOf(s, item, options)
      return response && (response.header('x-amz-storage-class') ?? 'STANDARD')
    },
    set: (item, storageClass, options) => rewrite(s, item, { storageClass }, options),
  }
}

export function encryptionFeature(s: S3Session): EncryptionFeature {
  return {
    async options(item, options) {
      const choices: (EncryptionSetting & { label: string })[] = [{ algorithm: 'none', label: 'None' }, { algorithm: 'AES256', label: 'SSE-S3 (AES-256)' }]
      if (!s.aws || s.legacySignature || !s.credentials) return choices
      choices.push({ algorithm: 'aws:kms', label: 'SSE-KMS (Default Key)' }, { algorithm: 'aws:kms:dsse', label: 'DSSE-KMS (Default Key)' })
      try {
        const region = item && item.path !== '/' ? await s.bucketRegion(bucketOf(item), options?.signal) : s.defaultRegion
        const keys = await listKmsKeys({ context: s.context, credentials: s.credentials, region, ...(options?.signal && { signal: options.signal }) })
        for (const k of keys) choices.push({ algorithm: 'aws:kms', key: k.arn, label: `SSE-KMS (${k.alias ?? k.id})` })
      } catch (e) {
        if (options?.signal?.aborted) throw e
        s.context.log.info('KMS keys cannot be listed', { reason: String(e) })
      }
      return choices
    },
    async get(item, options) {
      const response = await headOf(s, item, options)
      if (!isBucket(item)) return response && encryptionFrom(response)
      try {
        const root = await s.xml({ bucket: bucketOf(item), query: { encryption: '' }, ...(options?.signal && { signal: options.signal }) })
        const rule = child(child(root, 'Rule'), 'ApplyServerSideEncryptionByDefault')
        const algorithm = textOf(rule, 'SSEAlgorithm'), key = textOf(rule, 'KMSMasterKeyID')
        return algorithm ? { algorithm, ...(key && { key }) } : undefined
      } catch (e) {
        if (hasCode(e, 'ServerSideEncryptionConfigurationNotFoundError', 'NotImplemented')) return undefined
        throw e
      }
    },
    async set(item, setting, options) {
      if (!isBucket(item)) return rewrite(s, item, { encryption: setting }, options)
      const target = { bucket: bucketOf(item), query: { encryption: '' }, ...(options?.signal && { signal: options.signal }) }
      if (setting.algorithm === 'none') { await s.send({ ...target, method: 'DELETE' }); return }
      const key = setting.key ? `<KMSMasterKeyID>${escapeXml(setting.key)}</KMSMasterKeyID>` : ''
      await s.send({ ...target, method: 'PUT', ...xmlBody(`<ServerSideEncryptionConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>${escapeXml(setting.algorithm)}</SSEAlgorithm>${key}</ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>`) })
    },
  }
}

export function versioningFeature(s: S3Session): VersioningFeature {
  return {
    config: versioningConfig(s),
    versions: (file, options) => versions(s, file, options?.signal),
    async revert(version, options = {}) {
      rejectPending(version)
      const id = objectOf(version)
      const response = await head(s, id, { version, allow: [405], ...(options.signal && { signal: options.signal }) })
      // Removing a delete marker brings the file back.
      if (response.status === 405) await deleteKeys(s, id.bucket, [{ key: id.key, ...versionQuery(version) }], options)
      else await copyObject(s, id, id, { version, changes: { metadata: metadataFrom(response) }, ...(options.signal && { signal: options.signal }) })
    },
    deletable: true,
  }
}

export function restoreFeature(s: S3Session): RestoreFeature {
  return {
    supported: item => item.type === 'file' && !item.attributes.deleteMarker && (ARCHIVED.has(item.attributes.storageClass ?? '') || item.attributes.custom?.['s3.archive'] !== undefined),
    async restore(item, days, options) {
      const tier = s.options.getString('s3.glacier.restore.tier', 'Standard')
      const archived = await head(s, objectOf(item), { version: item, ...(options?.signal && { signal: options.signal }) })
      // Files of this class move back to the frequent access tier for good.
      const duration = archived.header('x-amz-storage-class') === 'INTELLIGENT_TIERING' ? '' : `<Days>${Math.max(1, Math.round(days))}</Days>`
      const body = xmlBody(`<RestoreRequest xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${duration}<GlacierJobParameters><Tier>${escapeXml(tier)}</Tier></GlacierJobParameters></RestoreRequest>`)
      try {
        await s.send({ method: 'POST', ...objectOf(item), query: { restore: '', ...versionQuery(item) }, ...body, ...(options?.signal && { signal: options.signal }) })
      } catch (e) { if (!hasCode(e, 'RestoreAlreadyInProgress')) throw e }
    },
  }
}
