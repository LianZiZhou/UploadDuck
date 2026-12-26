import { describe, expect, it } from 'vitest'
import { buildPlist } from '../../../src/core/plist/index.ts'
import type { PlistDict } from '../../../src/core/plist/index.ts'
import { applyProfile, parseProfile } from '../../../src/core/profiles/index.ts'
import { withoutImages } from '../../../src/core/profiles/profile.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'

const parse = (dict: PlistDict) => parseProfile(buildPlist({ Protocol: 's3', Vendor: 'v', Description: 'd', ...dict }))
const s3 = defineProtocol({ id: 's3', name: 'S3', description: 'Amazon S3', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, defaultHostname: 's3.amazonaws.com', regions: ['us-east-1'], region: 'us-east-1', properties: { a: '1', b: '1' } })

describe('parseProfile', () => {
  it('reads the documented example', () => {
    expect(parseProfile(`<?xml version="1.0" encoding="UTF-8"?>
      <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
      <plist version="1.0"><dict>
        <key>Protocol</key><string>swift</string><key>Vendor</key><string>hp</string>
        <key>Description</key><string>HP Cloud Object Storage</string>
        <key>Default Hostname</key><string>region-a.geo-1.identity.hpcloudsvc.com</string><key>Default Port</key><string>35357</string>
        <key>Schemes</key><array><string>hp</string><string>https</string></array>
        <key>Hostname Configurable</key><false/><key>Port Configurable</key><false/><key>Context</key><string>/v2.0/tokens</string>
        <key>Username Placeholder</key><string>Tenant ID:Access Key</string><key>Password Placeholder</key><string>Secret Key</string>
        <key>Properties</key><dict><key>property name</key><string>property value</string></dict>
        <key>Disk</key><string>TU0AKgAFiw6AACBQ</string><key>Regions</key><array><string>custom</string><string>custom2</string></array>
      </dict></plist>`)).toEqual({
      protocol: 'swift', vendor: 'hp', description: 'HP Cloud Object Storage', defaultHostname: 'region-a.geo-1.identity.hpcloudsvc.com', defaultPort: 35357,
      schemes: ['hp', 'https'], hostnameConfigurable: false, portConfigurable: false, context: '/v2.0/tokens',
      usernamePlaceholder: 'Tenant ID:Access Key', passwordPlaceholder: 'Secret Key', properties: { 'property name': 'property value' }, regions: ['custom', 'custom2'],
    })
  })
  it('maps every other key', () => {
    expect(parse({
      'Name': 'Short', 'Default Nickname': 'nick', 'Hostname Placeholder': 'host', 'Default Path': '/p', 'Path Configurable': false, 'Username Configurable': false, 'Password Configurable': 'false',
      'Anonymous Configurable': true, 'Certificate Configurable': 'true', 'Private Key Configurable': true, 'Kerberos Configurable': true, 'Role Configurable': true,
      'Encoding Configurable': true, 'Timezone Configurable': true, 'Region': 'r', 'Authorization': 'AWS2', 'Help': 'https://h', 'Scheme': 'http', 'Bundled': true, 'Icon': 'x',
      'STS Endpoint': 'https://sts', 'Multi Factor Configurable': true, 'Token Configurable': false, 'Default Port': 8080,
    })).toEqual({
      protocol: 's3', vendor: 'v', description: 'd', name: 'Short', defaultNickname: 'nick', hostnamePlaceholder: 'host', defaultPath: '/p', pathConfigurable: false, usernameConfigurable: false,
      passwordConfigurable: false, anonymousConfigurable: true, certificateConfigurable: true, identityConfigurable: true, kerberosConfigurable: true, roleConfigurable: true, encodingConfigurable: true,
      timezoneConfigurable: true, region: 'r', authorization: 'AWS2', help: 'https://h', secure: false, defaultPort: 8080,
      properties: { 's3.sts.endpoint': 'https://sts', 's3.mfa.configurable': 'true', 'Token Configurable': 'false' },
    })
  })
  it('accepts properties as an array and ignores useless values', () => {
    expect(parse({ 'Properties': ['s3.bucket.virtualhost.disable=true', 'x = a=b', 'flag', '=y'], 'Default Hostname': '', 'Default Port': 'many', 'Future Dict': { a: 'b' } }))
      .toEqual({ protocol: 's3', vendor: 'v', description: 'd', properties: { 's3.bucket.virtualhost.disable': 'true', 'x': 'a=b', 'flag': '' } })
  })
  it('takes the encryption from schemes it knows', () => {
    const secure = (scheme: string) => parse({ Scheme: scheme }).secure
    expect(['https', 'FTPS', 'sftp', 'davs'].map(secure)).toEqual([true, true, true, true])
    expect(['http', 'ftp', 'dav'].map(secure)).toEqual([false, false, false])
    // Unknown ones must not pretend that a connection is encrypted.
    expect(['smb', 'acme', ''].map(secure)).toEqual([undefined, undefined, undefined])
  })
  it('is not confused by names of object members', () => {
    expect(parseProfile(`<plist version="1.0"><dict><key>Protocol</key><string>s3</string><key>Vendor</key><string>v</string><key>Description</key><string>d</string>
      <key>constructor</key><string>a</string><key>__proto__</key><string>b</string><key>Properties</key><dict><key>__proto__</key><string>c</string></dict></dict></plist>`))
      .toEqual({ protocol: 's3', vendor: 'v', description: 'd', properties: { constructor: 'a' } })
  })
  it('distinguishes an empty client secret from a missing one', () => {
    const oauth = { 'OAuth Authorization Url': 'https://a', 'OAuth Token Url': 'https://t', 'OAuth Redirect Url': 'x-app:oauth', 'OAuth Client ID': 'id', 'OAuth PKCE': false, 'Scopes': ['openid', 'offline_access'] }
    const expected = { authorizationUrl: 'https://a', tokenUrl: 'https://t', redirectUri: 'x-app:oauth', clientId: 'id', pkce: false, scopes: ['openid', 'offline_access'] }
    expect(parse(oauth).oauth).toEqual(expected)
    expect(parse({ ...oauth, 'OAuth Client Secret': '' }).oauth).toEqual({ ...expected, clientSecret: '' })
  })
  it('resolves the documented forms of the redirect address', () => {
    const redirect = (url: string) => parse({ 'OAuth Redirect Url': url }).oauth?.redirectUri
    expect(redirect('${oauth.handler.scheme}:oauth')).toBe('x-uploadduck-action:oauth')
    // Providers accept every port of the loopback interface, and port 80 needs administrator rights.
    expect(['http://localhost/', 'http://127.0.0.1', 'http://[::1]/callback'].map(redirect)).toEqual(['http://localhost:0/', 'http://127.0.0.1:0', 'http://[::1]:0/callback'])
    expect(['http://localhost:8080/', 'https://localhost.example/'].map(redirect)).toEqual(['http://localhost:8080/', 'https://localhost.example/'])
  })
  it.each(['Protocol', 'Vendor', 'Description'])('requires %s', key => {
    expect(() => parse({ [key]: '' })).toThrow(expect.objectContaining({ code: 'invalid-argument', message: `The connection profile has no ${key}` }))
  })
  it('rejects other files', () => {
    for (const content of ['x', buildPlist(['a'])]) expect(() => parseProfile(content)).toThrow(expect.objectContaining({ code: 'invalid-argument' }))
  })
  it('removes images only', () => {
    const dict = { Protocol: 's3', Vendor: 'v', Description: 'd', Disk: 'x'.repeat(1000), Icon: 'y', Properties: { a: 'b' } }
    const small = withoutImages(Buffer.from(buildPlist(dict)))
    expect(small.length).toBeLessThan(600)
    expect(parseProfile(small)).toEqual(parseProfile(buildPlist(dict)))
  })
})

describe('applyProfile', () => {
  it('overrides the protocol and merges its options', () => {
    expect(applyProfile(s3, parse({ Schemes: ['ACME', 's3'], Properties: { b: '2', c: '3' }, 'Port Configurable': false }))).toEqual({
      ...s3, vendor: 'v', description: 'd', bundled: false, portConfigurable: false, schemes: ['acme', 's3'], properties: { a: '1', b: '2', c: '3' },
    })
  })
  it('does not apply the regions of the protocol to another server', () => {
    expect(applyProfile(s3, parse({ 'Default Hostname': 'x.net' }))).not.toHaveProperty('regions')
    expect(applyProfile(s3, parse({ 'Default Hostname': 'x.net', 'Region': 'r' }))).toMatchObject({ defaultHostname: 'x.net', region: 'r' })
    expect(applyProfile(s3, { protocol: 's3', vendor: 'v', description: 'd', defaultHostname: '' })).not.toHaveProperty('defaultHostname')
    expect(applyProfile({ ...s3, regionLabel: 'Zone' }, parse({ 'Default Hostname': 'x.net', 'Region': 'r' })).regionLabel).toBe('Zone')
  })
  it('never switches off the encryption of a protocol without HTTP', () => {
    const protocol = (id: string, secure: boolean) => defineProtocol({ id, name: id, description: id, schemes: [id], category: 'server', secure, defaultPort: 1 })
    const secure = (id: string, own: boolean, Scheme: string) => applyProfile(protocol(id, own), parse({ Protocol: id, Scheme })).secure
    expect([secure('ftps', true, 'http'), secure('ftps', true, 'ftp'), secure('sftp', true, 'http'), secure('ftp', false, 'https')]).toEqual([true, true, true, false])
    expect([secure('davs', true, 'http'), secure('swift', true, 'http'), secure('dav', false, 'https')]).toEqual([false, false, true])
  })
  it('asks for a role only when the profile says so', () => {
    const parent = { ...s3, roleConfigurable: true }
    expect(applyProfile(parent, parse({})).roleConfigurable).toBe(false)
    expect(applyProfile(parent, parse({ 'Role Configurable': true })).roleConfigurable).toBe(true)
  })
  it('completes and inherits OAuth settings', () => {
    expect(applyProfile(s3, parse({ 'OAuth Authorization Url': 'https://a', 'OAuth Token Url': 'https://t' })).oauth).toEqual({ authorizationUrl: 'https://a', tokenUrl: 'https://t', scopes: [], redirectUri: 'http://127.0.0.1:0/callback' })
    expect(applyProfile(s3, parse({ Scopes: ['x'] })).oauth).toBeUndefined()
    const parent = { ...s3, oauth: { authorizationUrl: '', tokenUrl: '', scopes: ['a'], redirectUri: 'r', pkce: true } }
    expect(applyProfile(parent, parse({ 'OAuth Client ID': 'mine' })).oauth).toEqual({ ...parent.oauth, clientId: 'mine' })
  })
})
