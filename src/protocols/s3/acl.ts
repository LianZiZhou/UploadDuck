import type { Acl, AclFeature, OpOptions, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { hasCode } from './errors.ts'
import { ALL_USERS, AUTHENTICATED_USERS, buildAcl, isDefaultAcl, LOG_DELIVERY, parseAcl } from './grants.ts'
import type { OwnedAcl } from './grants.ts'
import { bucketOf, isBucket, objectOf, versionQuery, xmlBody } from './objects.ts'
import type { S3Session } from './session.ts'

export async function getAcl(s: S3Session, bucket: string, key: string | undefined, version?: PathRef, signal?: AbortSignal): Promise<OwnedAcl> {
  const root = await s.xml({ bucket, ...(key !== undefined && { key }), query: { acl: '', ...(version && versionQuery(version)) }, ...(signal && { signal }) })
  return parseAcl(root)
}

const targetOf = (item: PathRef) => isBucket(item) ? { bucket: bucketOf(item) } : objectOf(item)

export async function readAcl(s: S3Session, item: PathRef, options: OpOptions = {}): Promise<OwnedAcl> {
  const { bucket, key } = targetOf(item) as { bucket: string; key?: string }
  try {
    const acl = await getAcl(s, bucket, key, item, options.signal)
    // Shown, but not editable: the bucket has ACLs disabled.
    if (await s.aclsDisabled(bucket, options.signal)) for (const e of acl.entries) e.editable = false
    return acl
  } catch (e) {
    // Folders without placeholder have no ACL.
    if (hasCode(e, 'NoSuchKey') && item.type === 'directory') return { owner: '', entries: [] }
    throw e
  }
}

export async function writeAcl(s: S3Session, item: PathRef, acl: Acl, options: OpOptions = {}): Promise<void> {
  const target = targetOf(item)
  const request = { method: 'PUT', ...target, query: { acl: '', ...versionQuery(item) }, ...(options.signal && { signal: options.signal }) }
  if (acl.canned) { await s.send({ ...request, headers: { 'x-amz-acl': acl.canned } }); return }
  // The document must name the owner, who cannot be changed.
  let owner: string
  try { ({ owner } = await getAcl(s, target.bucket, 'key' in target ? target.key : undefined, item, options.signal)) } catch (e) {
    if (hasCode(e, 'NoSuchKey') && item.type === 'directory') return
    throw e
  }
  await s.send({ ...request, ...xmlBody(buildAcl(acl, owner)) })
}

export function aclFeature(s: S3Session): AclFeature {
  return {
    get: (item, options) => readAcl(s, item, options),
    set: (item, acl, options) => writeAcl(s, item, acl, options),
    roles: item => isBucket(item) ? ['FULL_CONTROL', 'READ', 'WRITE', 'READ_ACP', 'WRITE_ACP'] : ['FULL_CONTROL', 'READ', 'READ_ACP', 'WRITE_ACP'],
    grantees: item => [
      { kind: 'canonicalUser', label: 'Canonical User ID', placeholder: 'Canonical User ID' },
      { kind: 'email', label: 'Amazon Customer Email Address', placeholder: 'user@example.com' },
      { kind: 'group', label: 'Everyone', identifier: ALL_USERS },
      { kind: 'group', label: 'Authenticated Users', identifier: AUTHENTICATED_USERS },
      ...(isBucket(item) ? [{ kind: 'group' as const, label: 'Log Delivery', identifier: LOG_DELIVERY }] : []),
    ],
    canned: ['private', 'public-read', 'public-read-write', 'authenticated-read', 'bucket-owner-read', 'bucket-owner-full-control'],
  }
}

/** Lets everybody read a file. */
export async function publish(s: S3Session, file: PathRef, options: OpOptions = {}): Promise<void> {
  const acl = await readAcl(s, file, options)
  if (acl.entries.some(e => e.identifier === ALL_USERS && (e.role === 'READ' || e.role === 'FULL_CONTROL'))) return
  if (await s.aclsDisabled(bucketOf(file), options.signal)) {
    throw new BackendError('unsupported', 'The bucket does not allow ACLs. Enable them in the Object Ownership settings of the bucket or use a pre-signed URL.', { path: file.path })
  }
  // Stores that know no ACL documents may still know the canned ones.
  await writeAcl(s, file, isDefaultAcl(acl) ? { entries: [], canned: 'public-read' } : { entries: [...acl.entries, { kind: 'group', identifier: ALL_USERS, role: 'READ' }] }, options)
}
