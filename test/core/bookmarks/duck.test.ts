import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Host } from '../../../src/core/contracts/index.ts'
import { buildDuck, parseDuck, readDuckFile, writeDuckFile } from '../../../src/core/bookmarks/index.ts'
import { buildPlist, parsePlist } from '../../../src/core/plist/index.ts'
import type { PlistDict } from '../../../src/core/plist/index.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'uduck-duck-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Structure of a file written by Cyberduck, with keys that UploadDuck does not know. */
const CYBERDUCK: PlistDict = {
  'Protocol': 'sftp', 'Provider': 'iterate GmbH', 'Nickname': 'Web & Mail', 'UUID': '1a2b3c4d-0000-4000-8000-000000000001',
  'Hostname': 'example.net', 'Port': '2222', 'Username': 'dkocher', 'Path': '/home/dkocher/public_html',
  'Web URL': 'https://www.example.net', 'Access Timestamp': '1700000000123', 'Comment': 'line 1\nline 2',
  'Private Key File': '~/.ssh/id_ed25519', 'Private Key File Dictionary': { Path: '~/.ssh/id_ed25519', Bookmark: 'c2VjdXJpdHkgc2NvcGU=' },
  'Download Folder Dictionary': { Path: '~/Downloads/site' }, 'Upload Folder Dictionary': { Path: '~/Sites' },
  'Transfer Connection': 'newconnection', 'FTP Connect Mode': 'passive', 'Encoding': 'ISO-8859-1', 'Timezone': 'Europe/Zurich',
  'Labels': ['Work', 'Customers'], 'Readonly': 'true', 'Region': 'eu-central-1', 'Kerberos Realm': 'EXAMPLE.NET',
  'Workdir Dictionary': { Type: '[directory]', Remote: '/var/www', Attributes: { Region: 'x' } },
  'Custom': { 'ssh.compression': 'zlib', 'role_arn': 'arn:aws:iam::1:role/x' }, 'Volume': '/Volumes/web', 'Future Key': { a: ['b'] },
}
const HOST: Host = {
  protocol: 'sftp', nickname: 'Web & Mail', uuid: '1a2b3c4d-0000-4000-8000-000000000001', hostname: 'example.net', port: 2222, username: 'dkocher',
  defaultPath: '/home/dkocher/public_html', webUrl: 'https://www.example.net', lastAccessed: 1700000000123, comment: 'line 1\nline 2',
  identityFile: join(homedir(), '.ssh', 'id_ed25519'), downloadFolder: join(homedir(), 'Downloads', 'site'), transferMode: 'single', ftpConnectMode: 'passive',
  encoding: 'ISO-8859-1', timezone: 'Europe/Zurich', labels: ['Work', 'Customers'], readOnly: true, region: 'eu-central-1', kerberosRealm: 'EXAMPLE.NET',
  workdir: '/var/www', role: 'arn:aws:iam::1:role/x', custom: { 'ssh.compression': 'zlib' },
}

describe('.duck files', () => {
  it('reads every key', () => expect(parseDuck(CYBERDUCK)).toEqual(HOST))
  it('writes a complete bookmark that reads back identically', () => {
    const host: Host = { ...HOST, vendor: 'acme', clientCertificate: '~cert alias', transferMode: 'multiple', ftpConnectMode: 'active' }
    const dict = buildDuck(host)
    expect(parseDuck(parsePlist(buildPlist(dict)) as PlistDict)).toEqual(host)
    expect(dict).toMatchObject({ 'Provider': 'acme', 'Port': '2222', 'Private Key File': '~/.ssh/id_ed25519', 'Transfer Connection': 'concurrent', 'Readonly': 'true', 'Access Timestamp': '1700000000123', 'Custom': { role_arn: 'arn:aws:iam::1:role/x' } })
  })
  it('keeps everything it did not change', () => {
    expect(buildDuck(HOST, CYBERDUCK)).toEqual(CYBERDUCK)
    const { nickname: _, labels: __, custom: ___, ...rest } = HOST
    const changed = buildDuck({ ...rest, identityFile: join(homedir(), 'other key') }, CYBERDUCK)
    const { Nickname, Labels, 'Private Key File Dictionary': dictionary, ...others } = CYBERDUCK
    expect([Nickname, Labels, dictionary].every(v => v !== undefined)).toBe(true)
    expect(changed).toEqual({ ...others, 'Private Key File': '~/other key', 'Custom': { role_arn: 'arn:aws:iam::1:role/x' } })
  })
  it('treats the user name anonymous as anonymous login', () => {
    const host = parseDuck({ Protocol: 'ftp', Hostname: 'ftp.example.net', Port: '21', Username: 'anonymous' })
    expect(host).toEqual({ uuid: '', protocol: 'ftp', hostname: 'ftp.example.net', port: 21, anonymous: true })
    expect(buildDuck(host)).toMatchObject({ Username: 'anonymous' })
  })
  it('accepts native types, old keys and missing values', () => {
    expect(parseDuck({ Protocol: 'ftp', Hostname: 'h', Port: 2121, Readonly: true, 'Access Timestamp': 12, 'FTP Connect Mode': 'PORT', 'Maximum Connections': '1', Labels: [], Nickname: '' }))
      .toEqual({ uuid: '', protocol: 'ftp', hostname: 'h', port: 2121, readOnly: true, lastAccessed: 12, ftpConnectMode: 'active', transferMode: 'single' })
    expect(parseDuck({ Protocol: 'ftp', Port: 'x' })).toEqual({ uuid: '', protocol: 'ftp', hostname: '', port: 21 })
    expect(parseDuck({ Protocol: 'ftp', Port: '99999' }).port).toBe(21)
    expect(() => parseDuck({ Hostname: 'h' })).toThrow(expect.objectContaining({ code: 'invalid-argument' }))
  })
  it('is not confused by names of object members', () => {
    // A function in the list would make every bookmark inaccessible, because it cannot be copied.
    const host = parseDuck({ Protocol: 'ftp', Hostname: 'h', Port: '21', 'Transfer Connection': 'constructor', 'FTP Connect Mode': 'toString', Custom: { constructor: 'x' } })
    expect(structuredClone(host)).toEqual({ uuid: '', protocol: 'ftp', hostname: 'h', port: 21, custom: { constructor: 'x' } })
  })
  it('never writes undefined members or secrets', () => {
    const dict = buildDuck({ uuid: 'u', protocol: 'ftp', hostname: 'h', port: 21, nickname: undefined, password: 'secret' } as unknown as Host)
    expect(dict).toEqual({ Protocol: 'ftp', UUID: 'u', Hostname: 'h', Port: '21' })
  })
  it('reads and updates files', async () => {
    const path = join(dir, 'x.duck')
    writeFileSync(path, buildPlist(CYBERDUCK))
    const host = await readDuckFile(path)
    await writeDuckFile(path, { ...host, nickname: 'New' })
    expect(parsePlist(readFileSync(path))).toEqual({ ...CYBERDUCK, Nickname: 'New' })
    writeFileSync(path, buildPlist({ Protocol: 'ftp', Hostname: 'h', Port: '21' }))
    expect((await readDuckFile(path)).uuid).toMatch(/^[0-9a-f-]{36}$/)
    writeFileSync(path, 'garbage')
    await expect(readDuckFile(path)).rejects.toMatchObject({ code: 'invalid-argument', path, message: 'x.duck is not a valid bookmark file' })
    await expect(readDuckFile(join(dir, 'missing.duck'))).rejects.toMatchObject({ code: 'local-not-found' })
    await expect(writeDuckFile(path, host)).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(readFileSync(path, 'utf8')).toBe('garbage')
    await writeDuckFile(join(dir, 'new.duck'), host)
    expect(await readDuckFile(join(dir, 'new.duck'))).toEqual(host)
  })
})
