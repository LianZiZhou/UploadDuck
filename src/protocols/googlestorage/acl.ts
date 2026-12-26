import type { Acl, AclEntry, AclFeature, OpOptions, PathRef } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { bucketUrl, isBucket, locate, objectUrl, withSignal } from './api.ts'
import type { StorageApi } from './api.ts'
import type { AccessControl, Policy, PolicyBinding } from './types.ts'

export const EVERYONE = 'allUsers'
export const AUTHENTICATED = 'allAuthenticatedUsers'
const PUBLIC: Record<string, string> = { [EVERYONE]: 'Everyone', [AUTHENTICATED]: 'Google Account Holders' }

/** The names of the XML API are shown, because they are the same as those of other S3 compatible services. */
const ROLES: Record<string, string> = { READER: 'READ', WRITER: 'WRITE', OWNER: 'FULL_CONTROL' }
const jsonRole = (role: string): string => Object.keys(ROLES).find(r => ROLES[r] === role) ?? role

const CANNED: Record<string, string> = {
  private: 'private', 'project-private': 'projectPrivate', 'public-read': 'publicRead', 'public-read-write': 'publicReadWrite',
  'authenticated-read': 'authenticatedRead', 'bucket-owner-read': 'bucketOwnerRead', 'bucket-owner-full-control': 'bucketOwnerFullControl',
}
/** Value of the `predefinedAcl` parameter. Some names only exist for buckets or only for objects; the closest one is used then. */
export function predefinedAcl(canned: string, bucket: boolean): string {
  const name = CANNED[canned] ?? (Object.values(CANNED).includes(canned) ? canned : undefined)
  if (!name) throw new BackendError('invalid-argument', `Unknown predefined access control list ${canned}`)
  if (bucket) return name.startsWith('bucketOwner') ? 'private' : name
  return name === 'publicReadWrite' ? 'publicRead' : name
}
/** Value of the `x-goog-acl` header. */
export function xmlAcl(canned: string): string {
  const name = predefinedAcl(canned, false)
  return Object.keys(CANNED).find(k => CANNED[k] === name)!
}

const PROJECT_TEAMS: Record<string, string> = { owners: 'Project Owners', editors: 'Project Editors', viewers: 'Project Viewers' }

function toEntry(control: AccessControl, owner: string | undefined): AclEntry {
  const { entity } = control
  const role = ROLES[control.role] ?? control.role
  if (PUBLIC[entity]) return { kind: 'group', identifier: entity, displayName: PUBLIC[entity], role }
  // The owner of an object always keeps full control.
  if (entity === owner) return { kind: 'owner', identifier: entity, ...(control.email && { displayName: control.email }), role, editable: false }
  const team = /^project-(owners|editors|viewers)-/.exec(entity)?.[1]
  if (team) return { kind: 'other', identifier: entity, displayName: PROJECT_TEAMS[team]!, role }
  const [, kind, id] = /^(user|group|domain)-(.+)$/.exec(entity) ?? []
  if (!kind || !id) return { kind: 'other', identifier: entity, role }
  return { kind: kind === 'user' ? id.includes('@') ? 'email' : 'user' : kind as 'group' | 'domain', identifier: id, role }
}

function toEntity(entry: AclEntry): string {
  switch (entry.kind) {
    case 'email': case 'user': return `user-${entry.identifier}`
    case 'group': return PUBLIC[entry.identifier] ? entry.identifier : `group-${entry.identifier}`
    case 'domain': return `domain-${entry.identifier}`
    case 'owner': case 'other': return entry.identifier
    case 'canonicalUser': throw new BackendError('invalid-argument', 'Google Cloud Storage does not know canonical user IDs. Use the email address.')
  }
}

export function toAccessControls(acl: Acl): AccessControl[] {
  return acl.entries.map(e => ({ entity: toEntity(e), role: jsonRole(e.role) }))
}

// ---- IAM, the only access control of buckets with uniform bucket-level access

const IAM_ROLES = [
  'roles/storage.objectViewer', 'roles/storage.objectCreator', 'roles/storage.objectUser', 'roles/storage.objectAdmin', 'roles/storage.admin',
  'roles/storage.legacyBucketReader', 'roles/storage.legacyBucketWriter', 'roles/storage.legacyBucketOwner',
  'roles/storage.legacyObjectReader', 'roles/storage.legacyObjectOwner',
]
/** Bindings with conditions need this version; older ones silently lack the condition. */
const POLICY_VERSION = 3

function memberEntry(member: string, binding: PolicyBinding): AclEntry {
  const entry = (e: Pick<AclEntry, 'kind' | 'identifier' | 'displayName'>): AclEntry => ({ ...e, role: binding.role, ...(binding.condition && { editable: false }) })
  if (PUBLIC[member]) return entry({ kind: 'group', identifier: member, displayName: PUBLIC[member] })
  const [, kind, id] = /^(user|serviceAccount|group|domain):(.+)$/.exec(member) ?? []
  if (!kind || !id) return entry({ kind: 'other', identifier: member })
  return entry({ kind: kind === 'group' || kind === 'domain' ? kind : 'email', identifier: id })
}

function toMember(entry: AclEntry): string {
  const { kind, identifier } = entry
  switch (kind) {
    case 'email': return `${identifier.endsWith('.gserviceaccount.com') ? 'serviceAccount' : 'user'}:${identifier}`
    case 'group': return PUBLIC[identifier] ? identifier : `group:${identifier}`
    case 'domain': return `domain:${identifier}`
    case 'other': return identifier
    default: throw new BackendError('invalid-argument', 'Use an email address, a group or a domain')
  }
}

export function readPolicy(api: StorageApi, bucket: string, signal?: AbortSignal): Promise<Policy> {
  return api.json<Policy>({ url: `${bucketUrl(bucket)}/iam`, query: { optionsRequestedPolicyVersion: POLICY_VERSION }, buckets: [bucket], ...withSignal(signal) })
}

/** The `etag` of the policy that was read makes the server reject the change when somebody else was faster. Callers repeat both. */
export async function writePolicy(api: StorageApi, bucket: string, policy: Policy, bindings: PolicyBinding[], signal?: AbortSignal): Promise<void> {
  await api.send({ method: 'PUT', url: `${bucketUrl(bucket)}/iam`, json: { version: POLICY_VERSION, etag: policy.etag, bindings }, buckets: [bucket], retries: 0, ...withSignal(signal) })
}

async function readIamAcl(api: StorageApi, bucket: string, signal?: AbortSignal): Promise<Acl> {
  const { bindings = [] } = await readPolicy(api, bucket, signal)
  return { entries: bindings.flatMap(b => b.members.map(m => memberEntry(m, b))) }
}

async function writeIamAcl(api: StorageApi, bucket: string, acl: Acl, signal?: AbortSignal): Promise<void> {
  if (acl.canned) throw new BackendError('unsupported', 'Predefined access control lists are not available with uniform bucket-level access')
  const members = new Map<string, Set<string>>()
  for (const entry of acl.entries) {
    if (entry.editable === false) continue
    if (!/^(roles|projects|organizations)\//.test(entry.role)) throw new BackendError('invalid-argument', `${entry.role} is not a role. The bucket uses uniform bucket-level access.`)
    const set = members.get(entry.role) ?? new Set()
    members.set(entry.role, set.add(toMember(entry)))
  }
  if (!members.size) throw new BackendError('invalid-argument', 'This would remove all permanent access to the bucket, including your own')
  await api.repeat(async () => {
    const policy = await readPolicy(api, bucket, signal)
    const conditional = (policy.bindings ?? []).filter(b => b.condition)
    await writePolicy(api, bucket, policy, [...conditional, ...[...members].map(([role, set]) => ({ role, members: [...set] }))], signal)
  }, signal)
}

// ---- feature

async function readAcl(api: StorageApi, item: PathRef, { signal }: OpOptions = {}): Promise<Acl> {
  const { bucket, key } = locate(item)
  if (!key) {
    return api.withAcl(bucket, async () => {
      const { items = [] } = await api.json<{ items?: AccessControl[] }>({ url: `${bucketUrl(bucket)}/acl`, buckets: [bucket], ...withSignal(signal) })
      return { entries: items.map(i => toEntry(i, undefined)) }
    }, () => readIamAcl(api, bucket, signal))
  }
  // Objects of such buckets have no permissions of their own.
  const inherited = async () => ({ entries: (await readIamAcl(api, bucket, signal)).entries.map(e => ({ ...e, editable: false })) })
  if (api.isUniform(bucket)) return inherited()
  const object = await api.json<{ acl?: AccessControl[]; owner?: { entity?: string } }>({
    url: objectUrl({ bucket, key }), query: { projection: 'full', generation: item.versionId, fields: 'acl(entity,role,email),owner/entity' }, buckets: [bucket], ...withSignal(signal),
  })
  if (object.acl?.length) return { entries: object.acl.map(i => toEntry(i, object.owner?.entity)) }
  // Either the bucket uses IAM only, or the user may not see the list. The dedicated method tells the difference.
  return api.withAcl(bucket, async () => {
    const { items = [] } = await api.json<{ items?: AccessControl[] }>({ url: `${objectUrl({ bucket, key })}/acl`, query: { generation: item.versionId }, buckets: [bucket], ...withSignal(signal) })
    return { entries: items.map(i => toEntry(i, undefined)) }
  }, inherited)
}

async function writeAcl(api: StorageApi, item: PathRef, acl: Acl, { signal }: OpOptions = {}): Promise<void> {
  const { bucket, key } = locate(item)
  const change = async () => {
    await api.send({
      method: 'PATCH', url: key ? objectUrl({ bucket, key }) : bucketUrl(bucket), buckets: [bucket], ...withSignal(signal),
      query: { generation: key ? item.versionId : undefined, predefinedAcl: acl.canned && predefinedAcl(acl.canned, !key), fields: 'name' },
      // The documentation asks for an empty list along with a predefined one.
      json: { acl: acl.canned ? [] : toAccessControls(acl) },
    })
  }
  await api.withAcl(bucket, change, () => {
    if (key) throw new BackendError('unsupported', 'The bucket uses uniform bucket-level access. Change the permissions of the bucket instead.', { path: item.path })
    return writeIamAcl(api, bucket, acl, signal)
  })
}

/** Lets a principal read one object, in addition to those who already can. */
export async function grantRead(api: StorageApi, item: PathRef, entity: string, signal?: AbortSignal): Promise<void> {
  const { bucket, key } = locate(item)
  await api.send({ method: 'POST', url: `${objectUrl({ bucket, key })}/acl`, json: { entity, role: 'READER' }, buckets: [bucket], ...withSignal(signal) })
}

/** Adds a principal to a role of the bucket, unless it already has it. */
export function grantRole(api: StorageApi, bucket: string, role: string, member: string, signal?: AbortSignal): Promise<void> {
  return api.repeat(async () => {
    const policy = await readPolicy(api, bucket, signal)
    const bindings = policy.bindings ?? []
    const binding = bindings.find(b => b.role === role && !b.condition)
    if (binding?.members.includes(member)) return
    const changed = binding ? bindings.map(b => b === binding ? { ...b, members: [...b.members, member] } : b) : [...bindings, { role, members: [member] }]
    await writePolicy(api, bucket, policy, changed, signal)
  }, signal)
}

export function aclFeature(api: StorageApi): AclFeature {
  return {
    get: (item, options) => readAcl(api, item, options),
    set: (item, acl, options) => writeAcl(api, item, acl, options),
    roles: item => {
      if (api.isUniform(locate(item).bucket)) return isBucket(item) ? IAM_ROLES : []
      return isBucket(item) ? ['READ', 'WRITE', 'FULL_CONTROL'] : ['READ', 'FULL_CONTROL']
    },
    grantees: () => [
      { kind: 'email', label: 'Google Account Email Address', placeholder: 'name@example.com' },
      { kind: 'group', label: 'Google Group Email Address', placeholder: 'group@googlegroups.com' },
      { kind: 'domain', label: 'Google Workspace Domain', placeholder: 'example.com' },
      { kind: 'group', label: PUBLIC[EVERYONE]!, identifier: EVERYONE },
      { kind: 'group', label: PUBLIC[AUTHENTICATED]!, identifier: AUTHENTICATED },
    ],
    canned: ['private', 'public-read', 'public-read-write', 'authenticated-read', 'bucket-owner-read', 'bucket-owner-full-control', 'project-private'],
  }
}

export function isDenied(e: unknown): boolean { return toBackendError(e).code === 'access-denied' }
