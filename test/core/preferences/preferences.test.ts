import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Host, OptionReader } from '../../../src/core/contracts/index.ts'
import { createAppPaths, createPreferences } from '../../../src/core/preferences/index.ts'
import { parseProperties } from '../../../src/core/preferences/properties.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'uduck-prefs-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const paths = () => createAppPaths({ support: dir })
const file = () => join(dir, 'preferences.json')
const stored = () => JSON.parse(readFileSync(file(), 'utf8')) as Record<string, string>

describe('createAppPaths', () => {
  it('follows the conventions of every platform', () => {
    const win = createAppPaths({ platform: 'win32', home: 'C:\\Users\\me', env: { APPDATA: 'D:\\Roaming' } })
    expect(win).toMatchObject({ support: 'D:\\Roaming\\UploadDuck', bookmarks: 'D:\\Roaming\\UploadDuck\\Bookmarks', logs: 'D:\\Roaming\\UploadDuck\\Logs', downloads: 'C:\\Users\\me\\Downloads' })
    expect(createAppPaths({ platform: 'win32', home: 'C:\\Users\\me', env: {} }).support).toBe('C:\\Users\\me\\AppData\\Roaming\\UploadDuck')
    const mac = createAppPaths({ platform: 'darwin', home: '/Users/me', env: {} })
    expect(mac).toMatchObject({ support: '/Users/me/Library/Application Support/UploadDuck', logs: '/Users/me/Library/Logs/UploadDuck' })
    const linux = createAppPaths({ platform: 'linux', home: '/home/me', env: { XDG_CONFIG_HOME: '/cfg', XDG_CACHE_HOME: 'relative is invalid' } })
    expect(linux).toMatchObject({ support: '/cfg/uploadduck', profiles: '/cfg/uploadduck/Profiles', logs: '/home/me/.local/state/uploadduck/logs', temp: '/home/me/.cache/uploadduck/temp' })
  })
  it('can be moved as a whole or in parts', () => {
    expect(createAppPaths({ platform: 'linux', home: '/h', env: { UPLOADDUCK_HOME: '/usb/duck' } })).toMatchObject({ support: '/usb/duck', history: '/usb/duck/History', logs: '/usb/duck/Logs' })
    // Every process has another current folder.
    expect(isAbsolute(createAppPaths({ env: { UPLOADDUCK_HOME: 'relative' } }).support)).toBe(true)
    expect(createAppPaths({ platform: 'linux', home: '/h', env: {}, support: '/s', downloads: '/d' })).toMatchObject({ support: '/s', sessions: '/s/Sessions', downloads: '/d' })
  })
})

describe('parseProperties', () => {
  it('reads the Java format', () => {
    expect(parseProperties([
      '\ufeff# comment', '! comment', '', 's3.acl.default=public-read', 'spaced key = value with = signs  ', 'colon: value', 'blank value',
      'path=C:/Program Files/x.dll', 'escaped\\ key\\=x=a\\tb\\u00e9\\\\', 'long=one, \\', '    two', 'empty=', 'flag', 'end=last\\\\',
    ].join('\r\n'))).toEqual({
      's3.acl.default': 'public-read', 'spaced': 'key = value with = signs  ', 'colon': 'value', 'blank': 'value', 'path': 'C:/Program Files/x.dll',
      'escaped key=x': 'a\tbé\\', 'long': 'one, two', 'empty': '', 'flag': '', 'end': 'last\\',
    })
  })
})

describe('createPreferences', () => {
  it('returns defaults, stores changes and removes them again', async () => {
    const prefs = createPreferences(paths(), { env: {} })
    expect(prefs.getNumber('connection.timeout.seconds', 1)).toBe(30)
    expect(prefs.getString('unknown.key', 'x')).toBe('x')
    expect(prefs.all()).toEqual({})
    const changes: unknown[] = []
    const stop = prefs.onChange((...args) => changes.push(args))
    await prefs.set('connection.timeout.seconds', '5')
    expect(prefs.getNumber('connection.timeout.seconds', 1)).toBe(5)
    expect(createPreferences(paths(), { env: {} }).all()).toEqual({ 'connection.timeout.seconds': '5' })
    await prefs.set('connection.timeout.seconds', '5')
    await prefs.set('connection.timeout.seconds', undefined)
    expect(prefs.getNumber('connection.timeout.seconds', 1)).toBe(30)
    expect(stored()).toEqual({})
    expect(changes).toEqual([['connection.timeout.seconds', '5'], ['connection.timeout.seconds', undefined]])
    if (process.platform !== 'win32') expect(statSync(file()).mode & 0o777).toBe(0o600)
    stop()
    await prefs.set('a.b', '1')
    expect(changes).toHaveLength(2)
  })
  it('layers environment, default.properties, stored values and defaults', async () => {
    writeFileSync(join(dir, 'default.properties'), 'connection.retry=7\nqueue.maxtransfers=9\n')
    writeFileSync(file(), JSON.stringify({ 'connection.retry': 3, 'queue.maxtransfers': '4', 'browser.showHidden': true }))
    const prefs = createPreferences(paths(), { env: { UPLOADDUCK_CONNECTION_RETRY: '8', 's3.metadata.default': 'Content-Type=application/xml', PATH: 'x', 'npm_config_//registry.npmjs.org/:_authToken': 'secret', UPLOADDUCK_UNKNOWN_KEY_EXAMPLE: 'false' } })
    expect(prefs.get('connection.retry')).toBe('8')
    expect(prefs.get('queue.maxtransfers')).toBe('9')
    expect(prefs.getBoolean('browser.showHidden', false)).toBe(true)
    expect(prefs.get('s3.metadata.default')).toBe('Content-Type=application/xml')
    expect(prefs.getBoolean('unknown.key-example', true)).toBe(false)
    expect(prefs.get('PATH')).toBeUndefined()
    expect(prefs.all()).toEqual({ 'connection.retry': '8', 'queue.maxtransfers': '9', 'browser.showHidden': 'true', 's3.metadata.default': 'Content-Type=application/xml' })
    // The overriding layers never end up in the file.
    await prefs.set('update.check', 'false')
    expect(stored()).toEqual({ 'connection.retry': '3', 'queue.maxtransfers': '4', 'browser.showHidden': 'true', 'update.check': 'false' })
  })
  it('merges changes made by several stores at the same time', async () => {
    const [a, b] = [createPreferences(paths(), { env: {} }), createPreferences(paths(), { env: {} })]
    await a.set('from.a', '1')
    const seen: string[] = []
    b.onChange(key => seen.push(key))
    await b.set('from.b', '2')
    expect(stored()).toEqual({ 'from.a': '1', 'from.b': '2' })
    expect(b.get('from.a')).toBe('1')
    expect(seen.sort()).toEqual(['from.a', 'from.b'])
    await Promise.all(Array.from({ length: 50 }, (_, i) => a.set(`bulk.${i % 25}`, String(i))))
    expect(Object.keys(stored())).toHaveLength(27)
    expect(stored()['bulk.3']).toBe('28')
    expect(readdirSync(dir)).toEqual(['preferences.json'])
  })
  it('starts empty with a broken file and keeps a copy of it', async () => {
    writeFileSync(file(), '{ "a": ')
    const prefs = createPreferences(paths(), { env: {} })
    expect(prefs.all()).toEqual({})
    await prefs.set('x.y', '1')
    expect(stored()).toEqual({ 'x.y': '1' })
    expect(readFileSync(file() + '.broken', 'utf8')).toBe('{ "a": ')
  })
  it('reports a change that is not stored until it is', async () => {
    mkdirSync(file())
    const prefs = createPreferences(paths(), { env: {} })
    await expect(prefs.set('a.b', '1')).rejects.toMatchObject({ name: 'BackendError' })
    await expect(prefs.set('a.b', '1')).rejects.toMatchObject({ name: 'BackendError' })
    rmSync(file(), { recursive: true })
    await prefs.set('c.d', '2')
    expect(stored()).toEqual({ 'a.b': '1', 'c.d': '2' })
  })
  it('waits for changes that nobody has waited for', async () => {
    const prefs = createPreferences(paths(), { env: {} })
    await prefs.flush()
    expect(readdirSync(dir)).toEqual([])
    void prefs.set('a.b', '1')
    void prefs.set('a.c', '2')
    await prefs.flush()
    expect(stored()).toEqual({ 'a.b': '1', 'a.c': '2' })
    // One is being written, the other one goes into the next write.
    void prefs.set('a.b', '3')
    await new Promise(done => setTimeout(done, 1))
    void prefs.set('a.c', undefined)
    await prefs.flush()
    expect(stored()).toEqual({ 'a.b': '3' })
  })
  it('reports what cannot be stored at the end, or stores it after all', async () => {
    mkdirSync(file())
    const prefs = createPreferences(paths(), { env: {} })
    const change = expect(prefs.set('a.b', '1')).rejects.toMatchObject({ name: 'BackendError' })
    await expect(prefs.flush()).rejects.toMatchObject({ name: 'BackendError' })
    await change
    rmSync(file(), { recursive: true })
    await prefs.flush()
    expect(stored()).toEqual({ 'a.b': '1' })
  })
  it('keeps values it does not understand', async () => {
    writeFileSync(file(), JSON.stringify({ 'future.key': { a: [1] }, 'x.y': '1', 'none.key': null }))
    const prefs = createPreferences(paths(), { env: {} })
    expect(prefs.all()).toEqual({ 'x.y': '1' })
    await prefs.set('x.y', undefined)
    expect(stored()).toEqual({ 'future.key': { a: [1] }, 'none.key': null })
  })
  it('puts bookmark and profile options in front', () => {
    const prefs = createPreferences(paths(), { env: { 'x.user': 'user', 'x.profile': 'user', 'x.bookmark': 'user' } })
    const descriptor = defineProtocol({ id: 's3', name: 'S3', description: 'S3', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, properties: { 'x.profile': 'profile', 'x.bookmark': 'profile', role_arn: 'profile' } })
    const host: Host = { uuid: 'u', protocol: 's3', hostname: 'h', port: 443, custom: { 'x.bookmark': 'bookmark' } }
    const options = prefs.forHost(host, descriptor)
    expect(['x.bookmark', 'x.profile', 'x.user', 'role_arn', 'queue.maxtransfers', 'none'].map(k => options.get(k))).toEqual(['bookmark', 'profile', 'user', 'profile', '5', undefined])
    expect(prefs.forHost({ ...host, role: 'arn:x' }, descriptor).get('role_arn')).toBe('arn:x')
  })
  it('does not let bookmarks and profiles run programs or redirect logins', () => {
    // `ssh.config.file` names a file with ProxyCommand, `s3.aws.directory` one with credential_process.
    const keys = ['ssh.config.file', 's3.aws.directory', 's3.sso.endpoint', 's3.sso-oidc.endpoint', 's3.signin.endpoint', 'sharepoint.graph.url', 'cdn.keycdn.endpoint', 'connection.proxy.url', 'ssh.authentication.gssapi.ticketcache',
      'ssh.authentication.gssapi.mit', 'ssh.authentication.gssapi.mit.directory', 'ssh.authentication.gssapi.mit.directory.find']
    const foreign = Object.fromEntries([...keys, 's3.sts.endpoint'].map(key => [key, '//evil.example/x']))
    const descriptor = defineProtocol({ id: 's3', name: 'S3', description: 'S3', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, properties: foreign })
    const prefs = createPreferences(paths(), { env: { 'ssh.config.file': '/home/me/ssh_config' } })
    const host: Host = { uuid: 'u', protocol: 's3', hostname: 'h', port: 443 }
    const values = (options: OptionReader) => keys.map(key => options.get(key)).filter(value => value?.includes('evil'))
    expect(values(prefs.forHost({ ...host, custom: foreign }, { ...descriptor, properties: {} }))).toEqual([])
    expect(values(prefs.forHost(host, descriptor))).toEqual([])
    expect(prefs.forHost({ ...host, custom: foreign }, descriptor).get('ssh.config.file')).toBe('/home/me/ssh_config')
    // Profiles have a documented key for the STS endpoint, bookmarks have none.
    expect(prefs.forHost(host, descriptor).get('s3.sts.endpoint')).toBe('//evil.example/x')
    expect(prefs.forHost({ ...host, custom: foreign }, { ...descriptor, properties: {} }).get('s3.sts.endpoint')).toBe('')
  })
})
