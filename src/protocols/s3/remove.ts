import type { DeleteFeature, OpOptions, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { childrenOf, escapeXml, textOf } from '../../core/net/xml.ts'
import { mapLimit } from '../../core/util/async.ts'
import { isFolder, isRoot, keyOf } from '../../core/util/paths.ts'
import { isAddressable } from './endpoints.ts'
import { hasCode, s3Error } from './errors.ts'
import type { S3Error } from './errors.ts'
import { head } from './files.ts'
import { listPages, prefixOf, versionPages } from './listing.ts'
import { promptMfa } from './mfa.ts'
import { abortUpload } from './multipart.ts'
import { bucketOf, isBucket, xmlBody } from './objects.ts'
import type { S3Session } from './session.ts'

export interface KeyVersion { key: string; versionId?: string }
/** Limit of one DeleteObjects request. */
const BATCH = 1000

/** XML 1.0 has no representation for control characters. */
const inXml = (key: string) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(key)
const escapeKey = (key: string) => escapeXml(key).replace(/[\t\n\r]/g, c => `&#${c.charCodeAt(0)};`)

async function deleteOne(s: S3Session, bucket: string, item: KeyVersion, mfa: string | undefined, options: OpOptions): Promise<void> {
  await s.send({
    method: 'DELETE', bucket, key: item.key, query: { versionId: item.versionId }, ...(mfa && { headers: { 'x-amz-mfa': mfa } }), ...(options.signal && { signal: options.signal }),
  })
}

/** Returns the first failure, if any. */
async function deleteBatch(s: S3Session, bucket: string, items: KeyVersion[], mfa: string | undefined, options: OpOptions): Promise<S3Error | undefined> {
  const objects = items.map(i => `<Object><Key>${escapeKey(i.key)}</Key>${i.versionId === undefined ? '' : `<VersionId>${escapeXml(i.versionId)}</VersionId>`}</Object>`)
  const { body, headers } = xmlBody(`<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${objects.join('')}</Delete>`)
  const { root, response } = await s.document({ method: 'POST', bucket, query: { delete: '' }, body: body!, headers: { ...headers, ...(mfa && { 'x-amz-mfa': mfa }) }, ...(options.signal && { signal: options.signal }) })
  const errors = childrenOf(root, 'Error').filter(e => !['NoSuchKey', 'NoSuchVersion'].includes(textOf(e, 'Code') ?? ''))
  if (!errors.length) return undefined
  if (errors.length > 1) s.context.log.warn('Some objects were not deleted', { bucket, count: errors.length })
  return s3Error(response, errors[0]!, `/${bucket}/${textOf(errors[0], 'Key') ?? ''}`)
}

/** Deletes any number of objects or versions of one bucket. */
export async function deleteKeys(s: S3Session, bucket: string, items: KeyVersion[], options: OpOptions = {}): Promise<void> {
  const bulk = s.bulkDelete && (items.length > 1 || !items.every(i => isAddressable(i.key))) ? items.filter(i => inXml(i.key)) : []
  const single = bulk.length === items.length ? [] : items.filter(i => !bulk.length || !inXml(i.key))
  for (let i = 0; i < bulk.length; i += BATCH) {
    const batch = bulk.slice(i, i + BATCH)
    try {
      await withMfa(s, bucket, batch, async mfa => { const e = await deleteBatch(s, bucket, batch, mfa, options); if (e) throw e }, options)
    } catch (e) {
      if (i > 0 || !hasCode(e, 'NotImplemented', 'MethodNotAllowed') && !(e instanceof BackendError && e.code === 'unsupported')) throw e
      s.context.log.info('Server cannot delete several objects at once')
      s.bulkDelete = false
      return deleteKeys(s, bucket, items, options)
    }
  }
  await mapLimit(single, 8, item => withMfa(s, bucket, [item], mfa => deleteOne(s, bucket, item, mfa, options), options))
}

/** Buckets with MFA Delete need a fresh token for every request that removes a version permanently. */
async function withMfa(s: S3Session, bucket: string, items: KeyVersion[], run: (mfa?: string) => Promise<void>, options: OpOptions): Promise<void> {
  try { await run() } catch (e) {
    if (!hasCode(e, 'AccessDenied') || !items.some(i => i.versionId !== undefined) || !await requiresMfa(s, bucket, options)) throw e
    await run(await promptMfa(s, options.signal))
  }
}
async function requiresMfa(s: S3Session, bucket: string, options: OpOptions): Promise<boolean> {
  try {
    const root = await s.xml({ bucket, query: { versioning: '' }, ...(options.signal && { signal: options.signal }) })
    return (textOf(root, 'MfaDelete') ?? textOf(root, 'MFADelete')) === 'Enabled'
  } catch (e) { if (options.signal?.aborted) throw e; return false }
}

/** Keys of folders. */
export const isPlaceholder = (key: string): boolean => key.endsWith('/')

/** Folders that a store on a file system keeps although their last file is gone. Object stores have none. */
async function emptyFolders(s: S3Session, bucket: string, prefix: string, known: Set<string>, options: OpOptions): Promise<void> {
  const signal = options.signal && { signal: options.signal }
  if (prefix && !known.has(prefix) && (await head(s, { bucket, key: prefix }, { allow: [403, 404], ...signal })).ok) known.add(prefix)
  for await (const page of listPages(s, { bucket, prefix, delimiter: '/', ...signal })) {
    for (const p of page.prefixes) if (p.startsWith(prefix) && p.length > prefix.length) await emptyFolders(s, bucket, p, known, options)
  }
}

/** Ends the deletion of a folder whose files are gone: removes the placeholders, the inner ones first. */
export async function deleteFolders(s: S3Session, bucket: string, prefix: string, placeholders: string[], options: OpOptions): Promise<void> {
  const keys = new Set(placeholders)
  if (!s.aws) await emptyFolders(s, bucket, prefix, keys, options)
  await deleteKeys(s, bucket, [...keys].sort().reverse().map(key => ({ key })), options)
}

/** Deletes everything below a prefix. Placeholders follow at the end, because stores that keep files in real folders ignore the deletion of one with contents. */
async function deleteTree(s: S3Session, directory: PathRef, options: OpOptions & { onDeleted?: (item: PathRef) => void }): Promise<void> {
  const bucket = bucketOf(directory)
  const folders: string[] = []
  for await (const page of listPages(s, { bucket, prefix: prefixOf(directory), ...(options.signal && { signal: options.signal }) })) {
    const files = page.objects.filter(o => !isPlaceholder(o.key))
    await deleteKeys(s, bucket, files.map(({ key }) => ({ key })), options)
    for (const { key } of files) options.onDeleted?.({ path: `/${bucket}/${key}`, type: 'file' })
    for (const { key } of page.objects) if (isPlaceholder(key)) folders.push(key)
  }
  await deleteFolders(s, bucket, prefixOf(directory), folders, options)
}

/**
 * Old versions keep a bucket from being deleted. That has to be known before anything else is deleted, because afterwards all
 * files would be gone and the bucket still there. Returns whether the user agreed to lose them.
 */
async function confirmVersions(s: S3Session, bucket: string, options: OpOptions): Promise<boolean> {
  const signal = options.signal && { signal: options.signal }
  try {
    const status = textOf(await s.xml({ bucket, query: { versioning: '' }, ...signal }), 'Status')
    if (!status) return false
    let found = false
    for await (const page of versionPages(s, { bucket, prefix: '', pageSize: 1, ...signal })) if (found = page.items.length > 0) break
    if (!found) return false
  } catch (e) {
    if (options.signal?.aborted || hasCode(e, 'NoSuchBucket')) throw e
    s.context.log.info('Versioning of the bucket is unknown', { bucket, reason: String(e) })
    return false
  }
  if (await s.context.login.confirm('Delete bucket', `The bucket ${bucket} keeps previous versions of its files. Delete all versions permanently together with the bucket?`, { ok: 'Delete' })) return true
  throw new BackendError('canceled')
}

async function deleteBucket(s: S3Session, item: PathRef, options: OpOptions & { onDeleted?: (item: PathRef) => void }): Promise<void> {
  const bucket = bucketOf(item)
  const signal = options.signal && { signal: options.signal }
  if (await confirmVersions(s, bucket, options)) {
    for await (const page of versionPages(s, { bucket, prefix: '', ...signal })) await deleteKeys(s, bucket, page.items, options)
  } else await deleteTree(s, item, options)
  await s.send({ method: 'DELETE', bucket, ...signal })
}

export function deleteFeature(s: S3Session): DeleteFeature {
  return {
    recursive: true,
    async run(items, options = {}) {
      const files = new Map<string, PathRef[]>()
      for (const item of items) {
        if (isRoot(item)) throw new BackendError('unsupported', 'The list of buckets cannot be deleted')
        if (isBucket(item) || isFolder(item)) continue
        if (item.fileId !== undefined) {
          await abortUpload(s, { id: item.fileId, file: { path: item.path, type: 'file' } }, options)
          options.onDeleted?.(item)
          continue
        }
        const bucket = bucketOf(item)
        files.set(bucket, [...files.get(bucket) ?? [], item])
      }
      for (const [bucket, refs] of files) {
        for (let i = 0; i < refs.length; i += BATCH) {
          const batch = refs.slice(i, i + BATCH)
          await deleteKeys(s, bucket, batch.map(r => ({ key: keyOf(r.path), ...(r.versionId !== undefined && { versionId: r.versionId }) })), options)
          for (const ref of batch) options.onDeleted?.(ref)
        }
      }
      for (const item of items) {
        if (!isBucket(item) && !isFolder(item)) continue
        if (item.versionId !== undefined) await deleteKeys(s, bucketOf(item), [{ key: keyOf(item.path) + '/', versionId: item.versionId }], options)
        else await (isBucket(item) ? deleteBucket : deleteTree)(s, item, options)
        options.onDeleted?.(item)
      }
    },
  }
}
