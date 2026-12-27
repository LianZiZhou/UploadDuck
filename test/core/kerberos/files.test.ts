import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { objection, parseCache, readCaches } from '../../../src/core/kerberos/ccache.ts'
import { configFiles, loadConfig, realmOfHost } from '../../../src/core/kerberos/config.ts'
import { expandTokens, systemEnvironment } from '../../../src/core/kerberos/environment.ts'
import type { Environment } from '../../../src/core/kerberos/index.ts'
import { ticketStatus } from '../../../src/core/kerberos/index.ts'
import { cacheFile, newKey } from './kdc.ts'
import type { CacheEntry } from './kdc.ts'
import { temporaryFolder } from './peer.ts'

const folder = temporaryFolder()
const file = (name: string) => join(folder, name)
afterAll(() => rm(folder, { recursive: true, force: true }))

const later = Math.floor(Date.now() / 1000) + 3600
const duck = { type: 1, realm: 'QUACK.TEST', name: ['duck'] }
const granting = (realm: string) => ({ type: 2, realm, name: ['krbtgt', realm] })
const entry = (o: Partial<CacheEntry> = {}): CacheEntry => ({ client: duck, server: granting('QUACK.TEST'), key: newKey(18), endTime: later, ticket: Buffer.from('ticket'), ...o })
const environment = (variables: Record<string, string>, o: Partial<Environment> = {}): Environment => ({ ...systemEnvironment(), temporary: file('temp'), username: 'duck', variables: { KRB5_CONFIG: file('none'), USERPROFILE: folder, ...variables }, ...o })
async function config(lines: string[], variables: Record<string, string> = {}) {
  writeFileSync(file('krb5.conf'), lines.join('\n'))
  return loadConfig(environment({ KRB5_CONFIG: file('krb5.conf'), ...variables }))
}

describe('krb5.conf', () => {
  it('has defaults without a file', async () => {
    expect(await loadConfig(environment({}))).toEqual({ kdcs: new Map(), domains: new Map(), dnsLookupKdc: true, dnsLookupRealm: false, canonicalize: 'never', reverseLookup: true, enctypes: [18, 17, 20, 19], udpLimit: 1465 })
  })
  it('reads the settings', async () => {
    mkdirSync(file('conf.d'), { recursive: true })
    writeFileSync(file('conf.d/pond'), '[realms]\nPOND.TEST = {\n kdc = kdc.pond.test\n}\n')
    writeFileSync(file('conf.d/lake.conf'), '[domain_realm]\n.lake.test = LAKE.TEST\n')
    writeFileSync(file('conf.d/old.rpmsave'), 'not valid')
    writeFileSync(file('more'), '[libdefaults]\ndefault_realm = LATER.TEST\nrdns = off\n')
    const c = await config([
      '# comment', '; another one', `includedir ${file('conf.d')}`, '[libdefaults]', '  default_realm = "QUACK.TEST"', '\tdns_lookup_kdc = no', 'dns_lookup_realm = yes', 'dns_canonicalize_hostname = fallback',
      'permitted_enctypes = aes256-cts:normal aes128-sha2, rc4-hmac aes128-cts-hmac-sha1-96', 'default_ccache_name = DIR:%{TEMP}/%{username}-%{uid}%{null}', 'udp_preference_limit = 0', '',
      '[realms]*', 'QUACK.TEST = {', '  kdc = one.quack.test:750', '  kdc* = two.quack.test', '  admin_server = x', '  auth_to_local_names = {', '    a = b', '  }', '}', '[domain_realm]', '.Quack.Test = QUACK.TEST', 'files.quack.test = FILES.TEST', '[appdefaults]', 'pam = {', ' x = y', '}', `include ${file('more')}`,
    ])
    expect(c).toMatchObject({ defaultRealm: 'QUACK.TEST', dnsLookupKdc: false, dnsLookupRealm: true, canonicalize: 'fallback', reverseLookup: false, udpLimit: 0, cacheName: `DIR:${file('temp')}/duck-${systemEnvironment().uid}` })
    expect(c.enctypes).toEqual([19, 17])
    expect([...c.kdcs]).toEqual([['POND.TEST', ['kdc.pond.test']], ['QUACK.TEST', ['one.quack.test:750', 'two.quack.test']]])
    expect(['files.quack.test', 'www.quack.test', 'a.b.quack.test', 'www.lake.test', 'quack.test', 'other.test'].map(h => realmOfHost(c, h))).toEqual(['FILES.TEST', 'QUACK.TEST', 'QUACK.TEST', 'LAKE.TEST', undefined, undefined])
  })
  it('understands families of encryption types', async () => {
    expect((await config(['[libdefaults]', 'permitted_enctypes = DEFAULT -aes128-sha2 +rc4'])).enctypes).toEqual([18, 17, 20])
    expect((await config(['[libdefaults]', 'permitted_enctypes = aes', 'default_tgs_enctypes = aes256-sha2 aes128-cts'])).enctypes).toEqual([20, 17])
    expect((await config(['[libdefaults]', 'permitted_enctypes = rc4-hmac'])).enctypes).toEqual([])
  })
  it('reports mistakes with their place', async () => {
    await expect(config(['[libdefaults]', 'nonsense'])).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringMatching(/krb5\.conf is not valid in line 2$/) as string })
    await expect(config(['a = b'])).rejects.toThrow(/line 1/)
    await expect(config([`include ${file('missing')}`])).rejects.toMatchObject({ code: 'local-io' })
    await expect(config([`include ${file('krb5.conf')}`])).rejects.toThrow(/includes too many files/)
  })
  it('looks in the usual places', () => {
    expect(configFiles(environment({ KRB5_CONFIG: '/a:/b' }, { platform: 'linux' }))).toEqual(['/a', '/b'])
    expect(configFiles(environment({ KRB5_CONFIG: '' }, { platform: 'linux' }))[0]).toBe('/etc/krb5.conf')
    expect(configFiles(environment({ KRB5_CONFIG: '', HOME: '/Users/duck' }, { platform: 'darwin' }))).toEqual(['/Users/duck/Library/Preferences/edu.mit.Kerberos', '/Library/Preferences/edu.mit.Kerberos', '/etc/krb5.conf'])
  })
  it.runIf(process.platform === 'win32')('ignores a configuration that another user of Windows may have left', () => {
    const variables = { KRB5_CONFIG: '', APPDATA: 'C:\\A', ProgramData: 'C:\\P', SystemRoot: 'C:\\W', ProgramFiles: file('Programs') }
    const files = () => configFiles(environment(variables, { platform: 'win32' }))
    expect(files()).toEqual(['C:\\A\\MIT\\Kerberos5\\krb5.ini', 'C:\\W\\krb5.ini'])
    mkdirSync(file('Programs/MIT/Kerberos'), { recursive: true })
    expect(files()).toEqual(['C:\\A\\MIT\\Kerberos5\\krb5.ini', 'C:\\P\\MIT\\Kerberos5\\krb5.ini', 'C:\\W\\krb5.ini'])
  })
  it('expands variables', () => { expect(expandTokens('%{euid} %{WINDOWS} %{other}', environment({ SystemRoot: 'C:\\W' }, { uid: 7 }))).toBe('7 C:\\W %{other}') })
})

describe('credential cache', () => {
  it.each([3, 4])('reads version %i', version => {
    const e = entry({ flags: 0x40e10000 })
    const cache = parseCache(cacheFile(duck, [e], { version, settings: true, ...(version === 4 && { offset: -61_500 }) }), 'test')
    expect(cache).toMatchObject({ principal: duck, offset: version === 4 ? -61_500 : 0 })
    // Settings are not tickets.
    expect(cache.credentials).toEqual([{ client: duck, server: e.server, key: e.key, flags: 0x40e10000, authTime: expect.any(Number) as number, startTime: expect.any(Number) as number, endTime: later, renewTill: 0, ticket: e.ticket }])
  })
  it('refuses damaged and old files', () => {
    const data = cacheFile(duck, [entry()])
    const ends = new Set<number>()
    for (let size = 0; size < data.length; size++) {
      try { parseCache(data.subarray(0, size), 'test'); ends.add(size) } catch (e) { expect(e).toMatchObject({ code: 'local-io', message: 'The Kerberos credential cache test is damaged' }) }
    }
    // Without any ticket.
    expect([...ends]).toEqual([cacheFile(duck, []).length])
    const huge = Buffer.from(data)
    huge.writeUInt32BE(0xffffffff, 8)
    expect(() => parseCache(huge, 'test')).toThrow(/damaged/)
    expect(() => parseCache(Buffer.from([5, 2, 0]), 'test')).toThrow(/format .* is not supported/)
  })

  const status = (KRB5CCNAME: string, o: Partial<Environment> = {}, realm?: string) => ticketStatus('host@files.quack.test', { environment: environment({ KRB5CCNAME }, o), ...(realm && { realm }) })
  it('tells whether a ticket can be used', async () => {
    const save = (...entries: CacheEntry[]) => writeFileSync(file('cache'), cacheFile(duck, entries))
    save(entry())
    expect(await status(file('cache'))).toEqual({ usable: true, user: 'duck@QUACK.TEST' })
    expect(await status(`FILE:${file('cache')}`)).toEqual({ usable: true, user: 'duck@QUACK.TEST' })
    save(entry({ endTime: 1000 }))
    expect(await status(file('cache'))).toEqual({ usable: false, user: 'duck@QUACK.TEST', reason: 'The Kerberos ticket of duck@QUACK.TEST has expired. Get a new one with kinit.' })
    save(entry({ key: { type: 23, value: Buffer.alloc(16) } }))
    expect((await status(file('cache'))).reason).toMatch(/uses the encryption type rc4-hmac, which is not supported/)
    save()
    expect((await status(file('cache'))).reason).toMatch(/contains no Kerberos ticket to log in as duck@QUACK.TEST/)
    save(entry({ server: { type: 1, realm: 'QUACK.TEST', name: ['host', 'files.quack.test'] } }))
    expect((await status(file('cache'))).usable).toBe(true)
    expect(await status(file('missing'))).toMatchObject({ usable: false, reason: expect.stringContaining('Kerberos ticket') as string })
  })
  it('takes the clock of the KDC into account', async () => {
    writeFileSync(file('ahead'), cacheFile(duck, [entry()], { offset: 7_200_000 }))
    expect((await status(file('ahead'))).usable).toBe(false)
  })
  it.each(['KEYRING:persistent:1000', 'KCM:', 'API:Initial default ccache', 'MSLSA:', 'MEMORY:x', 'OTHER:x'])('explains that %s is not supported', async name => {
    expect(await status(name)).toEqual({ usable: false, reason: expect.stringMatching(/is not supported.*Select a file with KRB5CCNAME or default_ccache_name and log in again with kinit\.$/) as string })
  })
  it('selects the user of a collection by realm', async () => {
    mkdirSync(file('dir'), { recursive: true })
    const goose = { type: 1, realm: 'POND.TEST', name: ['goose'] }
    writeFileSync(file('dir/primary'), 'tktduck\n')
    writeFileSync(file('dir/tktduck'), cacheFile(duck, [entry()]))
    writeFileSync(file('dir/tktA'), cacheFile(goose, [entry({ client: goose, server: granting('POND.TEST') })]))
    expect((await status(`DIR:${file('dir')}`)).user).toBe('duck@QUACK.TEST')
    expect((await status(`DIR:${file('dir')}`, {}, 'POND.TEST')).user).toBe('goose@POND.TEST')
    expect((await status(`DIR::${file('dir/tktA')}`)).user).toBe('goose@POND.TEST')
    expect((await status(`DIR:${file('empty')}`)).usable).toBe(false)
  })
  it('finds the files of MIT Kerberos and Java on Windows', async () => {
    const e = environment({}, { platform: 'win32' })
    const none = await loadConfig(e)
    expect(await readCaches(none, e)).toEqual([])
    writeFileSync(file('krb5cc_duck'), cacheFile(duck, [entry()]), { mode: 0o600 })
    expect(await readCaches(none, e)).toHaveLength(1)
    mkdirSync(file('temp'), { recursive: true })
    writeFileSync(file('temp/krb5cc'), cacheFile(duck, [entry()]), { mode: 0o600 })
    expect((await readCaches(none, e))[0]!.name).toBe(`FILE:${file('temp/krb5cc').replaceAll('/', process.platform === 'win32' ? '\\' : '/')}`)
  })
  it.each<[string, boolean, number, number, number, number | undefined, string | undefined]>([
    ['private file of the user', true, 1000, 0o100600, 1, 1000, undefined], ['read-only file', true, 1000, 0o100400, 1, 1000, undefined], ['file of root for root', true, 0, 0o100600, 1, 0, undefined],
    ['file of another user', true, 1001, 0o100600, 1, 1000, 'belongs to another user'], ['file of root', true, 0, 0o100600, 1, 1000, 'belongs to another user'],
    ['file that all can read', true, 1000, 0o100644, 1, 1000, 'is accessible to other users'], ['file that the group can read', true, 1000, 0o100640, 1, 1000, 'is accessible to other users'], ['file that others can write', true, 1000, 0o100602, 1, 1000, 'is accessible to other users'],
    ['file with a second name', true, 1000, 0o100600, 2, 1000, 'has several names'], ['pipe or folder', false, 1000, 0o010600, 1, 1000, 'is not a file'],
    ['selected file of anybody', true, 1001, 0o100644, 2, undefined, undefined], ['selected pipe', false, 1000, 0o010600, 1, undefined, 'is not a file'],
  ])('judges a %s', (_, regular, uid, mode, nlink, owner, expected) => { expect(objection({ isFile: () => regular, uid, mode, nlink }, owner)).toBe(expected && `The Kerberos credential cache {0} ${expected}`) })
  it('refuses what is not a file', async () => {
    mkdirSync(file('folder'), { recursive: true })
    expect((await status(file('folder'))).reason).toMatch(/is not a file|cannot be read/)
  })
})

// A group of its own, so that scripts/check-skipped.mjs notices when it does not run on Linux and macOS.
describe.skipIf(process.platform === 'win32')('credential cache on UNIX', () => {
  it('neither waits for a pipe nor takes the file of another user', async () => {
    execFileSync('mkfifo', [file('pipe')])
    expect((await ticketStatus('host@files.quack.test', { environment: environment({ KRB5CCNAME: file('pipe') }) })).reason).toMatch(/is not a file/)
    const { uid } = systemEnvironment()
    const read = async (name: string, owner = uid) => { const e = environment({}, { uid: owner }); return readCaches({ ...await loadConfig(e), cacheName: file(name) }, e) }
    writeFileSync(file('private'), cacheFile(duck, [entry()]), { mode: 0o600 })
    expect(await read('private')).toHaveLength(1)
    await expect(read('private', uid + 1)).rejects.toThrow(/belongs to another user/)
    symlinkSync(file('private'), file('link'))
    await expect(read('link')).rejects.toThrow(/cannot be read/)
    chmodSync(file('private'), 0o644)
    await expect(read('private')).rejects.toThrow(/is accessible to other users/)
  })
})
