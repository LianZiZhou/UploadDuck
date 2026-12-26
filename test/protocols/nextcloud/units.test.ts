import { describe, expect, it } from 'vitest'
import { parseXml } from '../../../src/core/net/xml.ts'
import { partSizeFor } from '../../../src/protocols/nextcloud/chunks.ts'
import { davCollections, parseDavAddress } from '../../../src/protocols/nextcloud/endpoint.ts'
import { detectFlavor } from '../../../src/protocols/nextcloud/ocs.ts'
import { accessOf, checksumHeader, fileIdOf, parseChecksums } from '../../../src/protocols/nextcloud/properties.ts'
import { locate } from '../../../src/protocols/nextcloud/spaces.ts'

describe('WebDAV addresses', () => {
  it.each([
    ['/remote.php/webdav', { base: '', rest: '/' }],
    ['/cloud/remote.php/webdav/Photos/2020', { base: '/cloud', rest: '/Photos/2020' }],
    ['/a/b/remote.php/dav/files/alice smith/x', { base: '/a/b', rest: '/x' }],
    ['/remote.php/dav/files/alice', { base: '', rest: '/' }],
    ['/cloud/remote.php', { base: '/cloud', rest: '/' }],
    ['/remote.php/dav', { base: '', rest: '/' }],
    ['/remote.php/dav/files', { base: '', rest: '/' }],
    ['/remote.php/webdavx/a', undefined],
    ['/remote.php/dav/addressbooks/users/alice', undefined],
    ['/remote.php/caldav', undefined],
    ['/Documents', undefined],
    ['/remote.phpx/webdav', undefined],
  ])('reads %s', (path, expected) => expect(parseDavAddress(path)).toEqual(expected))
  it('encodes user ids', () => expect(davCollections('/my cloud', 'alice smith').uploads).toBe('/my%20cloud/remote.php/dav/uploads/alice%20smith'))
})

describe('vendor properties', () => {
  const checksums = (xml: string) => parseChecksums(parseXml(`<oc:checksums xmlns:oc="http://owncloud.org/ns">${xml}</oc:checksums>`))
  it('reads checksums of both products', () => {
    // Examples of the Nextcloud and OpenCloud documentation.
    expect(checksums('<oc:checksum>md5:04c36b75222cd9fd47f2607333029106</oc:checksum>')).toEqual([{ algorithm: 'md5', hash: '04c36b75222cd9fd47f2607333029106' }])
    expect(checksums('<oc:checksum>SHA1:1c68ea370b40c06fcaf7f26c8b1dba9d9caf5dea MD5:2205e48de5f93c784733ffcca841d2b5 ADLER32:058801ab</oc:checksum>').map(c => c.algorithm)).toEqual(['sha1', 'md5', 'adler32'])
    expect(checksums('')).toEqual([])
    expect(checksums('<oc:checksum>SHA3-256:abc</oc:checksum>')).toEqual([])
  })
  it('sends checksums the server knows', () => {
    const sha1 = { algorithm: 'sha1', hash: 'ab' } as const
    expect(checksumHeader(sha1, undefined)).toBe('SHA1:ab')
    expect(checksumHeader(sha1, ['sha1', 'md5'])).toBe('SHA1:ab')
    expect(checksumHeader({ algorithm: 'sha256', hash: 'ab' }, ['SHA1'])).toBeUndefined()
    expect(checksumHeader({ algorithm: 'crc32', hash: 'ab' }, undefined)).toBeUndefined()
  })
  it('maps permissions', () => {
    expect(accessOf('RGDNVW', false, 'nextcloud')).toEqual({ readable: true, writable: true })
    expect(accessOf('SRG', false, 'nextcloud')).toEqual({ readable: true, writable: false })
    expect(accessOf('CK', true, 'nextcloud')).toEqual({ readable: false, writable: true })
    expect(accessOf('RDNVCKZP', true, 'ocis')).toEqual({ readable: true, writable: true })
    expect(accessOf('SX', false, 'ocis')).toEqual({ readable: false, writable: false })
    expect(accessOf(undefined, false, 'nextcloud')).toEqual({})
  })
  it('reads file ids from headers', () => {
    expect(fileIdOf('00000259oczn5x60nrdu')).toBe('259')
    expect(fileIdOf('1234567890oczn5x60nrdu')).toBe('1234567890')
    expect(fileIdOf('storage-users-1$a!b')).toBe('storage-users-1$a!b')
    expect(fileIdOf(undefined)).toBeUndefined()
  })
})

it('tells the products apart', () => {
  expect(detectFlavor('nextcloud', { productname: 'Our Cloud' }, { dav: { chunking: '1.0' }, files: { versioning: true } })).toBe('nextcloud')
  expect(detectFlavor('nextcloud', { productname: 'ownCloud' }, { dav: { chunking: '1.0' } })).toBe('owncloud')
  expect(detectFlavor('owncloud', undefined, { files: { tus_support: {} } })).toBe('ocis')
  expect(detectFlavor('owncloud', { productname: 'Nextcloud' }, {})).toBe('nextcloud')
  expect(detectFlavor('owncloud', undefined, {})).toBe('owncloud')
})

it('chooses part sizes', () => {
  const mib = 1024 * 1024
  expect(partSizeFor(60 * mib, 50 * mib)).toBe(50 * mib)
  expect(partSizeFor(60 * mib, mib)).toBe(5 * mib)
  expect(partSizeFor(1024 ** 4, 50 * mib)).toBe(Math.ceil(1024 ** 4 / 10_000))
  expect(partSizeFor(60 * mib, 50 * mib, 10 * mib)).toBe(10 * mib)
})

describe('storage spaces', () => {
  const personal = { id: 'p', name: 'Alice', root: '/dav/spaces/p' }
  const project = { id: 'm', name: 'Marketing', root: '/dav/spaces/m' }
  const spaces = { personal, projects: [project] }
  it('locates paths', () => {
    expect(locate(spaces, '/')).toMatchObject({ kind: 'virtual', children: [{ name: 'Personal' }, { name: 'Spaces' }] })
    expect(locate(spaces, '/Personal')).toEqual({ kind: 'space', space: personal, rest: '/' })
    expect(locate(spaces, '/Personal/a/b')).toEqual({ kind: 'space', space: personal, rest: '/a/b' })
    expect(locate(spaces, '/Documents/a')).toEqual({ kind: 'space', space: personal, rest: '/Documents/a' })
    expect(locate(spaces, '/Spaces')).toMatchObject({ kind: 'virtual', children: [{ name: 'Marketing' }] })
    expect(locate(spaces, '/Spaces/Marketing/x')).toEqual({ kind: 'space', space: project, rest: '/x' })
    expect(locate(spaces, '/Spaces/Other')).toEqual({ kind: 'missing' })
    expect(locate(spaces, '/Shares/x')).toEqual({ kind: 'missing' })
    expect(locate({ projects: [] }, '/Documents')).toEqual({ kind: 'missing' })
  })
})
