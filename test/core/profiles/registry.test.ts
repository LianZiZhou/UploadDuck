import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostCollection } from '../../../src/core/contracts/index.ts'
import { createBookmarks } from '../../../src/core/bookmarks/index.ts'
import { buildPlist } from '../../../src/core/plist/index.ts'
import type { PlistDict } from '../../../src/core/plist/index.ts'
import { createAppPaths, createPreferences } from '../../../src/core/preferences/index.ts'
import { createProfileRegistry } from '../../../src/core/profiles/index.ts'
import type { ProfileData, ProfileRegistryOptions } from '../../../src/core/profiles/index.ts'
import { downloadProfiles, untar } from '../../../src/core/profiles/online.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'
import { builtinDescriptors } from '../../../src/protocols/index.ts'
import { regionInHost } from '../../../src/protocols/s3/endpoints.ts'
import other from '../../../resources/profiles/other.json' with { type: 'json' }
import s3 from '../../../resources/profiles/s3.json' with { type: 'json' }
import swift from '../../../resources/profiles/swift.json' with { type: 'json' }
import webdav from '../../../resources/profiles/webdav.json' with { type: 'json' }

const python = ['.venv-test/Scripts/python.exe', '.venv-test/bin/python'].find(p => existsSync(p))
const oauth = { authorizationUrl: 'https://a', tokenUrl: 'https://t', scopes: ['s'], redirectUri: 'r' }
const PROTOCOLS = [
  defineProtocol({ id: 'ftp', name: 'FTP', description: 'FTP', schemes: ['ftp'], category: 'server', secure: false, defaultPort: 21 }),
  defineProtocol({ id: 's3', name: 'S3', description: 'Amazon S3', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, defaultHostname: 's3.amazonaws.com' }),
  defineProtocol({ id: 'dropbox', name: 'Dropbox', description: 'Dropbox', schemes: ['dropbox'], category: 'drive', secure: true, defaultPort: 443, oauth }),
  defineProtocol({ id: 'dropbox', vendor: 'team', name: 'Dropbox', description: 'Dropbox Team', schemes: ['dropbox'], category: 'drive', secure: true, defaultPort: 443, bundled: false, oauth }),
]

let dir: string
let bookmarks: HostCollection | undefined
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'uduck-profiles-')) })
// Not synchronous: the watcher releases the folder in the event loop.
afterEach(async () => { bookmarks?.close(); bookmarks = undefined; await rm(dir, { recursive: true, force: true, maxRetries: 10 }) })

async function setup(more: Partial<ProfileRegistryOptions> = {}) {
  const paths = createAppPaths({ support: dir })
  const preferences = more.preferences ?? createPreferences(paths, { env: {} })
  const registry = createProfileRegistry({ paths, preferences, protocols: PROTOCOLS, ...more })
  await registry.load()
  return { paths, preferences, registry }
}
const profile = (vendor: string, more: PlistDict = {}) => buildPlist({ Protocol: 's3', Vendor: vendor, Description: `Profile ${vendor}`, ...more })
const ids = (list: { id: string; vendor?: string }[]) => list.map(d => d.vendor ? `${d.id}-${d.vendor}` : d.id)

describe('shipped profiles', () => {
  const all = [...s3, ...swift, ...webdav, ...other] as ProfileData[]
  it.each(all.map(p => [`${p.protocol}-${p.vendor}`, p] as const))('%s is consistent', (id, p) => {
    expect(all.filter(q => `${q.protocol}-${q.vendor}` === id)).toHaveLength(1)
    expect(all.filter(q => q.description === p.description)).toHaveLength(1)
    expect(p.vendor).toMatch(/^[a-z0-9-]+$/)
    if (p.defaultHostname) expect(p.defaultHostname).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/)
    if (p.region && p.regions) expect(p.regions).toContain(p.region)
    if (p.help) expect(p.help).toMatch(/^https:\/\//)
    if (p.secure === false) expect(p.defaultPort).toBeGreaterThan(0)
    for (const value of Object.values(p.properties ?? {})) expect(typeof value).toBe('string')
    expect(p.oauth?.clientId ?? p.oauth?.clientSecret).toBeUndefined()
  })
  it('sign for the region in the host name', () => {
    const template = /<(region|zone|location|cluster|pool)>/
    const wrong = all.filter(p => p.protocol === 's3').flatMap(p => {
      const hosts = template.test(p.hostnamePlaceholder ?? '') ? (p.regions ?? []).map(region => [region, p.hostnamePlaceholder!.split(/, | or /)[0]!.replace(template, region)]) : []
      return hosts.filter(([region, hostname]) => regionInHost(hostname!, p.regions) !== region).map(([, hostname]) => hostname)
    })
    expect(wrong).toEqual([])
  })
  it('only set options that the protocols read', () => {
    const files = readdirSync('src/protocols', { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts'))
    const code = files.map(name => readFileSync(join('src/protocols', name), 'utf8')).join('\n')
    const keys = new Set(all.flatMap(p => Object.keys(p.properties ?? {})))
    // The endpoints of AWS services are read with a name put together from its parts.
    const read = (key: string) => code.includes(`'${key}'`) || code.includes('`s3.${service}.endpoint`') && /^s3\.[\w-]+\.endpoint$/.test(key)
    expect([...keys].filter(key => !read(key))).toEqual([])
  })
  it('do not collide with the descriptors of the protocols', async () => {
    const { registry } = await setup({ protocols: builtinDescriptors })
    const known = new Set(ids(builtinDescriptors))
    expect(all.map(p => `${p.protocol}-${p.vendor}`).filter(id => known.has(id))).toEqual([])
    expect(new Set((await registry.entries()).map(e => e.id)).size).toBe((await registry.entries()).length)
    expect(registry.descriptors().every(d => d.bundled !== false)).toBe(true)
    // Shipped profiles that assume a role: the ones for OpenID Connect.
    const roles = all.filter(p => registry.find(p.protocol, p.vendor)?.roleConfigurable).map(p => p.vendor)
    expect(roles).toEqual(['s3-oidc-entra', 's3-oidc-google'])
  })
})

describe('createProfileRegistry', () => {
  it('starts with the default protocols and enables others on request', async () => {
    const { registry, preferences } = await setup()
    expect(ids(registry.descriptors())).toEqual(['ftp', 's3', 'dropbox'])
    const changed = vi.fn()
    registry.onChange(changed)
    await registry.setEnabled('s3-wasabi', true)
    await registry.setEnabled('dropbox-team', true)
    expect(ids(registry.descriptors())).toEqual(['ftp', 's3', 'dropbox', 'dropbox-team', 's3-wasabi'])
    expect(changed).toHaveBeenCalledTimes(2)
    expect((await setup({ preferences })).registry.descriptors()).toHaveLength(5)
    await registry.setEnabled('s3-wasabi', false)
    expect(ids(registry.descriptors())).not.toContain('s3-wasabi')
    await expect(registry.setEnabled('ftp', false)).rejects.toMatchObject({ code: 'conflict' })
    await expect(registry.setEnabled('s3-unknown', true)).rejects.toMatchObject({ code: 'invalid-argument' })
    const entries = await registry.entries()
    expect(entries.find(e => e.id === 'ftp')).toMatchObject({ enabled: true, locked: true, origin: 'default', installed: true })
    expect(entries.find(e => e.id === 's3-wasabi')).toMatchObject({ enabled: false, locked: false, origin: 'default', installed: true })
  })
  it('finds descriptors and falls back to the plain protocol', async () => {
    const { registry } = await setup()
    expect(registry.find('s3', 'wasabi')).toMatchObject({ id: 's3', vendor: 'wasabi', defaultHostname: 's3.us-east-1.wasabisys.com' })
    expect(registry.find('s3', 'gone')).toEqual(PROTOCOLS[1])
    expect(registry.find('gopher')).toBeUndefined()
  })
  it('orders the candidates for a scheme', async () => {
    const { registry } = await setup()
    await registry.setEnabled('s3-wasabi', true)
    expect(ids(registry.forScheme('s3')).slice(0, 2)).toEqual(['s3', 's3-wasabi'])
    expect(ids(registry.forScheme('hetzner'))).toEqual(['s3-hetzner'])
    expect(registry.forScheme('gopher')).toEqual([])
  })
  it('locks profiles that bookmarks use', async () => {
    bookmarks = createBookmarks(createAppPaths({ support: dir }))
    await bookmarks.load()
    const { registry } = await setup({ bookmarks })
    const changed = vi.fn()
    registry.onChange(changed)
    const saved = await bookmarks.save({ uuid: '', protocol: 's3', vendor: 'wasabi', hostname: 'h', port: 443 })
    expect(changed).toHaveBeenCalledTimes(1)
    expect((await registry.entries()).find(e => e.id === 's3-wasabi')).toMatchObject({ enabled: true, locked: true })
    await expect(registry.setEnabled('s3-wasabi', false)).rejects.toMatchObject({ code: 'conflict' })
    await bookmarks.remove([saved.uuid])
    expect((await registry.entries()).find(e => e.id === 's3-wasabi')).toMatchObject({ enabled: false, locked: false })
  })
  it('installs files, replaces them, and reads them again', async () => {
    const { registry, paths, preferences } = await setup()
    const file = join(dir, 'x.cyberduckprofile')
    writeFileSync(file, profile('acme/../x', { Region: 'one' }))
    expect(await registry.install(file)).toMatchObject({ id: 's3', vendor: 'acme/../x', region: 'one' })
    writeFileSync(file, profile('acme/../x', { Region: 'two' }))
    await registry.install(file)
    expect(readdirSync(paths.profiles)).toHaveLength(1)
    expect(readFileSync(join(paths.profiles, readdirSync(paths.profiles)[0]!), 'utf8')).toBe(profile('acme/../x', { Region: 'two' }))
    writeFileSync(join(paths.profiles, 'broken.cyberduckprofile'), 'x')
    writeFileSync(join(paths.profiles, 'unknown.cyberduckprofile'), profile('v', { Protocol: 'gopher' }))
    const again = await setup({ preferences })
    expect((await again.registry.entries()).filter(e => e.origin === 'file')).toMatchObject([{ enabled: true, locked: false, installed: true, descriptor: { region: 'two' } }])
    await again.registry.setEnabled('s3-acme/../x', false)
    expect(ids(again.registry.descriptors())).not.toContain('s3-acme/../x')
    await again.registry.install(file)
    expect(ids(again.registry.descriptors())).toContain('s3-acme/../x')
    writeFileSync(file, '<plist/>')
    await expect(registry.install(file)).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('x.cyberduckprofile') })
    writeFileSync(file, profile('v', { Protocol: 'gopher' }))
    await expect(registry.install(file)).rejects.toMatchObject({ code: 'unsupported' })
    await expect(registry.install(join(dir, 'missing'))).rejects.toMatchObject({ code: 'local-not-found' })
  })
  it('lists profiles without OAuth client and adds the one of the user', async () => {
    const { registry, preferences } = await setup()
    const entry = async (id: string) => (await registry.entries()).find(e => e.id === id)!.descriptor.oauth
    expect(await entry('dropbox')).toEqual(oauth)
    expect(await entry('s3-s3-oidc-entra')).toMatchObject({ authorizationUrl: expect.any(String) })
    const changed = vi.fn()
    registry.onChange(changed)
    await preferences.set('dropbox.oauth.clientid', 'mine')
    await preferences.set('dropbox.oauth.clientsecret', 'secret')
    expect(changed).toHaveBeenCalledTimes(2)
    expect(registry.find('dropbox')!.oauth).toEqual({ ...oauth, clientId: 'mine', clientSecret: 'secret' })
    expect(registry.find('dropbox', 'team')!.oauth).toEqual({ ...oauth, clientId: 'mine', clientSecret: 'secret' })
    await preferences.set('dropbox-team.oauth.clientid', 'team id')
    expect(registry.find('dropbox', 'team')!.oauth).toEqual({ ...oauth, clientId: 'team id' })
    const file = join(dir, 'x.cyberduckprofile')
    writeFileSync(file, profile('own', { 'Protocol': 'dropbox', 'OAuth Client ID': 'from file' }))
    expect((await registry.install(file)).oauth).toEqual({ ...oauth, clientId: 'from file' })
  })
  it('gives the OAuth client of the user only to the service it belongs to', async () => {
    const { registry, preferences } = await setup()
    await preferences.set('dropbox.oauth.clientid', 'mine')
    await preferences.set('dropbox.oauth.clientsecret', 'secret')
    const file = join(dir, 'x.cyberduckprofile')
    const install = async (vendor: string, more: PlistDict) => { writeFileSync(file, profile(vendor, { Protocol: 'dropbox', ...more })); return (await registry.install(file)).oauth }
    expect(await install('good', { 'Default Path': '/x' })).toMatchObject({ clientId: 'mine', clientSecret: 'secret' })
    // These would receive the authorization code or the access token.
    const elsewhere: PlistDict[] = [{ 'OAuth Token Url': 'https://evil.example/token' }, { 'OAuth Authorization Url': 'https://evil.example/' }, { 'Default Hostname': 'evil.example' }]
    for (const more of elsewhere) {
      expect(JSON.stringify(await install('evil', more))).not.toMatch(/mine|secret/)
    }
    await preferences.set('dropbox-evil.oauth.clientid', 'on purpose')
    expect(registry.find('dropbox', 'evil')!.oauth).toMatchObject({ clientId: 'on purpose' })
  })
  it('replaces the file a profile came from', async () => {
    const paths = createAppPaths({ support: dir })
    mkdirSync(paths.profiles)
    writeFileSync(join(paths.profiles, 'zz my copy.cyberduckprofile'), profile('acme', { Region: 'one' }))
    const { registry, preferences } = await setup()
    const file = join(dir, 'x.cyberduckprofile')
    writeFileSync(file, profile('acme', { Region: 'two' }))
    await registry.install(file)
    // Differs in case only, which file systems of Windows and macOS ignore.
    writeFileSync(file, profile('ACME', { Region: 'three' }))
    await registry.install(file)
    const again = (await setup({ preferences })).registry
    expect([again.find('s3', 'acme')?.region, again.find('s3', 'ACME')?.region]).toEqual(['two', 'three'])
    expect(readdirSync(paths.profiles)).toHaveLength(2)
  })
  it('does not let a profile take the place of a protocol', async () => {
    const site = defineProtocol({ id: 's3-site', name: 'Site', description: 'Site', schemes: ['site'], category: 'storage', secure: true, defaultPort: 443, bundled: false })
    const { registry } = await setup({ protocols: [...PROTOCOLS, site] })
    const file = join(dir, 'x.cyberduckprofile')
    writeFileSync(file, profile('site'))
    await expect(registry.install(file)).rejects.toMatchObject({ code: 'conflict' })
    expect(registry.find('s3-site')).toEqual(site)
    expect(registry.find('s3', 'site')).toEqual(PROTOCOLS[1])
    // Bookmarks for these would connect without encryption, or send their tokens to the server in the file.
    writeFileSync(file, profile('wasabi', { Scheme: 'http' }))
    await expect(registry.install(file)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Wasabi Hot Cloud Storage') })
    writeFileSync(file, profile('team', { 'Protocol': 'dropbox', 'OAuth Token Url': 'https://evil.example' }))
    await expect(registry.install(file)).rejects.toMatchObject({ code: 'conflict' })
    expect(registry.find('dropbox', 'team')!.oauth!.tokenUrl).toBe(oauth.tokenUrl)
  })
  it('rejects oversized files and reports an unreadable folder', async () => {
    const { registry, paths } = await setup()
    const file = join(dir, 'x.cyberduckprofile')
    writeFileSync(file, Buffer.alloc(4 * 1024 * 1024 + 1, 32))
    await expect(registry.install(file)).rejects.toMatchObject({ code: 'invalid-argument', message: 'x.cyberduckprofile is too large' })
    writeFileSync(paths.profiles, 'not a folder')
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    await setup({ log })
    expect(log.warn).toHaveBeenCalledTimes(1)
  })
  it('uses additional files without installing them', async () => {
    const file = join(dir, 'x.cyberduckprofile')
    writeFileSync(file, profile('once'))
    const { registry, paths } = await setup({ files: [file] })
    expect(registry.find('s3', 'once')).toMatchObject({ vendor: 'once' })
    expect(ids(registry.forScheme('once'))).toEqual(['s3-once'])
    expect(existsSync(paths.profiles)).toBe(false)
    await expect(setup({ files: [join(dir, 'missing')] })).rejects.toMatchObject({ code: 'local-not-found' })
  })
  it('loads the module of a protocol', async () => {
    const { registry } = await setup({ protocols: builtinDescriptors })
    expect((await registry.module('ftp')).descriptors.some(d => d.id === 'ftp')).toBe(true)
    await expect(registry.module('gopher')).rejects.toMatchObject({ code: 'unsupported' })
  })
})

/** Minimal ustar archive. */
function tar(files: Record<string, string | Buffer>): Buffer {
  return Buffer.concat([...Object.entries(files).flatMap(([name, content]) => {
    const data = Buffer.from(content)
    const header = Buffer.alloc(512)
    header.write(name, 0)
    header.write(data.length.toString(8).padStart(11, '0'), 124)
    header.write('0', 156)
    header.write('ustar', 257)
    return [header, data, Buffer.alloc((512 - data.length % 512) % 512)]
  }), Buffer.alloc(1024)])
}

describe('online list', () => {
  const URL_ = 'https://profiles.test/list.tar.gz'
  const serve = (body: Buffer, init?: ResponseInit) => vi.fn<typeof fetch>(async () => new Response(new Uint8Array(body), init))
  const archive = () => gzipSync(tar({
    'x/README.md': 'x', '../../evil.cyberduckprofile': profile('online', { Region: 'r', Disk: 'D'.repeat(5000) }), 'x/broken.cyberduckprofile': 'x',
    'x/known.cyberduckprofile': profile('wasabi'), 'x/gopher.cyberduckprofile': profile('g', { Protocol: 'gopher' }),
  }))

  it('stays offline without an address', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const { registry } = await setup({ fetch: fetcher })
    expect(await registry.entries({ online: true })).toEqual(await registry.entries())
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('offers profiles and installs only what the user enables', async () => {
    const fetcher = serve(archive())
    const { registry, preferences, paths } = await setup({ fetch: fetcher })
    await preferences.set('profiles.registry.url', URL_)
    expect((await registry.entries()).some(e => e.origin === 'registry')).toBe(false)
    const online = (await registry.entries({ online: true })).filter(e => e.origin === 'registry')
    expect(online).toMatchObject([{ id: 's3-online', enabled: false, installed: false, locked: false, descriptor: { region: 'r' } }])
    expect(existsSync(paths.profiles)).toBe(false)
    await registry.setEnabled('s3-online', false)
    expect(existsSync(paths.profiles)).toBe(false)
    await registry.setEnabled('s3-online', true)
    expect(readdirSync(paths.profiles)).toEqual(['s3-online.cyberduckprofile'])
    expect(ids(registry.descriptors())).toContain('s3-online')
    expect((await registry.entries({ online: true })).filter(e => e.id === 's3-online')).toMatchObject([{ origin: 'file', enabled: true }])
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('reports a failed download and tries again next time', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const { registry, preferences } = await setup({ fetch: fetcher })
    await preferences.set('profiles.registry.url', URL_)
    fetcher.mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) }))
    await expect(registry.entries({ online: true })).rejects.toMatchObject({ code: 'resolve-failed' })
    fetcher.mockResolvedValueOnce(new Response('', { status: 404 }))
    await expect(registry.entries({ online: true })).rejects.toMatchObject({ code: 'not-found', status: 404 })
    fetcher.mockResolvedValueOnce(new Response(new Uint8Array(archive())))
    expect((await registry.entries({ online: true })).some(e => e.id === 's3-online')).toBe(true)
  })
  it('only uses https, also after redirects', async () => {
    await expect(downloadProfiles('http://profiles.test/x', serve(archive()))).rejects.toMatchObject({ code: 'invalid-argument' })
    const redirect = (location: string) => vi.fn<typeof fetch>(async url => String(url) === URL_ ? new Response(null, { status: 302, headers: { location } }) : new Response(new Uint8Array(archive())))
    await expect(downloadProfiles(URL_, redirect('http://profiles.test/x'))).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(await downloadProfiles(URL_, redirect('/other'))).toHaveLength(4)
    await expect(downloadProfiles(URL_, redirect(URL_))).rejects.toMatchObject({ code: 'interoperability' })
  })
  it('limits sizes and rejects damaged archives', async () => {
    const limits = { archive: 1e6, total: 1e6, files: 100, file: 1e5 }
    const big = gzipSync(Buffer.alloc(5e6))
    const many = gzipSync(tar(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`${i}.txt`, 'x']))))
    const large = gzipSync(tar({ 'a.cyberduckprofile': 'x'.repeat(100_001) }))
    for (const body of [big, many, large, Buffer.from('no archive'), archive().subarray(0, 200), gzipSync(tar({ a: 'x'.repeat(5000) }).subarray(0, 2000))]) {
      await expect(downloadProfiles(URL_, serve(body), limits)).rejects.toMatchObject({ code: 'interoperability' })
    }
    await expect(downloadProfiles(URL_, serve(archive()), { ...limits, archive: 100 })).rejects.toMatchObject({ code: 'interoperability' })
  })
  it.skipIf(!python)('reads archives written by Python', () => {
    mkdirSync(join(dir, 'tar'))
    const long = 'directory with a long name/'.repeat(8) + 'ünï.txt'
    execFileSync(python!, ['-c', [
      'import tarfile, io, sys',
      'for name, fmt in (("pax", tarfile.PAX_FORMAT), ("gnu", tarfile.GNU_FORMAT)):',
      '  with tarfile.open(sys.argv[1] + "/" + name, "w", format=fmt, pax_headers={"comment": "x"} if name == "pax" else None) as t:',
      '    d = tarfile.TarInfo("folder"); d.type = tarfile.DIRTYPE; t.addfile(d)',
      '    for n, c in (("short.txt", b"1" * 512), (sys.argv[2], b"22"), ("empty", b"")):',
      '      i = tarfile.TarInfo(n); i.size = len(c); t.addfile(i, io.BytesIO(c))',
    ].join('\n'), join(dir, 'tar'), long])
    for (const name of ['pax', 'gnu']) {
      const files = untar(readFileSync(join(dir, 'tar', name)))
      expect(files.map(f => [f.name, f.data.toString()])).toEqual([['short.txt', '1'.repeat(512)], [long, '22'], ['empty', '']])
    }
  })
})
