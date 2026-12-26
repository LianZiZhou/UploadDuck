import { fork } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { builtinDescriptors } from '../../../src/protocols/index.ts'
import { importers } from '../../../src/core/importers/index.ts'
import { parseLiteral } from '../../../src/core/importers/literal.ts'
import { findKey, parseRegistryExport, queryRegistry } from '../../../src/core/importers/registry.ts'
import { assignIds, createSite, parseServer, protocolByName, PROTOCOLS } from '../../../src/core/importers/site.ts'
import { decodeText, parseIni, percentDecode } from '../../../src/core/importers/text.ts'
import { fakeMachine } from './support.ts'

describe('importers', () => {
  it('covers all applications with unique ids', () => {
    const ids = importers.map(i => i.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.sort()).toEqual(['cloudberry-azure', 'cloudberry-google', 'cloudberry-s3', 'cloudmounter', 'crossftp', 'cyberduck', 'expandrive', 'fetch', 'filezilla', 'fireftp', 'flashfxp', 'flow', 'interarchy', 'openssh', 'putty', 'smartftp', 'totalcommander', 'transmit', 'winscp', 'wsftp'])
  })
  it('finds nothing on an empty machine and says so', async () => {
    const machine = await fakeMachine()
    for (const { id, name } of importers) {
      const importer = machine.importer(id)
      expect(await importer.locate()).toBeUndefined()
      await expect(importer.read()).rejects.toMatchObject({ code: 'local-not-found', message: `No bookmarks of ${name} were found on this computer` })
    }
  })
  it('survives damaged files of every kind', async () => {
    const machine = await fakeMachine()
    const random = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7919 + (i >> 3) * 104729) & 0xff)
    const contents: (string | Uint8Array)[] = ['', '\0', '{', '[', '<', '<a', '[a]\nhost=', '[Sessions\\a]\nHostName=\0', '<plist version="1.0"><dict><key>host</key></dict></plist>', 'bplist00', random, '['.repeat(100_000), '<a>'.repeat(5000), '{"host":'.repeat(50_000)]
    for (const [i, content] of contents.entries()) {
      const path = await machine.file(`damaged${i}.xml`, content)
      for (const { id } of importers) {
        const result = await machine.importer(id).read(path).then(sites => sites, (e: unknown) => e)
        if (!Array.isArray(result)) expect(result).toMatchObject({ name: 'BackendError', path })
      }
    }
  })
  it('rejects every truncated XML file', async () => {
    const machine = await fakeMachine()
    const complete = '<?xml version="1.0"?><FileZilla3><Servers><Server><Host>a.example</Host><Port>21</Port></Server><Server><Host>b.example</Host></Server></Servers></FileZilla3>'
    const path = await machine.file('sitemanager.xml', complete)
    expect(await machine.importer('filezilla').read(path)).toHaveLength(2)
    const accepted: number[] = []
    for (let length = 1; length < complete.length; length++) {
      await machine.file('sitemanager.xml', complete.slice(0, length))
      await machine.importer('filezilla').read(path).then(() => accepted.push(length), () => undefined)
    }
    expect(accepted).toEqual([])
  })
  it('never changes a file of the other application', async () => {
    const machine = await fakeMachine()
    const files = {
      'home/.config/filezilla/sitemanager.xml': '<FileZilla3><Servers><Server><Host>a</Host></Server></Servers></FileZilla3>', 'AppData/Roaming/WinSCP.ini': '[Sessions\\a]\nHostName=a\n',
      'AppData/Roaming/GHISLER/wcx_ftp.ini': '[a]\nhost=a\n', 'home/.ssh/config': 'Host a\n', 'home/.crossftp/sites.xml': '<sites><site hName="a" ptcl="1"/></sites>',
      'AppData/Roaming/Cyberduck/Bookmarks/a.duck': 'broken',
    }
    for (const [name, content] of Object.entries(files)) { const path = await machine.file(name, content); chmodSync(path, 0o444) }
    const state = () => readdirSync(machine.root, { recursive: true, encoding: 'utf8' }).sort().map(name => { const info = statSync(join(machine.root, name)); return [name, info.size, info.mtimeMs] })
    const before = state()
    for (const { id } of importers) await machine.importer(id).read().catch(() => undefined)
    expect(state()).toEqual(before)
  })
  it('uses protocol ids, ports and hosts of the application', () => {
    const mismatches = Object.entries(PROTOCOLS).flatMap(([id, defaults]) => {
      const descriptor = builtinDescriptors.find(d => d.id === id && !d.vendor) ?? builtinDescriptors.find(d => d.id === id)
      if (!descriptor) return [`${id} is unknown`]
      const hostname = 'hostname' in defaults ? defaults.hostname : undefined
      return [
        ...(descriptor.defaultPort === defaults.port ? [] : [`${id}: port ${descriptor.defaultPort}`]),
        ...(descriptor.hostnameConfigurable || descriptor.defaultHostname === hostname ? [] : [`${id}: host ${descriptor.defaultHostname}`]),
      ]
    })
    expect(mismatches).toEqual([])
  })
})

describe('sites', () => {
  it('splits server fields', () => {
    expect(parseServer('example.com')).toEqual({ hostname: 'example.com' })
    expect(parseServer(' example.com:2121 ')).toEqual({ hostname: 'example.com', port: 2121 })
    expect(parseServer('[2001:db8::1]:22')).toEqual({ hostname: '2001:db8::1', port: 22 })
    expect(parseServer('2001:db8::1')).toEqual({ hostname: '2001:db8::1' })
    expect(parseServer('jane@corp@example.com')).toEqual({ hostname: 'example.com', username: 'jane@corp' })
    expect(parseServer('sftp://j%40ne:p%3Aw@example.com:22/a%20b')).toEqual({ scheme: 'sftp', hostname: 'example.com', username: 'j@ne', password: 'p:w', port: 22, path: '/a b' })
    expect(parseServer('example.com/')).toEqual({ hostname: 'example.com' })
    for (const text of ['', ' ', 'two words', 'a\\b', '<x>', 'a\0b']) expect(parseServer(text)).toBeUndefined()
  })
  it('recognises protocol names', () => {
    const names: Record<string, string> = {
      SFTP: 'sftp', 'SFTP (SSH File Transfer Protocol)': 'sftp', FTP: 'ftp', FTPTLS: 'ftps', FTPSSL: 'ftps', 'FTP with TLS/SSL': 'ftps', 'FTP with Implicit SSL': 'ftps', ftpes: 'ftps',
      WebDAV: 'dav', WebDAVS: 'davs', 'WebDAV HTTPS': 'davs', S3: 's3', 'Amazon S3': 's3', 'Google Drive': 'googledrive', 'Google Cloud Storage': 'googlestorage', gs: 'googlestorage',
      'Rackspace Cloud Files': 'swift', 'Backblaze B2': 'b2', Dropbox: 'dropbox', Box: 'box', OneDrive: 'onedrive', 'Azure Blob': 'azure', SMB: 'smb',
    }
    expect(Object.fromEntries(Object.keys(names).map(name => [name, protocolByName(name)]))).toEqual(names)
    for (const name of [undefined, '', 'folder', 'bookmark', 'sandbox', '0']) expect(protocolByName(name)).toBeUndefined()
  })
  it('gives equal sites equal ids and different sites different ones', () => {
    const site = (hostname: string) => createSite({ protocol: 'ftp', hostname })!
    const first = assignIds('x', [site('a'), site('a'), site('b')]).map(s => s.host.uuid)
    expect(new Set(first).size).toBe(3)
    expect(first[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(assignIds('x', [site('a'), site('a'), site('b')]).map(s => s.host.uuid)).toEqual(first)
    expect(assignIds('y', [site('a')])[0]!.host.uuid).not.toBe(first[0])
  })
  it('ignores invalid ports', () => { for (const port of ['0', '65536', 'x', '', -1]) expect(createSite({ protocol: 'ftp', hostname: 'a', port })!.host.port).toBe(21) })
})

describe('text formats', () => {
  it('detects encodings', () => {
    expect(decodeText(Buffer.from('\ufeffä', 'utf16le'))).toBe('ä')
    expect(decodeText(Buffer.from('ä€'))).toBe('ä€')
    expect(decodeText(Uint8Array.of(0xe4, 0x80))).toBe('ä€')
  })
  it('decodes escapes', () => {
    expect(percentDecode('a%20b%5Cc')).toBe('a b\\c')
    expect(percentDecode('%EF%BB%BF%C3%A4 100%')).toBe('ä 100%')
    expect(percentDecode('%E4')).toBe('ä')
    expect(percentDecode('ü%20')).toBe('ü ')
  })
  it('reads INI files', () => {
    const sections = parseIni('\ufeff[A]\r\n;x=1\r\nKey = "va=lue"\r\n[b]\r\nU=\ufeffä\r\n')
    expect(sections.map(s => [s.name, s.get('KEY'), s.get('u')])).toEqual([['A', 'va=lue', undefined], ['b', undefined, 'ä']])
    expect(() => parseIni('no sections')).toThrow('not an INI file')
  })
  it('reads JavaScript literals without evaluating them', () => {
    expect(parseLiteral(`var x = {a: 'b\\'c', "d": [1, -2.5, true, null,], /* c */ e: {f: "\\u00e4\\x41\\n"}}; // end`)).toEqual({ a: "b'c", d: [1, -2.5, true, null], e: { f: 'äA\n' } })
    expect(parseLiteral('([{a:1}])')).toEqual([{ a: 1 }])
    expect(parseLiteral('{"__proto__": {"polluted": 1}}')).not.toHaveProperty('polluted')
    for (const text of ['', 'alert(1)', '[process.exit()]', '{a}', '[1 2]', '"open', '[1]]']) expect(() => parseLiteral(text)).toThrow('Unexpected content')
  })
  it('reads registry exports', () => {
    const root = parseRegistryExport('Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\X]\r\n@="default"\r\n"A\\\\b"="q\\"\\\\"\r\n"N"=dword:0000000a\r\n"E"=hex(2):25,00,41,00,\\\r\n  25,00,00,00\r\n"B"=hex:01\r\n[-HKEY_CURRENT_USER\\Software\\Y]\r\n"z"="1"\r\n')
    const key = findKey(root, 'HKCU\\software\\x')!
    expect([...key.values]).toEqual([['a\\b', 'q"\\'], ['n', 10], ['e', '%A%']])
    expect(findKey(root, 'HKCU\\Software\\Y')).toBeUndefined()
    expect(() => parseRegistryExport('text')).toThrow('Not a registry export')
  })
  it.runIf(process.platform === 'win32')('queries the registry', async () => {
    // A key of Windows itself; configurations of applications are not touched.
    const key = await queryRegistry('HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon\\GPExtensions')
    expect(key?.keys.size).toBeGreaterThan(0)
    expect(await queryRegistry('HKEY_CURRENT_USER\\Software\\UploadDuck Missing Key')).toBeUndefined()
  })
  it.runIf(process.platform === 'win32')('leaves no copy of the registry on the disk', async () => {
    // Settings of other programs hold passwords, and nobody would remove a file after a crash.
    const { root } = await fakeMachine()
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP }
    Object.assign(process.env, { TEMP: join(root, 'missing'), TMP: join(root, 'missing') })
    try {
      const path = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Time Zones'
      const results = await Promise.all([queryRegistry(path), queryRegistry(path), queryRegistry('HKEY_CURRENT_USER\\Software\\UploadDuck Missing Key')])
      expect(results.map(key => key?.keys.has('utc'))).toEqual([true, true, undefined])
      // Read to the end: every zone has a name.
      expect([...results[0]!.keys.values()].filter(zone => typeof zone.values.get('std') !== 'string').map(zone => zone.name)).toEqual([])
    } finally { Object.assign(process.env, saved) }
  })
  it.runIf(process.platform === 'win32')('reports a registry that cannot be read', async () => {
    // Exists, but only the system may read it.
    await expect(queryRegistry('HKEY_LOCAL_MACHINE\\SAM\\SAM')).rejects.toMatchObject({ name: 'BackendError' })
  })
  it.runIf(process.platform === 'win32')('does not start a program of the current folder', async () => {
    const { root } = await fakeMachine()
    copyFileSync(join(process.env.SystemRoot!, 'System32/whoami.exe'), join(root, 'reg.exe'))
    const script = join(root, 'child.mjs')
    const module = pathToFileURL(join(import.meta.dirname, '../../../src/core/importers/registry.ts')).href
    writeFileSync(script, `import { queryRegistry } from ${JSON.stringify(module)}\nprocess.exit(await queryRegistry('HKEY_LOCAL_MACHINE\\\\SOFTWARE\\\\Microsoft\\\\Windows NT\\\\CurrentVersion\\\\Winlogon\\\\GPExtensions') ? 0 : 1)`)
    mkdirSync(join(root, 'empty'))
    const run = (cwd: string) => new Promise(done => fork(script, [], { cwd, execArgv: [] }).once('exit', done))
    expect([await run(join(root, 'empty')), await run(root)]).toEqual([0, 0])
  })
})
