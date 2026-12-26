import type { Acl, AclEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'

const EVERYONE = '.r:*'
const LISTINGS = '.rlistings'

export const ROLES = ['READ', 'WRITE']
export const GRANTEES: { kind: AclEntry['kind']; label: string; identifier?: string; placeholder?: string }[] = [
  { kind: 'group', label: 'Everyone', identifier: EVERYONE },
  { kind: 'other', label: 'Public container listing', identifier: LISTINGS },
  { kind: 'user', label: 'User', placeholder: 'Project ID:User ID' },
  { kind: 'domain', label: 'Referrer', placeholder: '.r:example.net' },
  { kind: 'group', label: 'Role', placeholder: 'Role name' },
]

function entryOf(identifier: string, role: string): AclEntry {
  if (identifier === EVERYONE) return { kind: 'group', identifier, displayName: 'Everyone', role }
  if (identifier === LISTINGS) return { kind: 'other', identifier, displayName: 'Public container listing', role }
  if (identifier.startsWith('.r:')) return { kind: 'domain', identifier, displayName: identifier.slice(3), role }
  return { kind: identifier.includes(':') ? 'user' : 'group', identifier, role }
}

/** `X-Container-Read` and `X-Container-Write` in the comma separated V1 syntax. */
export function containerAcl(response: HttpResponse): Acl {
  const parse = (header: string, role: string) => (response.header(header) ?? '').split(',').map(e => e.trim()).filter(Boolean)
    .map(e => entryOf(e.replace(/^\.r(?:ef|eferer|eferrer)?\s*:\s*/, '.r:'), role))
  return { entries: [...parse('x-container-read', 'READ'), ...parse('x-container-write', 'WRITE')] }
}

/** Headers that replace both lists. */
export function aclHeaders(acl: Acl): Record<string, string> {
  const list = (role: string) => [...new Set(acl.entries.filter(e => e.role === role).map(e => e.identifier.trim()))]
  const unknown = acl.entries.find(e => !ROLES.includes(e.role))
  if (unknown) throw new BackendError('invalid-argument', `Unknown permission ${unknown.role}`)
  const read = list('READ'), write = list('WRITE')
  if ([...read, ...write].some(e => !e || e.includes(','))) throw new BackendError('invalid-argument', 'Access control entries must not be empty or contain a comma')
  if (write.some(e => e.startsWith('.r'))) throw new BackendError('invalid-argument', 'Write access cannot be granted to anonymous users')
  return {
    ...(read.length ? { 'X-Container-Read': read.join(',') } : { 'X-Remove-Container-Read': 'x' }),
    ...(write.length ? { 'X-Container-Write': write.join(',') } : { 'X-Remove-Container-Write': 'x' }),
  }
}
