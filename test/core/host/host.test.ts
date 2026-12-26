import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import type { PreferenceStore, ProfileRegistry, ProtocolDescriptor } from '../../../src/core/contracts/index.ts'
import { hostToUrl, newHost, parseHostInput, parseHostReference, resolvePath } from '../../../src/core/host/index.ts'
import { createAppPaths, createPreferences } from '../../../src/core/preferences/index.ts'
import { createProfileRegistry } from '../../../src/core/profiles/index.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'

const PROTOCOLS: ProtocolDescriptor[] = [
  defineProtocol({ id: 'ftp', name: 'FTP', description: 'FTP', schemes: ['ftp'], category: 'server', secure: false, defaultPort: 21, anonymousConfigurable: true }),
  defineProtocol({ id: 'sftp', name: 'SFTP', description: 'SFTP', schemes: ['sftp'], category: 'server', secure: true, defaultPort: 22 }),
  defineProtocol({ id: 'davs', name: 'WebDAV', description: 'WebDAV', schemes: ['davs', 'https'], category: 'server', secure: true, defaultPort: 443 }),
  defineProtocol({ id: 'smb', name: 'SMB', description: 'SMB', schemes: ['smb'], category: 'server', secure: true, defaultPort: 445 }),
  defineProtocol({ id: 's3', name: 'S3', description: 'S3', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, defaultHostname: 's3.amazonaws.com' }),
  defineProtocol({ id: 'onedrive', name: 'OneDrive', description: 'OneDrive', schemes: ['onedrive'], category: 'drive', secure: true, defaultPort: 443, defaultHostname: 'graph.microsoft.com', hostnameConfigurable: false }),
  defineProtocol({ id: 'nextcloud', name: 'Nextcloud', description: 'Nextcloud', schemes: ['nextcloud'], category: 'server', secure: true, defaultPort: 443, defaultHostname: 'cloud.example.net', hostnameConfigurable: false, defaultPath: '/remote.php/webdav', pathConfigurable: false }),
  defineProtocol({ id: 'file', name: 'Disk', description: 'Local Disk', schemes: ['file'], category: 'local', secure: true, defaultPort: 0, usernameConfigurable: false }),
]

let dir: string
let preferences: PreferenceStore
let registry: ProfileRegistry
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'uduck-host-'))
  const paths = createAppPaths({ support: dir })
  preferences = createPreferences(paths, { env: {} })
  registry = createProfileRegistry({ paths, preferences, protocols: PROTOCOLS })
  await registry.load()
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** `protocol user:password|hostname:port path` */
function parse(input: string): string {
  const { host, password, path, folder } = parseHostReference(input, registry, preferences)
  expect(host.defaultPath).toBe(path ?? registry.find(host.protocol)!.defaultPath)
  const user = host.anonymous ? '(anonymous)' : host.username ?? ''
  return [host.protocol, `${user}${password === undefined ? '' : ':' + password}|${host.hostname}:${host.port}`, path ?? '-', folder ? 'folder' : 'file'].join(' ')
}

describe('parseHostReference', () => {
  it.each([
    // Quick connect
    ['example.net', 'ftp |example.net:21 - folder'],
    ['  example.net  ', 'ftp |example.net:21 - folder'],
    ['user@example.net', 'ftp user|example.net:21 - folder'],
    ['user@example.net:2121/a/b', 'ftp user|example.net:2121 /a/b file'],
    ['me@mail.com@example.net', 'ftp me@mail.com|example.net:21 - folder'],
    ['localhost:8080', 'ftp |localhost:8080 - folder'],
    ['user:pass@example.net', 'ftp user:pass|example.net:21 - folder'],
    ['user@example.net:dir/file', 'ftp user|example.net:21 ~/dir/file file'],
    ['::1', 'ftp |::1:21 - folder'],
    ['[fe80::1%25eth0]:2121/x', 'ftp |fe80::1%eth0:2121 /x file'],
    ['anonymous@example.net', 'ftp (anonymous)|example.net:21 - folder'],
    // Fully qualified
    ['ftp://mirror.switch.ch/mirror/', 'ftp |mirror.switch.ch:21 /mirror folder'],
    ['<ftp://example.net>', 'ftp |example.net:21 - folder'],
    ['FTP://Example.net/', 'ftp |Example.net:21 / folder'],
    ['sftp://duck.sh/~/', 'sftp |duck.sh:22 ~ folder'],
    ['sftp://duck.sh/~', 'sftp |duck.sh:22 ~ folder'],
    ['sftp://user:p%40ss%2Fword@[2001:db8::1]:2222/~/a b/100%', 'sftp user:p@ss/word|2001:db8::1:2222 ~/a b/100% file'],
    ['sftp://domain%5Cuser:@example.net/%C3%BC/%zz/a%2Bb+c', 'sftp domain\\user:|example.net:22 /ü/%zz/a+b+c file'],
    ['https://user@example.net/dav/?a=b#c', 'davs user|example.net:443 /dav/?a=b#c file'],
    ['sftp://example.net/a/../b//c', 'sftp |example.net:22 /b/c file'],
    ['sftp://user@example.net/mail@home/x', 'sftp user|example.net:22 /mail@home/x file'],
    ['smb:/server/share/', 'smb |server:445 /share folder'],
    ['\\\\server\\share\\a b', 'smb |server:445 /share/a b file'],
    // Default server that can be changed
    ['s3:/bucket/path', 's3 |s3.amazonaws.com:443 /bucket/path file'],
    ['s3:/', 's3 |s3.amazonaws.com:443 / folder'],
    ['s3:user@path', 's3 user|s3.amazonaws.com:443 ~/path file'],
    ['s3:user@/path', 's3 user|s3.amazonaws.com:443 /path file'],
    ['s3://s3.example.net/bucket/key', 's3 |s3.example.net:443 /bucket/key file'],
    ['s3:///bucket/key', 's3 |s3.amazonaws.com:443 /bucket/key file'],
    // Fixed server
    ['onedrive:/My Files/x', 'onedrive |graph.microsoft.com:443 /My Files/x file'],
    ['onedrive://Some/Folder/', 'onedrive |graph.microsoft.com:443 ~/Some/Folder folder'],
    ['onedrive:Some/Folder', 'onedrive |graph.microsoft.com:443 ~/Some/Folder file'],
    ['onedrive://me%40x.com@graph.microsoft.com/a', 'onedrive me@x.com|graph.microsoft.com:443 /a file'],
    // Fixed path of the profile
    ['nextcloud:/path', 'nextcloud |cloud.example.net:443 /remote.php/webdav/path file'],
    ['nextcloud:path/', 'nextcloud |cloud.example.net:443 /remote.php/webdav/path folder'],
    // Local files
    ['file:///C:/Users/x', 'file |:0 /C:/Users/x file'],
    ['file:/tmp/', 'file |:0 /tmp folder'],
    ['file://localhost/tmp', 'file |:0 /tmp file'],
  ])('%s', (input, expected) => expect(parse(input)).toBe(expected))

  it.each([
    ['', 'invalid-argument'], ['gopher://example.net/', 'unsupported'], ['ftp://', 'invalid-argument'], ['ftp:///path', 'invalid-argument'],
    ['ftp://example.net:0/', 'invalid-argument'], ['ftp://example.net:70000/', 'invalid-argument'], ['ftp://example.net:abc/', 'invalid-argument'], ['ftp://a b/', 'invalid-argument'],
  ])('rejects %j', (input, code) => expect(() => parse(input)).toThrow(expect.objectContaining({ code })))

  it('uses the given profile instead of a scheme', () => {
    const s3 = { ...registry.find('s3')!, vendor: 'acme', defaultHostname: 's3.acme.test' }
    const options = { descriptor: s3 }
    for (const input of ['/bucket/key', 's3:/bucket/key', 'acme:/bucket/key'.slice(5)]) {
      expect(parseHostReference(input, registry, preferences, options)).toMatchObject({ path: '/bucket/key', host: { vendor: 'acme', hostname: 's3.acme.test' } })
    }
    expect(parseHostReference('user@sub/dir/', registry, preferences, options)).toMatchObject({ path: '~/sub/dir', folder: true, host: { username: 'user' } })
    expect(parseHostReference('https://h.test/x', registry, preferences, options)).toMatchObject({ path: '/x', host: { vendor: 'acme', hostname: 'h.test' } })
  })
  it('respects the default protocol and user name', async () => {
    const paths = createAppPaths({ support: join(dir, 'other') })
    const own = createPreferences(paths, { env: {} })
    const profiles = createProfileRegistry({ paths, preferences: own, protocols: PROTOCOLS })
    await profiles.load()
    await own.set('connection.protocol.default', 'sftp')
    await own.set('connection.login.name', 'me')
    expect(parseHostInput('example.net', profiles, own)).toMatchObject({ protocol: 'sftp', username: 'me', port: 22 })
    expect(parseHostInput('you@example.net', profiles, own)).toMatchObject({ protocol: 'sftp', username: 'you' })
    await own.set('connection.protocol.default', 's3-wasabi')
    await profiles.setEnabled('s3-wasabi', true)
    expect(parseHostInput('s3.example.net', profiles, own)).toMatchObject({ protocol: 's3', vendor: 'wasabi' })
    await own.set('connection.protocol.default', 'unknown')
    expect(parseHostInput('example.net', profiles, own)).toMatchObject({ protocol: 'ftp' })
  })
  it('finds profiles by their vendor', () => {
    expect(parseHostInput('wasabi:/bucket', registry, preferences)).toMatchObject({ protocol: 's3', vendor: 'wasabi', hostname: 's3.us-east-1.wasabisys.com', defaultPath: '/bucket' })
  })
  it('drops passwords from bookmarks', () => expect(JSON.stringify(parseHostInput('ftp://a:secret@h', registry, preferences))).not.toContain('secret'))
})

describe('hostToUrl', () => {
  it.each([
    'ftp://example.net', 'ftp://anonymous@example.net:2121/pub/', 'sftp://me%40x.com@example.net/~', 'sftp://example.net/~/a%20b/%C3%BC%25%23%3F', 'sftp://[2001:db8::1]:2222/',
    'sftp://[fe80::1%25eth0]/x', 's3://s3.amazonaws.com/bucket/key', 'onedrive://me@graph.microsoft.com/My%20Files', 'nextcloud://cloud.example.net/path', 'file:///C%3A/x',
  ])('renders what it parses: %s', url => {
    const host = parseHostInput(url, registry, preferences)
    const rendered = hostToUrl(host, registry.find(host.protocol)!)
    expect(rendered).toBe(url.replace(/(?<=[a-z])\/$/, ''))
    expect({ ...parseHostInput(rendered, registry, preferences), uuid: '' }).toEqual({ ...host, uuid: '' })
  })
  it('accepts another path and never contains a password', () => {
    const { host } = parseHostReference('sftp://user:secret@example.net/home', registry, preferences)
    expect(hostToUrl(host, registry.find('sftp')!, '/etc/x')).toBe('sftp://user@example.net/etc/x')
    expect(hostToUrl({ ...host, defaultPath: 'sub' }, registry.find('sftp')!)).toBe('sftp://user@example.net/~/sub')
  })
})

describe('newHost and resolvePath', () => {
  it('fills in the defaults of the protocol', () => {
    const host = newHost({ ...PROTOCOLS[4]!, vendor: 'v', defaultNickname: 'My S3', defaultPath: '/b' })
    expect(host).toEqual({ uuid: host.uuid, protocol: 's3', vendor: 'v', nickname: 'My S3', hostname: 's3.amazonaws.com', port: 443, defaultPath: '/b' })
    expect(newHost(PROTOCOLS[0]!).uuid).not.toBe(newHost(PROTOCOLS[0]!).uuid)
  })
  it.each([[undefined, '/home/me'], ['', '/home/me'], ['~', '/home/me'], ['~/a', '/home/me/a'], ['a/b/', '/home/me/a/b'], ['/etc/', '/etc'], ['/', '/'], ['~x', '/home/me/~x']])(
    'resolves %j', (path, expected) => expect(resolvePath('/home/me', path)).toBe(expected))
})
