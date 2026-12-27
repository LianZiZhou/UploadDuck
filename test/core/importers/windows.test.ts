import { describe, expect, it } from 'vitest'
import { fakeMachine, lines } from './support.ts'
import { hideWinscp } from './vectors.ts'

const HKCU = 'HKEY_CURRENT_USER\\Software'

describe('FileZilla', () => {
  const server = (body: string) => `<Server>${body}</Server>`
  const document = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<FileZilla3 version="3.66.4" platform="windows"><Servers>${body}</Servers></FileZilla3>`
  const read = async (body: string) => {
    const machine = await fakeMachine()
    const path = await machine.file('AppData/Roaming/FileZilla/sitemanager.xml', document(body))
    const importer = machine.importer('filezilla')
    expect(await importer.locate()).toBe(path)
    return await importer.read()
  }

  it('imports folders, credentials and options', async () => {
    const sites = await read(`
      ${server(`<Host>ftp.example.com</Host><Port>2121</Port><Protocol>4</Protocol><Type>0</Type><User>jane</User><Pass encoding="base64">${Buffer.from('p&ä<ss').toString('base64')}</Pass>
        <Logontype>1</Logontype><TimezoneOffset>-120</TimezoneOffset><PasvMode>MODE_ACTIVE</PasvMode><MaximumMultipleConnections>1</MaximumMultipleConnections>
        <EncodingType>Custom</EncodingType><CustomEncoding>ISO-8859-15</CustomEncoding><BypassProxy>0</BypassProxy><Name>Web &amp; Co</Name><Comments>Line 1\nLine 2</Comments>
        <LocalDir>C:\\www</LocalDir><RemoteDir>1 0 4 home 7 my site</RemoteDir><SyncBrowsing>0</SyncBrowsing>`)}
      <Folder expanded="1">Customers&#xA;
        <Folder expanded="0">North
          ${server('<Host>sftp.example.com</Host><Port>22</Port><Protocol>1</Protocol><User>bob</User><Keyfile>C:\\keys\\bob.ppk</Keyfile><Logontype>5</Logontype><Name>Key login</Name>')}
        </Folder>
      </Folder>`)
    expect(sites.map(s => s.password)).toEqual(['p&ä<ss', undefined])
    expect(sites[0]!.host).toMatchObject({
      protocol: 'ftps', hostname: 'ftp.example.com', port: 2121, username: 'jane', nickname: 'Web & Co', comment: 'Line 1\nLine 2', defaultPath: '/home/my site',
      downloadFolder: 'C:\\www', ftpConnectMode: 'active', encoding: 'ISO-8859-15', timezone: 'Etc/GMT-2', transferMode: 'browser',
    })
    expect(sites[1]!.host).toMatchObject({ protocol: 'sftp', username: 'bob', identityFile: 'C:\\keys\\bob.ppk', labels: ['Customers', 'North'] })
    expect(JSON.stringify(sites.map(s => s.host))).not.toContain('p&ä<ss')
  })

  it('maps every protocol and leaves out those without counterpart', async () => {
    const sites = await read(Array.from({ length: 25 }, (_, i) => server(`<Host>h${i}.example.com</Host><Protocol>${i}</Protocol><User>u</User>`)).join(''))
    expect(Object.fromEntries(sites.map(({ host }) => [host.hostname.replace(/^h(\d+)\..*/, '$1'), `${host.protocol}:${host.port}`]))).toEqual({
      0: 'ftp:21', 1: 'sftp:22', 3: 'ftps:990', 4: 'ftps:21', 6: 'ftp:21', 7: 's3:443', 9: 'davs:443', 11: 'azure:443', 12: 'swift:443', 13: 'googlestorage:443',
      14: 'googledrive:443', 15: 'dropbox:443', 16: 'onedrive:443', 17: 'b2:443', 18: 'box:443', 19: 'dav:80', 20: 'swift:443', 22: 's3:443', 23: 'googlestorage:443', 24: 's3:443',
    })
  })

  it('handles anonymous logins, old plain passwords and the master password', async () => {
    const sites = await read(server('<Host>a</Host><Protocol>0</Protocol><Logontype>0</Logontype><User>anonymous</User>')
      + server('<Host>b</Host><Protocol>0</Protocol><Logontype>1</Logontype><User>u</User><Pass>old</Pass>')
      + server('<Host>c</Host><Protocol>0</Protocol><Logontype>1</Logontype><User>u</User><Pass encoding="crypt" pubkey="abc">AAAA</Pass>')
      + server('<Host></Host><Protocol>0</Protocol>'))
    expect(sites.map(({ host, password }) => [host.hostname, host.anonymous, host.username, password])).toEqual([
      ['a', true, undefined, undefined], ['b', undefined, 'u', 'old'], ['c', undefined, 'u', undefined],
    ])
  })

  it('reads remote folders of all systems', async () => {
    const { parseRemoteDir } = await import('../../../src/core/importers/filezilla.ts')
    expect(parseRemoteDir('1 0')).toBe('/')
    expect(parseRemoteDir('1 0 3 var 3 www')).toBe('/var/www')
    expect(parseRemoteDir('1 0 2 😀 1 a')).toBe('/😀/a') // UTF-16 length
    expect(parseRemoteDir('1 0 1 😀 1 a')).toBe('/😀/a') // character length
    for (const text of ['', 'x', '1', '1 0 9 short', '1 0 4 homes', '1 5 ab']) expect(parseRemoteDir(text)).toBeUndefined()
  })

  it.each([['no XML', 'garbage \0\u0001'], ['an empty file', ''], ['another document', '<html/>']])('rejects %s with a readable message', async (_, content) => {
    const machine = await fakeMachine()
    await machine.file('home/.config/filezilla/sitemanager.xml', content)
    await expect(machine.importer('filezilla').read()).rejects.toMatchObject({ name: 'BackendError', code: 'interoperability', message: expect.stringMatching(/^Cannot import bookmarks of FileZilla: The file is not /) })
  })
})

describe('WinSCP', () => {
  const secret = hideWinscp([0xff, 0, Buffer.byteLength('janesftp.example.comgeheim'), 2, 'zz', 'janesftp.example.comgeheim'])
  const ini = (security = '') => lines(
    '[Configuration\\Security]', security, '[Sessions\\Default%20Settings]', 'HostName=ignored',
    '[Sessions\\Work/My%20Site]', 'HostName=sftp.example.com', 'UserName=jane', `Password=${secret}`, 'PublicKeyFile=C:%5Ckeys%5Cj%20k.ppk', 'RemoteDirectory=/srv/a%20b', 'Note=Hi%0D%0Athere',
    '[Sessions\\%EF%BB%BFB%C3%BCro]', 'HostName=ftp.example.com', 'PortNumber=21', 'FSProtocol=5', 'Ftps=3', 'UserName=%EF%BB%BFj%C3%BCrgen', 'PasswordPlain=plain%25text', 'FtpPasvMode=0', 'Utf=1',
    '[Sessions\\dav]', 'HostName=dav.example.com', 'PortNumber=443', 'FSProtocol=6', 'Ftps=1',
    '[Sessions\\bucket]', 'HostName=s3.amazonaws.com', 'PortNumber=443', 'FSProtocol=7', 'Ftps=1', 'UserName=AKIA', 'S3DefaultRegion=eu-central-1', 'RemoteDirectory=/my-bucket',
    '[Sessions\\space/0000]', 'IsWorkspace=1', 'HostName=workspace.example.com',
  )

  it('reads WinSCP.ini', async () => {
    const machine = await fakeMachine()
    const path = await machine.file('AppData/Roaming/WinSCP.ini', ini())
    expect(await machine.importer('winscp').locate()).toBe(path)
    const sites = await machine.importer('winscp').read()
    expect(sites).toHaveLength(4)
    expect(sites[0]).toMatchObject({ password: 'geheim', host: {
      protocol: 'sftp', hostname: 'sftp.example.com', port: 22, username: 'jane', nickname: 'My Site', labels: ['Work'], identityFile: 'C:\\keys\\j k.ppk', defaultPath: '/srv/a b', comment: 'Hi\r\nthere',
    } })
    expect(sites[1]).toMatchObject({ password: 'plain%text', host: { protocol: 'ftps', port: 21, username: 'jürgen', nickname: 'Büro', ftpConnectMode: 'active', encoding: 'UTF-8' } })
    expect(sites[2]!.host).toMatchObject({ protocol: 'davs', port: 443 })
    expect(sites[3]!.host).toMatchObject({ protocol: 's3', region: 'eu-central-1', username: 'AKIA', defaultPath: '/my-bucket' })
  })

  it('imports no passwords when a master password is set', async () => {
    const machine = await fakeMachine()
    const path = await machine.file('any.ini', ini('UseMasterPassword=1'))
    expect((await machine.importer('winscp').read(path)).map(s => s.password)).toEqual([undefined, undefined, undefined, undefined])
  })

  const registry = (master: string) => lines(
    'Windows Registry Editor Version 5.00', '',
    `[${HKCU}\\Martin Prikryl\\WinSCP 2\\Configuration\\Security]`, `"UseMasterPassword"=dword:${master}`, '',
    `[${HKCU}\\Martin Prikryl\\WinSCP 2\\Sessions\\Default%20Settings]`, '"HostName"=""', '',
    `[${HKCU}\\Martin Prikryl\\WinSCP 2\\Sessions\\Team/100%25%20sure]`, '"HostName"="sftp.example.com"', '"PortNumber"=dword:000008ae', '"UserName"="jane"',
    '"PublicKeyFile"="C:%5CBatch%5CprivateKey.ppk"', '"RemoteDirectory"="/a%20literal"', `"Password"="${secret}"`, '"FSProtocol"=dword:00000002', '',
  )
  it('reads the registry when there is no file', async () => {
    const machine = await fakeMachine(registry('00000000'))
    expect(await machine.importer('winscp').locate()).toBe(`${HKCU}\\Martin Prikryl\\WinSCP 2`)
    expect(await machine.importer('winscp').read()).toMatchObject([{ password: 'geheim', host: {
      protocol: 'sftp', hostname: 'sftp.example.com', port: 2222, nickname: '100% sure', labels: ['Team'], identityFile: 'C:\\Batch\\privateKey.ppk', defaultPath: '/a%20literal',
    } }])
  })
  it('reads a registry export', async () => {
    const machine = await fakeMachine()
    const path = await machine.file('winscp.reg', Buffer.from('\ufeff' + registry('00000001'), 'utf16le'))
    const sites = await machine.importer('winscp').read(path)
    expect(sites).toHaveLength(1)
    expect(sites[0]!.password).toBeUndefined()
  })
  it('rejects other files', async () => {
    const machine = await fakeMachine()
    await expect(machine.importer('winscp').read(await machine.file('a.ini', lines('[Other]', 'a=b')))).rejects.toThrow('Cannot import bookmarks of WinSCP: The file is not a WinSCP configuration')
    expect(await machine.importer('winscp').read(await machine.file('b.ini', lines('[Configuration]', 'a=b')))).toEqual([])
  })
})

describe('FTP over TLS', () => {
  it('keeps the kind when the port does not tell', async () => {
    const machine = await fakeMachine()
    const server = (protocol: number, port?: number) => `<Server><Host>h</Host><Protocol>${protocol}</Protocol>${port ? `<Port>${port}</Port>` : ''}</Server>`
    const fz = await machine.file('a.xml', `<FileZilla3><Servers>${server(3)}${server(3, 2990)}${server(4)}${server(4, 990)}</Servers></FileZilla3>`)
    const kinds = async (id: string, path: string) => (await machine.importer(id).read(path)).map(s => [s.host.port, s.host.custom?.['ftp.tls.implicit']])
    expect(await kinds('filezilla', fz)).toEqual([[990, undefined], [2990, 'true'], [21, undefined], [990, 'false']])
    const session = (name: string, ftps: number, port: number) => lines(`[Sessions\\${name}]`, 'HostName=h', 'FSProtocol=5', `Ftps=${ftps}`, `PortNumber=${port}`)
    expect(await kinds('winscp', await machine.file('a.ini', lines(session('a', 1, 990), session('b', 1, 2121), session('c', 3, 990))))).toEqual([[990, undefined], [2121, 'true'], [990, 'false']])
  })
})

describe('PuTTY', () => {
  const key = `${HKCU}\\SimonTatham\\PuTTY\\Sessions`
  it('reads SSH sessions of the registry', async () => {
    const machine = await fakeMachine(lines('Windows Registry Editor Version 5.00', `[${key}\\Default%20Settings]`, '"HostName"=""',
      `[${key}\\core%20sw1]`, '"HostName"="netops@core.example.com"', '"PortNumber"=dword:00000916', '"Protocol"="ssh"', '"UserName"=""', '"PublicKeyFile"="C:\\\\Users\\\\me\\\\core.ppk"',
      `[${key}\\console]`, '"HostName"="10.0.0.1"', '"Protocol"="telnet"'))
    expect(await machine.importer('putty').locate()).toBe(key)
    expect((await machine.importer('putty').read()).map(s => s.host)).toMatchObject([
      { protocol: 'sftp', hostname: 'core.example.com', port: 2326, username: 'netops', nickname: 'core sw1', identityFile: 'C:\\Users\\me\\core.ppk' },
    ])
  })
  it('reads session files of Unix', async () => {
    const machine = await fakeMachine()
    await machine.file('home/.putty/sessions/my%20host', 'Present=1\nHostName=example.org\nProtocol=ssh\nPortNumber=22\nUserName=root\nPublicKeyFile=/home/me/k=1.ppk\n')
    expect((await machine.importer('putty').read())[0]!.host).toMatchObject({ hostname: 'example.org', nickname: 'my host', username: 'root', identityFile: '/home/me/k=1.ppk' })
  })
})

describe('Total Commander', () => {
  const ini = lines('[General]', 'LogFile=x', '[default]', 'pasvmode=1', '[connections]', '1=Site1', '2=Work\\Site2', '[Site1]', 'host=ftp.site1.com:2121', 'username=test', 'password=00112233445566778899aabbccddeeff',
    'directory=/pub/subdir', 'localdir=c:\\local', 'pasvmode=0', '[Work\\Site2]', 'host=ftps://secure.example.com', 'anonymous=1', 'password=!', 'pasvmode=1')
  // The path in the registry contains the separators of Windows.
  it.runIf(process.platform === 'win32')('reads the location from the registry', async () => {
    const machine = await fakeMachine(lines('Windows Registry Editor Version 5.00', `[${HKCU}\\Ghisler\\Total Commander]`, '"FtpIniName"="%APPDATA%\\\\custom\\\\my_ftp.ini"'))
    await machine.file('AppData/Roaming/custom/my_ftp.ini', ini)
    expect(await machine.importer('totalcommander').locate()).toMatch(/my_ftp\.ini$/)
    const sites = await machine.importer('totalcommander').read()
    expect(sites.map(s => s.host)).toMatchObject([
      { protocol: 'ftp', hostname: 'ftp.site1.com', port: 2121, username: 'test', nickname: 'Site1', defaultPath: '/pub/subdir', downloadFolder: 'c:\\local', ftpConnectMode: 'active' },
      { protocol: 'ftps', hostname: 'secure.example.com', port: 21, nickname: 'Site2', labels: ['Work'], anonymous: true, ftpConnectMode: 'passive' },
    ])
  })
  it('finds the default location', async () => {
    const machine = await fakeMachine()
    expect(await machine.importer('totalcommander').locate()).toBeUndefined()
    const path = await machine.file('AppData/Roaming/GHISLER/wcx_ftp.ini', ini)
    expect(await machine.importer('totalcommander').locate()).toBe(path)
  })
})

describe('SmartFTP', () => {
  const favorite = (body: string) => `<?xml version="1.0"?><FavoriteItem>${body}</FavoriteItem>`
  it('reads a tree of favorites', async () => {
    const machine = await fakeMachine()
    const base = 'AppData/Roaming/SmartFTP/Client 2.0/Favorites'
    await machine.file(`${base}/{A}.xml`, favorite('<Name>One</Name><Host>ftp.example.com</Host><Port>21</Port><User>jane</User><Password>B722972F927CF95A78DB894E23968440</Password><Path>/www</Path><Protocol>2</Protocol>'))
    await machine.file(`${base}/Clients/{B}.xml`, favorite('<Name>Two</Name><Host>ssh.example.com</Host><Port>22</Port><Protocol>4</Protocol>'))
    await machine.file(`${base}/Clients/broken.xml`, '<FavoriteItem><Host>')
    await machine.file(`${base}/Predefined Favorites/{C}.xml`, favorite('<Host>ftp.vendor.example</Host>'))
    const sites = await machine.importer('smartftp').read()
    expect(sites).toMatchObject([
      { host: { protocol: 'sftp', hostname: 'ssh.example.com', labels: ['Clients'] } },
      { host: { protocol: 'ftps', hostname: 'ftp.example.com', username: 'jane', defaultPath: '/www', nickname: 'One' }, password: 'Pa$$w0rd' },
    ])
  })
})

describe('FlashFXP', () => {
  it('prefers the newest version and reads groups', async () => {
    const machine = await fakeMachine()
    await machine.file('ProgramData/FlashFXP/3/Sites.dat', lines('[old]', 'IP=old.example.com', 'port=21'))
    await machine.file('ProgramData/FlashFXP/5/Sites.dat', lines('[Work\x03North\x03Main]', 'IP=ftp.example.com', 'port=21', 'user=jane', 'path=/www', '[Shell]', 'IP=ssh.example.com', 'port=22',
      '[39831.6882242824\x03testftp.co.uk]', 'IP=testftp.co.uk', 'port=21', 'user=test', 'pass=C60854FF47', 'created=39831.6882242824'))
    const sites = await machine.importer('flashfxp').read()
    expect(sites.map(s => s.host)).toMatchObject([
      { protocol: 'ftp', hostname: 'ftp.example.com', nickname: 'Main', labels: ['Work', 'North'], defaultPath: '/www' },
      { protocol: 'sftp', hostname: 'ssh.example.com' }, { hostname: 'testftp.co.uk', username: 'test' },
    ])
    expect(sites[2]!.host.nickname).toBeUndefined()
    expect(sites[2]!.password).toBe('test')
  })
  it('reads the documented XML export', async () => {
    const machine = await fakeMachine()
    const path = await machine.file('sites.xml', '<?xml version="1.0"?><SITES VERSION="1.2"><SITE NAME="my ftp site"><GROUP>\\name\\</GROUP><PROTOCOL>FTP</PROTOCOL><ADDRESS>ftp.example.com</ADDRESS><PORT>21</PORT><USERNAME>u</USERNAME><PASSWORD>p</PASSWORD><REMOTEPATH>/home/user/</REMOTEPATH><SSL>AUTH TLS</SSL><NOTES><![CDATA[text]]></NOTES></SITE></SITES>')
    expect(await machine.importer('flashfxp').read(path)).toMatchObject([{ password: 'p', host: { protocol: 'ftps', nickname: 'my ftp site', labels: ['name'], comment: 'text' } }])
  })
  it('reports encrypted files', async () => {
    const machine = await fakeMachine()
    await machine.file('AppData/Roaming/FlashFXP/4/Sites.dat', Buffer.from([1, 2, 0, 200, 13, 10, 99, 0, 7]))
    await expect(machine.importer('flashfxp').read()).rejects.toThrow('Cannot import bookmarks of FlashFXP: The file is not an INI file or it is encrypted')
  })
})

describe('WS_FTP', () => {
  it('reads all site files', async () => {
    const machine = await fakeMachine()
    await machine.file('AppData/Roaming/Ipswitch/WS_FTP/Sites/ws_ftp.ini', lines('[_config_]', 'HOST=x', '[my site]', 'HOST="ftp.example.com"', 'UID="jane"', 'PWD="_BBNZuGbsK1b2UH0RpASDXLAcPNggmdJS4QOKKJC7eCg="', 'DIR="/www"', 'PASVMODE=1'))
    await machine.file('AppData/Roaming/Ipswitch/WS_FTP/Sites/Team/more.ini', lines('[secure]', 'HOST="ssh.example.com"', 'CONNTYPE=4', 'PWD=VAE14E12F61EF8FE8DEC0332931D366797167A6AA80A5AA71'))
    expect(await machine.importer('wsftp').read()).toMatchObject([
      { password: 'password', host: { protocol: 'sftp', port: 22, labels: ['Team'], nickname: 'secure' } },
      { password: 'password123', host: { protocol: 'ftp', port: 21, username: 'jane', defaultPath: '/www', ftpConnectMode: 'passive' } },
    ])
  })
})

describe('CloudBerry Explorer', () => {
  const settings = (body: string) => `<?xml version="1.0"?><ConnectionSettings xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><Connections>${body}</Connections></ConnectionSettings>`
  it('reads accounts of the three editions', async () => {
    const machine = await fakeMachine()
    const base = 'AppData/Local/CloudBerryLab'
    await machine.file(`${base}/CloudBerry Explorer for Amazon S3/settings.list`, settings('<Settings xsi:type="S3Settings"><Name>Prod</Name><AWSKey>AKIAEXAMPLE</AWSKey><AWSSecretKey>encrypted==</AWSSecretKey><AssumedRoleARN>arn:aws:iam::1:role/r</AssumedRoleARN><AssumedRoleExternalId>12345</AssumedRoleExternalId></Settings>'))
    await machine.file(`${base}/CloudBerry Explorer for Google Storage/settings.list`, settings('<Settings xsi:type="GoogleSettings"><Name>G</Name><AWSKey>GOOG1</AWSKey></Settings>'))
    await machine.file(`${base}/CloudBerry Explorer for Azure Blob Storage/settings.list`, settings('<Settings xsi:type="AzureSettings"><Name>A</Name><AccountName>myaccount</AccountName></Settings>'))
    const read = async (id: string) => (await machine.importer(id).read()).map(s => ({ ...s.host, password: s.password }))
    expect(await read('cloudberry-s3')).toMatchObject([{ protocol: 's3', hostname: 's3.amazonaws.com', username: 'AKIAEXAMPLE', nickname: 'Prod', role: 'arn:aws:iam::1:role/r', custom: { 's3.assumerole.externalid': '12345' }, password: undefined }])
    expect(await read('cloudberry-google')).toMatchObject([{ protocol: 'googlestorage', username: 'GOOG1' }])
    expect(await read('cloudberry-azure')).toMatchObject([{ protocol: 'azure', hostname: 'myaccount.blob.core.windows.net', username: 'myaccount' }])
  })
})
