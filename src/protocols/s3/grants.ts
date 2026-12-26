import type { Acl } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { childrenOf, child, escapeXml, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'

export const ALL_USERS = 'http://acs.amazonaws.com/groups/global/AllUsers'
export const AUTHENTICATED_USERS = 'http://acs.amazonaws.com/groups/global/AuthenticatedUsers'
export const LOG_DELIVERY = 'http://acs.amazonaws.com/groups/s3/LogDelivery'
const GROUP_NAMES: Record<string, string> = { [ALL_USERS]: 'Everyone', [AUTHENTICATED_USERS]: 'Authenticated Users', [LOG_DELIVERY]: 'Log Delivery' }

export interface OwnedAcl extends Acl { owner: string }

/** Reads an `AccessControlPolicy` document. */
export function parseAcl(root: XmlNode, editable = true): OwnedAcl {
  const entries: Acl['entries'] = []
  for (const grant of childrenOf(child(root, 'AccessControlList'), 'Grant')) {
    const grantee = child(grant, 'Grantee')
    const role = textOf(grant, 'Permission') ?? ''
    const id = textOf(grantee, 'ID'), uri = textOf(grantee, 'URI'), email = textOf(grantee, 'EmailAddress')
    const name = uri ? GROUP_NAMES[uri] : textOf(grantee, 'DisplayName')
    entries.push({
      kind: uri ? 'group' : email ? 'email' : 'canonicalUser', identifier: uri ?? email ?? id ?? '', role,
      ...(name && { displayName: name }), ...(!editable && { editable: false }),
    })
  }
  return { owner: textOf(root, 'Owner', 'ID') ?? '', entries }
}

export function buildAcl(acl: Acl, owner: string): string {
  const grants = acl.entries.map(e => {
    const [type, element, value] = e.kind === 'group' ? ['Group', 'URI', e.identifier] : e.kind === 'email' ? ['AmazonCustomerByEmail', 'EmailAddress', e.identifier]
      : ['CanonicalUser', 'ID', e.kind === 'owner' ? owner : e.identifier]
    if (!value) throw new BackendError('invalid-argument', 'Every ACL entry needs a grantee')
    return `<Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="${type}"><${element}>${escapeXml(value)}</${element}></Grantee><Permission>${escapeXml(e.role)}</Permission></Grant>`
  })
  return `<AccessControlPolicy xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Owner><ID>${escapeXml(owner)}</ID></Owner><AccessControlList>${grants.join('')}</AccessControlList></AccessControlPolicy>`
}

/** ACL as request headers of an upload or copy. */
export function grantHeaders(acl: Acl): Record<string, string> {
  if (acl.canned) return { 'x-amz-acl': acl.canned }
  const headers: Record<string, string[]> = {}
  for (const e of acl.entries) {
    const kind = e.kind === 'group' ? 'uri' : e.kind === 'email' ? 'emailAddress' : 'id'
    ;(headers['x-amz-grant-' + e.role.toLowerCase().replace(/_/g, '-')] ??= []).push(`${kind}="${e.identifier}"`)
  }
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.join(', ')]))
}

/** The ACL every new object gets: full control for its owner and nothing else. */
export function isDefaultAcl(acl: OwnedAcl): boolean { return acl.entries.every(e => e.kind === 'canonicalUser' && e.identifier === acl.owner && e.role === 'FULL_CONTROL') }
