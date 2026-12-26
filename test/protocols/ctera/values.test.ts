import { describe, expect, it } from 'vitest'
import { decodeValue, encodeValue, textAt } from '../../../src/protocols/ctera/values.ts'
import { readSnapshots, readVersions } from '../../../src/protocols/ctera/versions.ts'

describe('CTERA API values', () => {
  it('writes the notation of the API guide', () => {
    // "Share a file" in the CTERA Portal API Developer Guide, without white space.
    expect(encodeValue({
      name: 'createShare',
      param: { $class: 'CreateShareParam', url: '/a&b', share: { $class: 'ShareConfig', accessMode: 'ReadOnly', protectionLevel: 'publicLink', invitee: { $class: 'Collaborator', type: 'external' } } },
    })).toBe('<obj><att id="name"><val>createShare</val></att><att id="param"><obj class="CreateShareParam"><att id="url"><val>/a&amp;b</val></att>'
      + '<att id="share"><obj class="ShareConfig"><att id="accessMode"><val>ReadOnly</val></att><att id="protectionLevel"><val>publicLink</val></att>'
      + '<att id="invitee"><obj class="Collaborator"><att id="type"><val>external</val></att></obj></att></obj></att></obj></att></obj>')
    expect(encodeValue({ empty: undefined, list: [1, true] })).toBe('<obj><att id="empty"></att><att id="list"><list><val>1</val><val>true</val></list></att></obj>')
  })
  it('reads its own notation, JSON and empty answers', () => {
    const value = { $class: 'X', a: '1 < 2', list: ['x', { b: 'y' }], empty: undefined }
    expect(decodeValue(encodeValue(value))).toEqual(value)
    expect(decodeValue('{"$class":"X","n":null,"b":true}')).toEqual({ $class: 'X', b: true })
    expect(decodeValue(' \n')).toBeUndefined()
    expect(textAt({ a: 5, b: '', c: ['x'] }, 'a')).toBe('5')
    expect(textAt({ a: 5, b: '', c: ['x'] }, 'b')).toBeUndefined()
    expect(textAt({ a: 5, b: '', c: ['x'] }, 'c')).toBeUndefined()
  })
  it('rejects anything else', () => {
    for (const text of ['Not found', '<html><body/></html>', '{"a":']) expect(() => decodeValue(text)).toThrow(expect.objectContaining({ code: 'interoperability' }))
    expect(() => readVersions('text')).toThrow(expect.objectContaining({ code: 'interoperability' }))
  })
  it('reads the version history of the API guide', () => {
    // Response of "View the version history for a file".
    const answer = decodeValue(String.raw`[{"$class":"VersionsResp", "current": true, "deleted": false, "fullUrl": "\/ServicesPortal\/webdav\/myfiles\/\/IMG_0002.PNG",
      "getcontentlength": 130661, "lastActionBy": { "$class":"ResourceRevision", "action": "Create", "user": "admin admin" }, "modifier": "admin admin",
      "restorable": false, "snapshotUrl": "\/ServicesPortal\/webdav\/myfiles", "timestamp": "2016-06-19T17:35:43", "fileRelativeTime": "1466346943000", "snapshotTime": "1467206304000" }]`)
    expect(readVersions(answer)).toEqual([{ href: '/ServicesPortal/webdav/myfiles//IMG_0002.PNG', current: true, deleted: false, size: 130661, modified: 1466346943000 }])
  })
  it('reads snapshots and tolerates missing lists', () => {
    expect(readSnapshots([{ url: '/ServicesPortal/webdav', path: 'a.txt', current: 'false', startTimestamp: '2024-01-02T03:04:05' }, {}])).toEqual([
      { href: '/ServicesPortal/webdav/a.txt', current: false, deleted: false, modified: Date.parse('2024-01-02T03:04:05') },
    ])
    expect(readSnapshots(undefined)).toEqual([])
  })
})
