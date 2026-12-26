import { describe, expect, it } from 'vitest'
import { parseXml } from '../../../src/core/net/xml.ts'
import { descriptors } from '../../../src/protocols/ctera/descriptor.ts'
import { CteraSession } from '../../../src/protocols/ctera/session.ts'
import { toResource } from '../../../src/protocols/webdav/multistatus.ts'
import { createTestContext, testHost } from '../../support/context.ts'

class Probe extends CteraSession {
  attributes(folder: boolean, privileges?: string[]) {
    const set = privileges ? `<d:current-user-privilege-set>${privileges.map(p => `<d:privilege><d:${p}/></d:privilege>`).join('')}</d:current-user-privilege-set>` : ''
    const xml = `<d:response xmlns:d="DAV:"><d:href>/x</d:href><d:propstat><d:prop><d:resourcetype>${folder ? '<d:collection/>' : ''}</d:resourcetype>${set}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
    const { readable, writable } = this.toItem(toResource(parseXml(xml), new URL('https://portal.example/')), '/x').attributes
    return { readable, writable }
  }
}

describe('CTERA permissions', () => {
  const [descriptor] = descriptors
  const probe = new Probe(testHost(descriptor!), descriptor!, createTestContext())
  it('are unknown unless the server reports RFC 3744 privileges', () => {
    expect(probe.attributes(false)).toEqual({ readable: undefined, writable: undefined })
  })
  it('follow the privileges of the current user', () => {
    expect(probe.attributes(false, ['read'])).toEqual({ readable: true, writable: false })
    expect(probe.attributes(false, ['read', 'write-content'])).toEqual({ readable: true, writable: true })
    // Adding members to a folder is `bind`; `write-content` alone does not allow it.
    expect(probe.attributes(true, ['read', 'write-content'])).toEqual({ readable: true, writable: false })
    expect(probe.attributes(true, ['read', 'bind'])).toEqual({ readable: true, writable: true })
    expect(probe.attributes(true, ['all'])).toEqual({ readable: true, writable: true })
    expect(probe.attributes(false, [])).toEqual({ readable: false, writable: false })
  })
})
