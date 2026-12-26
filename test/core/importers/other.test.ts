import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildPlist, type PlistValue } from '../../../src/core/plist/index.ts'
import { fakeMachine } from './support.ts'

const SUPPORT = 'home/Library/Application Support'

describe('Cyberduck', () => {
  const duck = (extra: Record<string, PlistValue>) => buildPlist({ Protocol: 'sftp', Provider: 'iterate GmbH', Hostname: 'sftp.example.com', Port: '22', Username: 'jane', ...extra })
  const profile = (Protocol: string, Vendor: string) => buildPlist({ Protocol, Vendor, Description: `${Vendor} storage`, 'Default Hostname': 'storage.example.com' })

  it('imports bookmarks with their ids and the profiles they use', async () => {
    const machine = await fakeMachine()
    const base = 'AppData/Roaming/Cyberduck'
    await machine.file(`${base}/Bookmarks/a.duck`, duck({ UUID: '11111111-2222-4333-8444-555555555555', Nickname: 'Shell', Labels: ['Work'] }))
    await machine.file(`${base}/Bookmarks/b.duck`, duck({ Protocol: 's3', Provider: 'examplestore', Hostname: 'storage.example.com', Port: '443' }))
    await machine.file(`${base}/Bookmarks/broken.duck`, '<plist><dict>')
    const wanted = await machine.file(`${base}/Profiles/one.cyberduckprofile`, profile('s3', 'examplestore'))
    await machine.file(`${base}/Profiles/two.cyberduckprofile`, profile('s3', 'examplestore'))
    await machine.file(`${base}/Profiles/unused.cyberduckprofile`, profile('s3', 'other'))
    await machine.file(`${base}/Profiles/bad.cyberduckprofile`, 'x')
    const importer = machine.importer('cyberduck')
    const sites = await importer.read()
    expect(sites).toMatchObject([
      { host: { uuid: '11111111-2222-4333-8444-555555555555', protocol: 'sftp', nickname: 'Shell', labels: ['Work'], username: 'jane' } },
      { host: { uuid: expect.stringMatching(/^[0-9a-f-]{36}$/), protocol: 's3', vendor: 'examplestore' } },
    ])
    expect((await importer.read()).map(s => s.host.uuid)).toEqual(sites.map(s => s.host.uuid))
    expect(await importer.profiles!()).toEqual([wanted])
    expect(await importer.profiles!(join(machine.root, base))).toEqual([wanted])
    expect(await importer.profiles!(join(machine.root, base, 'Bookmarks', 'a.duck'))).toEqual([])
  })
  it('reports a folder without any readable bookmark', async () => {
    const machine = await fakeMachine()
    await machine.file(`${SUPPORT}/Cyberduck/Bookmarks/broken.duck`, 'nothing')
    await expect(machine.importer('cyberduck').read()).rejects.toMatchObject({ code: 'interoperability', message: expect.stringContaining('Cannot import bookmarks of Cyberduck: ') })
  })
})

describe('OpenSSH', () => {
  const config = (root: string) => ['# comment', `Include "${root.replaceAll('\\', '/')}/extra"`, 'Host web myalias', '  HostName %h.example.com', '  User jane', `  IdentityFile ${root}/id_web`, 'Host web', '  Port 2222', 'Host *.internal !bad', '  User nobody', 'Host *', '  User fallback', '  Port 2200'].join('\n')
  it('uses aliases for the default file', async () => {
    const machine = await fakeMachine()
    await machine.file('extra', 'Host included\n  HostName 192.0.2.7\n')
    await machine.file('home/.ssh/config', config(machine.root))
    const sites = await machine.importer('openssh').read()
    expect(sites.map(s => [s.host.hostname, s.host.port, s.host.username])).toEqual([['included', 2200, 'fallback'], ['web', 2222, 'jane'], ['myalias', 2200, 'jane']])
    expect(sites[1]!.host.identityFile).toContain('id_web')
  })
  it('uses real host names for other files', async () => {
    const machine = await fakeMachine()
    await machine.file('extra', 'Host included\n  HostName 192.0.2.7\n')
    const path = await machine.file('copy_of_config', config(machine.root))
    expect((await machine.importer('openssh').read(path)).map(s => [s.host.nickname, s.host.hostname])).toEqual([['included', '192.0.2.7'], ['web', 'web.example.com'], ['myalias', 'myalias.example.com']])
    await expect(machine.importer('openssh').read(join(machine.root, 'missing'))).rejects.toMatchObject({ code: 'local-not-found' })
  })
})

describe('CrossFTP', () => {
  it('reads sites, folders and numeric protocols', async () => {
    const machine = await fakeMachine()
    await machine.file('home/.crossftp/sites.xml', `<?xml version="1.0"?><sites><folder name="Work">
      <site name="One" hName="ftp.example.com" port="21" un="jane" pw="0a1b2c" path="/www" ptcl="4" wURL="http://www.example.com" comm="note"/>
      <site name="Two" hName="ssh.example.com" port="22" ptcl="5"/></folder>
      <site name="Bucket" hName="s3.amazonaws.com" ptcl="9" un="AKIA"/></sites>`)
    const sites = await machine.importer('crossftp').read()
    expect(sites.map(s => s.host)).toMatchObject([
      { protocol: 'ftps', hostname: 'ftp.example.com', username: 'jane', nickname: 'One', labels: ['Work'], defaultPath: '/www', webUrl: 'http://www.example.com', comment: 'note' },
      { protocol: 'sftp', hostname: 'ssh.example.com', labels: ['Work'] }, { protocol: 's3', port: 443, username: 'AKIA' },
    ])
    expect(sites.every(s => s.password === undefined)).toBe(true)
  })
})

describe('FireFTP', () => {
  // Literal without quoted names, as shown in a published description of the export.
  const entry = (values: string) => `{account:"My Server", host:"ftp.example.com", port:"21", login:"jane", password:"pa\\"ss", anonymous:false, security:"", pasvmode:true, ipmode:false, treesync:false, localdir:"C:\\\\www", remotedir:"\\\\www", webhost:"http://www.example.com", prefix:"", downloadcasemode:0, encoding:"UTF-8", notes:"", timezone:-2, folder:"Clients", privatekey:""${values}}`
  it('reads the literal format from a browser profile', async () => {
    const machine = await fakeMachine()
    await machine.file('AppData/Roaming/Mozilla/Firefox/Profiles/ab12.default/fireFTPsites.dat', `[${entry('')}, ${entry(', security:"authtls", pasvmode:false')}, ${entry(', security:"sftp", port:22, privatekey:"/k"')}]`)
    const sites = await machine.importer('fireftp').read()
    // Minutes between the server and the user, wherever that is: no time zone of the server.
    expect(sites.every(s => s.host.timezone === undefined)).toBe(true)
    expect(sites[0]).toMatchObject({ password: 'pa"ss', host: { protocol: 'ftp', username: 'jane', nickname: 'My Server', labels: ['Clients'], defaultPath: '/www', downloadFolder: 'C:\\www', webUrl: 'http://www.example.com', ftpConnectMode: 'passive' } })
    expect(sites[1]!.host).toMatchObject({ protocol: 'ftps', ftpConnectMode: 'active' })
    expect(sites[2]!.host).toMatchObject({ protocol: 'sftp', port: 22, identityFile: '/k' })
  })
  it('ignores passwords of a protected export', async () => {
    const machine = await fakeMachine()
    const path = await machine.file('export.dat', `[{account:"x", passcheck:"abc", password:"def"}, ${entry('')}]`)
    const sites = await machine.importer('fireftp').read(path)
    expect(sites).toHaveLength(1)
    expect(sites[0]!.password).toBeUndefined()
  })
  it('does not quote a damaged file in the error', async () => {
    const machine = await fakeMachine()
    const path = await machine.file('export.dat', '[{account:"x", password:"topsecret" oops}]')
    const error = await machine.importer('fireftp').read(path).catch((e: unknown) => e) as Error
    expect(error.message).toMatch(/^Cannot import bookmarks of FireFTP: Unexpected content at character \d+$/)
    expect(`${error.message}${String(error.cause)}`).not.toContain('topsecret')
  })
  it('is absent without a site list', async () => {
    const machine = await fakeMachine()
    await machine.file('AppData/Roaming/Mozilla/Firefox/Profiles/ab12.default/prefs.js', '')
    expect(await machine.importer('fireftp').locate()).toBeUndefined()
    await expect(machine.importer('fireftp').read()).rejects.toMatchObject({ code: 'local-not-found', message: 'No bookmarks of FireFTP were found on this computer' })
  })
})

describe('ExpanDrive', () => {
  it('recognises Amazon S3 by its host name in every partition, but not other servers of Amazon', async () => {
    const machine = await fakeMachine()
    const s3 = ['s3.amazonaws.com', 's3-eu-west-1.amazonaws.com', 'bucket.s3.eu-west-1.amazonaws.com', 's3.cn-north-1.amazonaws.com.cn', 's3.eusc-de-east-1.amazonaws.eu', 's3.dualstack.us-east-1.amazonaws.com']
    const others = ['ec2-192-0-2-1.compute-1.amazonaws.com', 'ec2-192-0-2-1.cn-north-1.compute.amazonaws.com.cn', 's3.amazonaws.com.example.net', 's3.amazonaws.example']
    const path = await machine.file('favorites.js', JSON.stringify([...s3, ...others].map(server => ({ server }))))
    expect((await machine.importer('expandrive').read(path)).map(s => [s.host.hostname, s.host.protocol])).toEqual([...s3.map(h => [h, 's3']), ...others.map(h => [h, 'ftp'])])
  })
  it('reads the newest list', async () => {
    const machine = await fakeMachine()
    await machine.file(`${SUPPORT}/ExpanDrive/favorites.js`, '[{"server":"old.example.com","type":"sftp"}]')
    await machine.file(`${SUPPORT}/ExpanDrive/expandrive6.favorites.js`, JSON.stringify([
      { type: 'sftp', server: 'ssh.example.com', port: 22, username: 'jane', remotePath: '/srv', nickname: 'Shell', password: 'never' },
      { type: 's3', server: 's3.amazonaws.com', username: 'AKIA', nickname: 'Bucket' }, { type: 'webdav', server: 'https://dav.example.com/remote' }, { type: 'dropbox', username: 'me@example.com' }, { type: 'unknown' },
    ]))
    const sites = await machine.importer('expandrive').read()
    expect(sites.map(s => s.host)).toMatchObject([
      { protocol: 'sftp', hostname: 'ssh.example.com', username: 'jane', defaultPath: '/srv', nickname: 'Shell' }, { protocol: 's3', nickname: 'Bucket' },
      { protocol: 'davs', hostname: 'dav.example.com', port: 443, defaultPath: '/remote' }, { protocol: 'dropbox', username: 'me@example.com' },
    ])
    expect(sites.every(s => s.password === undefined)).toBe(true)
  })
})

describe('Transmit', () => {
  it('reads the metadata of version 5', async () => {
    const machine = await fakeMachine()
    const favorite = (values: Record<string, PlistValue>) => buildPlist(Object.fromEntries(Object.entries(values).map(([k, v]) => [`com_panic_transmit_${k}`, v])))
    await machine.file(`${SUPPORT}/Transmit/Metadata/A.favoriteMetadata`, favorite({ nickname: 'Shell', server: 'ssh.example.com', port: 2222, protocol: 'SFTP', username: 'jane', remotePath: '/srv' }))
    await machine.file(`${SUPPORT}/Transmit/Metadata/B.favoriteMetadata`, favorite({ nickname: 'Cloud', server: 's3.amazonaws.com', port: 443, protocol: 'S3', username: 'AKIA' }))
    await machine.file(`${SUPPORT}/Transmit/Favorites/Favorites.xml`, '<database/>')
    expect((await machine.importer('transmit').read()).map(s => s.host)).toMatchObject([
      { protocol: 'sftp', hostname: 'ssh.example.com', port: 2222, nickname: 'Shell', username: 'jane', defaultPath: '/srv' }, { protocol: 's3', nickname: 'Cloud' },
    ])
  })
  it('reads the Core Data store of version 4 without its history', async () => {
    const machine = await fakeMachine()
    const object = (type: string, id: string, attributes: Record<string, string>, parent?: string) => `<object type="${type}" id="${id}">${Object.entries(attributes).map(([k, v]) => `<attribute name="${k}" type="string">${v}</attribute>`).join('')}${parent ? `<relationship name="collection" type="1/1" destination="COLLECTION" idrefs="${parent}"></relationship>` : ''}</object>`
    await machine.file(`${SUPPORT}/Transmit/Favorites/Favorites.xml`, `<?xml version="1.0"?><!DOCTYPE database SYSTEM "file:///System/Library/DTDs/CoreData.dtd"><database><databaseInfo><version>134481920</version></databaseInfo>
      ${object('COLLECTION', 'z1', { name: 'Clients' })}${object('COLLECTION', 'z2', { name: 'History' })}
      ${object('FAVORITE', 'z3', { nickname: 'FTP', server: 'ftp.example.com', port: '21', protocol: 'FTPTLS', username: 'jane', initialremotepath: '/www' }, 'z1')}
      ${object('FAVORITE', 'z4', { server: 'recent.example.com', protocol: 'FTP' }, 'z2')}${object('FAVORITE', 'z5', { server: 'dav.example.com', protocol: 'WebDAVS' })}</database>`)
    expect((await machine.importer('transmit').read()).map(s => s.host)).toMatchObject([
      { protocol: 'ftps', hostname: 'ftp.example.com', nickname: 'FTP', labels: ['Clients'], defaultPath: '/www' }, { protocol: 'davs', hostname: 'dav.example.com', port: 443 },
    ])
  })
})

describe('Transmit 4', () => {
  it('reads the structure of a real store', async () => {
    // Collections name their members; the history has a type of its own and a localised name. See github.com/deanishe/alfred-transmit (MIT).
    const machine = await fakeMachine()
    const object = (type: string, id: string, attributes: Record<string, string>, favorites = '') => `<object type="${type}" id="${id}">${Object.entries(attributes).map(([k, v]) => `<attribute name="${k}" type="string">${v}</attribute>`).join('')}${favorites && `<relationship name="favorites" type="0/0" destination="FAVORITE" idrefs="${favorites}"></relationship>`}</object>`
    await machine.file(`${SUPPORT}/Transmit/Favorites/Favorites.xml`, `<?xml version="1.0" standalone="yes"?><!DOCTYPE database SYSTEM "file:///System/Library/DTDs/CoreData.dtd"><database>
      ${object('HISTORYCOLLECTION', 'z101', { name: 'Verlauf' }, 'z104 z105')}${object('COLLECTION', 'z102', { name: 'Clients' }, 'z103')}
      ${object('FAVORITE', 'z103', { nickname: 'Shell', server: 'ssh.example.com', port: '22', protocol: 'SFTP', uuidstring: 'A' })}
      ${object('FAVORITE', 'z104', { nickname: 'x', server: 'recent1.example.com', port: '21', protocol: 'FTP' })}${object('FAVORITE', 'z105', { server: 'recent2.example.com', port: '21', protocol: 'FTP' })}</database>`)
    expect((await machine.importer('transmit').read()).map(s => [s.host.hostname, s.host.nickname, s.host.labels])).toEqual([['ssh.example.com', 'Shell', ['Clients']]])
  })
})

describe('property lists of other macOS applications', () => {
  it.each<[string, string, PlistValue, object[]]>([
    ['fetch', 'home/Library/Preferences/com.fetchsoftworks.Fetch.Shortcuts.plist',
      { 'Shortcuts v2': { Shortcuts: [{ Name: 'Folder', Shortcuts: [{ Name: 'One', Protocol: 'SFTP', Hostname: 'ssh.example.com', Username: 'jane', 'Initial Folder': '/srv' }] }, { Name: 'Two', Location: { Protocol: 'FTP with TLS/SSL', Hostname: 'ftp.example.com' } }] } },
      [{ protocol: 'sftp', hostname: 'ssh.example.com', nickname: 'One', labels: ['Folder'], defaultPath: '/srv' }, { protocol: 'ftps', hostname: 'ftp.example.com', nickname: 'Two' }]],
    ['flow', `${SUPPORT}/Flow/Bookmarks.plist`,
      [{ Name: 'Group', BookmarkItems: [{ Name: 'DAV', Server: 'dav.example.com', Protocol: 'WebDAV (HTTPS)', Username: 'jane' }] }, { Name: 'Plain', Server: 'ftp.example.com', Port: 2121 }],
      [{ protocol: 'davs', nickname: 'DAV', labels: ['Group'], username: 'jane' }, { protocol: 'ftp', port: 2121, nickname: 'Plain' }]],
    ['interarchy', `${SUPPORT}/Interarchy/Bookmarks.plist`,
      [{ Title: 'Church', Children: [{ Title: 'List', URL: 'ftp://jane@ftp.example.com:2121/public_html' }] }, { Title: 'Bonjour', Children: [{ Title: 'x', URL: 'ftp://local.example.com/' }] }, { Title: 'Web', URL: 'http://www.example.com/' }],
      [{ protocol: 'ftp', hostname: 'ftp.example.com', port: 2121, username: 'jane', nickname: 'List', labels: ['Church'], defaultPath: '/public_html' }]],
    ['cloudmounter', 'home/Library/Preferences/com.eltima.cloudmounter.plist',
      { SUEnableAutomaticChecks: true, Mounts: [{ name: 'Files', type: 'sftp', host: 'ssh.example.com', port: '22', login: 'jane' }, { name: 'S3', type: 'Amazon S3', accessKey: 'AKIA' }] },
      [{ protocol: 'sftp', username: 'jane', nickname: 'Files', labels: undefined }, { protocol: 's3', username: 'AKIA', hostname: 's3.amazonaws.com', nickname: 'S3' }]],
  ])('reads %s', async (id, path, content, expected) => {
    const machine = await fakeMachine()
    const file = await machine.file(path, buildPlist(content))
    expect(await machine.importer(id).locate()).toBe(file)
    const hosts = (await machine.importer(id).read()).map(s => ({ labels: undefined, ...s.host }))
    expect(hosts).toHaveLength(expected.length)
    expect(hosts).toMatchObject(expected)
  })
  it('reads keyed archives, also embedded and cyclic ones', async () => {
    const uid = (n: number): PlistValue => ({ 'CF$UID': n })
    const archive: PlistValue = { $version: 100000, $archiver: 'NSKeyedArchiver', $top: { root: uid(1) }, $objects: ['$null', { 'NS.objects': [uid(2)] }, { host: uid(3), name: uid(4), port: 22, owner: uid(1), none: uid(0) }, 'ssh.example.com', { 'NS.string': 'Shell' }] }
    const machine = await fakeMachine()
    const path = await machine.file('a.plist', buildPlist(archive))
    expect((await machine.importer('flow').read(path)).map(s => s.host)).toMatchObject([{ protocol: 'sftp', hostname: 'ssh.example.com', nickname: 'Shell' }])
  })
  it('rejects damaged files', async () => {
    const machine = await fakeMachine()
    for (const id of ['fetch', 'flow', 'interarchy', 'cloudmounter', 'transmit']) {
      await expect(machine.importer(id).read(await machine.file('a.plist', 'bplist00garbage'))).rejects.toMatchObject({ code: 'interoperability', message: expect.stringMatching(/^Cannot import bookmarks of /) })
    }
  })
})
