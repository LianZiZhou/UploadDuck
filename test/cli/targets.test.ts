import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { UsageError } from '../../src/cli/arguments.ts'
import { nameMatcher } from '../../src/cli/glob.ts'
import { expandLocal, localName, parseLocal } from '../../src/cli/local.ts'
import { parseTarget } from '../../src/cli/targets.ts'
import type { TargetContext } from '../../src/cli/targets.ts'
import type { Host, PreferenceStore, ProfileRegistry } from '../../src/core/contracts/index.ts'
import { createAppPaths, createPreferences } from '../../src/core/preferences/index.ts'
import { createProfileRegistry } from '../../src/core/profiles/index.ts'

let folder: string, preferences: PreferenceStore, profiles: ProfileRegistry
beforeAll(async () => {
  mkdirSync(resolve('.tmp/cli'), { recursive: true })
  folder = mkdtempSync(resolve('.tmp/cli/targets-'))
  const paths = createAppPaths({ support: folder })
  preferences = createPreferences(paths, { env: {} })
  profiles = createProfileRegistry({ paths, preferences })
  await profiles.load()
})
afterAll(() => rmSync(folder, { recursive: true, force: true }))
const target = (url: string, o: Partial<TargetContext> = {}) => parseTarget(url, { profiles, preferences, bookmarks: [], ...o })

describe('parseTarget', () => {
  it.each<[string, Partial<Host>, string | undefined, boolean]>([
    ['sftp://example.net/a/b', { protocol: 'sftp', hostname: 'example.net', port: 22 }, '/a/b', false],
    ['SFTP://user@example.net:2222/a/', { username: 'user', port: 2222 }, '/a', true],
    ['ftps://user@example.net/~/', { protocol: 'ftps', username: 'user' }, '~', true],
    ['sftp://example.net/~/x y/z', {}, '~/x y/z', false],
    ['sftp://example.net', {}, undefined, true],
    ['sftp://me%40corp:p%2Fw@example.net/%C3%BC%20b', { username: 'me@corp' }, '/ü b', false],
    ['sftp://me@corp.com@example.net/100% real', { username: 'me@corp.com' }, '/100% real', false],
    ['sftp://[2001:db8::1]:2222/a', { hostname: '2001:db8::1', port: 2222 }, '/a', false],
    ['sftp://example.net/C:/x', { hostname: 'example.net' }, '/C:/x', false],
    ['sftp://example.net/a\\b', {}, '/a\\b', false],
    ['s3:/bucket/key', { protocol: 's3', hostname: 's3.amazonaws.com' }, '/bucket/key', false],
    ['s3:user@/bucket/', { username: 'user', hostname: 's3.amazonaws.com' }, '/bucket', true],
    ['s3://storage.example.com/bucket/', { hostname: 'storage.example.com' }, '/bucket', true],
    ['s3:/', {}, '/', true],
    ['onedrive:/My Files/V/', { protocol: 'onedrive' }, '/My Files/V', true],
    ['onedrive://Some/Folder/', { protocol: 'onedrive' }, '~/Some/Folder', true],
    ['dropbox:Some/File', { protocol: 'dropbox' }, '~/Some/File', false],
    ['azure:/container/', { protocol: 'azure' }, '/container', true],
    ['azure://kahy9boj3eix.blob.core.windows.net/container/', { protocol: 'azure', hostname: 'kahy9boj3eix.blob.core.windows.net' }, '/container', true],
    ['rackspace://container/', { protocol: 'swift' }, '~/container', true],
    ['swift://auth.example.net/container/key', { protocol: 'swift', hostname: 'auth.example.net' }, '/container/key', false],
    ['spectra://ds3.example.net/bucket/key', { protocol: 'spectra', hostname: 'ds3.example.net' }, '/bucket/key', false],
    ['gs:/bucket/x', { protocol: 'googlestorage' }, '/bucket/x', false],
    ['b2:bucket/x', { protocol: 'b2' }, '~/bucket/x', false],
    ['googledrive:/My Drive/', { protocol: 'googledrive' }, '/My Drive', true],
    ['box:x', { protocol: 'box' }, '~/x', false],
    ['sharepoint:/Sites/', { protocol: 'sharepoint' }, '/Sites', true],
    ['dracoon://team.dracoon.example/room/', { protocol: 'dracoon', hostname: 'team.dracoon.example' }, '/room', true],
    ['dav://h/x', { protocol: 'dav' }, '/x', false], ['davs://h/x', { protocol: 'davs' }, '/x', false], ['smb://h/share/x', { protocol: 'smb' }, '/share/x', false],
    ['nextcloud://h/x', { hostname: 'h' }, '/x', false], ['owncloud://h/x', { hostname: 'h' }, '/x', false],
    ['file:/D:/x/', { protocol: 'file' }, '/D:/x', true],
    ['rackspace:/container/', { protocol: 'swift' }, '/container', true],
  ])('%s', (url, host, path, isFolder) => {
    const parsed = target(url)
    expect(parsed.host).toMatchObject(host)
    expect(parsed.path).toBe(path)
    expect(parsed.folder).toBe(isFolder)
  })

  it('decodes a password', () => { expect(target('sftp://u:p%2Fw%3F%2A@h/').password).toBe('p/w?*') })

  it.each(['C:\\Users\\x', 'c:/x', 'C:', '\\\\server\\share\\x', 'report.pdf', './x', '/etc/passwd', 'nonsense://host/x', 'mailto:me'])('does not take %j for a URL', text => {
    expect(() => target(text)).toThrow(UsageError)
  })

  it('does not show the password of a broken URL', () => {
    for (const url of ['sftp://user:s3cr/et@host/x', 'sftp://user:s3cret@host:99999/x', 'nonsense://user:s3cret@host/', 'sftp//user:s3cret@host/']) {
      try { target(url); expect.unreachable(url) } catch (e) { expect((e as Error).message, url).not.toMatch(/s3cr/) }
    }
  })

  it('tells wildcards from encoded characters', () => {
    expect(target('ftp://h/dir/*.css').pattern).toBe('/dir/*.css')
    expect(target('ftp://h/dir/what%3F%2A.css')).toMatchObject({ path: '/dir/what?*.css' })
    expect(target('ftp://h/dir/what%3F.css').pattern).toBeUndefined()
    expect(target('ftp://h/dir/what%3F.css').host.defaultPath).toBe('/dir/what?.css')
  })

  it('applies the user name of the command line to URLs without one', () => {
    expect(target('ftp://h/', { username: 'u' })).toMatchObject({ named: false, host: { username: 'u' } })
    expect(target('ftp://own@h/', { username: 'u' })).toMatchObject({ named: true, host: { username: 'own' } })
    const anonymous = target('ftp://h/', { username: 'anonymous' }).host
    expect(anonymous.anonymous).toBe(true)
    expect(anonymous.username).toBeUndefined()
  })

  it('uses the settings of a bookmark when only one fits', () => {
    const bookmark = (username: string, extra: Partial<Host> = {}): Host => ({ uuid: username, protocol: 'sftp', hostname: 'Example.net', port: 22, username, defaultPath: '/start', ...extra })
    const one = [bookmark('u', { identityFile: 'key', encoding: 'latin1' })]
    expect(target('sftp://example.net/x', { bookmarks: one }).host).toMatchObject({ uuid: 'u', username: 'u', identityFile: 'key', encoding: 'latin1', defaultPath: '/x' })
    expect(target('sftp://example.net', { bookmarks: one }).host.defaultPath).toBeUndefined()
    expect(target('sftp://other@example.net/x', { bookmarks: one }).host).not.toHaveProperty('identityFile')
    expect(target('sftp://example.net:23/x', { bookmarks: one }).host).not.toHaveProperty('username')
    const two = [...one, bookmark('v')]
    expect(target('sftp://example.net/x', { bookmarks: two }).host).not.toHaveProperty('username')
    expect(target('sftp://v@example.net/x', { bookmarks: two }).host.uuid).toBe('v')
  })

  it('identifies a server the same way in every run', () => {
    expect(target('dropbox:/a').host.uuid).toBe(target('dropbox:/b').host.uuid)
    expect(target('ftp://a/').host.uuid).not.toBe(target('ftp://b/').host.uuid)
  })
})

describe('nameMatcher', () => {
  it.each<[string, string, boolean]>([
    ['*.css', 'a.css', true], ['*.css', 'a.css.map', false], ['*.css', '.a.css', false], ['.*', '.a.css', true], ['a?c', 'abc', true], ['a?c', 'ac', false], ['a?c', 'a😀c', true],
    ['[1]*', '[1] x', true], ['[1]*', '1', false], ['a+(b)*', 'a+(b)c', true], ['*', 'line\nbreak', true], ['*.CSS', 'a.css', false], ['a-*', 'a-b', true],
  ])('%j and %j', (pattern, name, result) => { expect(nameMatcher(pattern, true)(name)).toBe(result) })
  it('ignores case and the form of accents where the server does', () => {
    expect(nameMatcher('*.CSS', false)('a.css')).toBe(true)
    expect(nameMatcher('\u00fc*', true)('u\u0308ber')).toBe(true)
  })
})

describe('local paths', () => {
  const local = (path: string) => parseLocal(path, profiles)
  it('expands the home folder and recognises folders', () => {
    expect(local('~/Downloads/')).toEqual({ path: homedir() + '/Downloads/', folder: true })
    expect(local('~')).toEqual({ path: homedir(), folder: false })
    expect(local('a~/b')).toEqual({ path: 'a~/b', folder: false })
    expect([local('.'), local('../..'), local('a.')].map(l => l.folder)).toEqual([true, true, false])
  })
  it.each(['sftp://host/x', 's3:/bucket/x'])('refuses the URL %s', url => { expect(() => local(url)).toThrow(UsageError) })
  it.runIf(process.platform === 'win32')('understands paths of Windows', () => {
    expect(local('C:\\a b\\')).toEqual({ path: 'C:\\a b\\', folder: true })
    expect(local('C:\\a b"')).toEqual({ path: 'C:\\a b\\', folder: true })
    expect(local('\\\\server\\share\\x')).toEqual({ path: '\\\\server\\share\\x', folder: false })
  })

  it('expands wildcards', async () => {
    for (const name of ['p/one/a.txt', 'p/two/b.txt', 'p/two/[c].txt']) { mkdirSync(join(folder, name, '..'), { recursive: true }); writeFileSync(join(folder, name), '') }
    const expand = async (path: string) => (await expandLocal([local(join(folder, path))])).map(i => i.path.slice(folder.length + 1).replaceAll('\\', '/'))
    expect(await expand('p/*/*.txt')).toEqual(['p/one/a.txt', 'p/two/[c].txt', 'p/two/b.txt'])
    expect(await expand('p/two/[c].txt')).toEqual(['p/two/[c].txt'])
    expect(await expandLocal([local(join(folder, 'p/t*') + '/')])).toEqual([{ path: join(folder, 'p/two'), folder: false, isFolder: true }])
    await expect(expand('p/*.pdf')).rejects.toMatchObject({ code: 'local-not-found' })
  })
  it('names files and folders', () => { expect(['a/b/', 'c.txt'].map(localName)).toEqual(['b', 'c.txt']) })
})
