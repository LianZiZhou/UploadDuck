import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SkippedEntry } from '../../../src/core/contracts/index.ts'
import { buildPlist } from '../../../src/core/plist/index.ts'
import { fakeMachine, type FakeMachine } from './support.ts'

async function read(machine: FakeMachine, id: string, path: string) {
  const skipped: SkippedEntry[] = []
  const sites = await machine.importer(id).read(join(machine.root, path), entry => skipped.push(entry))
  return { hosts: sites.map(s => s.host.hostname), skipped }
}
const NO_SERVER = 'The entry has no server name'
const NO_PROTOCOL = 'The protocol is not supported'
const lines = (...text: string[]) => text.join('\r\n')

describe('skipped entries', () => {
  it('are reported by FileZilla', async () => {
    const machine = await fakeMachine()
    await machine.file('x.xml', '<FileZilla3><Servers><Folder>Work<Server><Host>a</Host><Protocol>21</Protocol><Name>Storj</Name></Server><Server><Name>Empty</Name></Server></Folder><Server><Host>ok</Host></Server></Servers></FileZilla3>')
    expect(await read(machine, 'filezilla', 'x.xml')).toEqual({ hosts: ['ok'], skipped: [{ name: 'Work/Storj', reason: NO_PROTOCOL }, { name: 'Work/Empty', reason: NO_SERVER }] })
  })
  it('are reported by WinSCP, without templates and workspaces', async () => {
    const machine = await fakeMachine()
    await machine.file('x.ini', lines('[Sessions\\Default%20Settings]', 'HostName=', '[Sessions\\Work/No%20host]', 'UserName=a', '[Sessions\\new]', 'HostName=b', 'FSProtocol=99', '[Sessions\\space/0]', 'IsWorkspace=1', '[Sessions\\ok]', 'HostName=ok'))
    expect(await read(machine, 'winscp', 'x.ini')).toEqual({ hosts: ['ok'], skipped: [{ name: 'Work/No host', reason: NO_SERVER }, { name: 'new', reason: NO_PROTOCOL }] })
  })
  it('are reported by PuTTY', async () => {
    const machine = await fakeMachine()
    await machine.file('sessions/router', 'HostName=r\nProtocol=telnet\n')
    await machine.file('sessions/Default%20Settings', 'HostName=\nProtocol=ssh\n')
    await machine.file('sessions/template', 'HostName=\nProtocol=ssh\n')
    await machine.file('sessions/ok', 'HostName=ok\nProtocol=ssh\n')
    expect(await read(machine, 'putty', 'sessions')).toEqual({ hosts: ['ok'], skipped: [{ name: 'router', reason: 'Only SSH sessions can transfer files' }, { name: 'template', reason: NO_SERVER }] })
  })
  it('are reported by the other lists', async () => {
    const machine = await fakeMachine()
    await machine.file('wcx_ftp.ini', lines('[General]', 'x=1', '[connections]', '1=gone', '2=ok', '[gone]', 'username=a', '[ok]', 'host=ok'))
    expect(await read(machine, 'totalcommander', 'wcx_ftp.ini')).toEqual({ hosts: ['ok'], skipped: [{ name: 'gone', reason: NO_SERVER }] })
    await machine.file('Sites.dat', lines('[Group\x03none]', 'user=a', '[ok]', 'IP=ok'))
    expect(await read(machine, 'flashfxp', 'Sites.dat')).toEqual({ hosts: ['ok'], skipped: [{ name: 'Group/none', reason: NO_SERVER }] })
    await machine.file('export.dat', '[{account:"none", login:"a"}, {account:"ok", host:"ok"}, {account:"a", passcheck:"x"}]')
    expect(await read(machine, 'fireftp', 'export.dat')).toEqual({ hosts: ['ok'], skipped: [{ name: 'none', reason: NO_SERVER }] })
    await machine.file('ws/a.ini', lines('[_config_]', 'x=1', '[none]', 'UID=a', '[ok]', 'HOST=ok'))
    expect(await read(machine, 'wsftp', 'ws')).toEqual({ hosts: ['ok'], skipped: [{ name: 'none', reason: NO_SERVER }] })
  })
  it('are reported for undocumented formats', async () => {
    const machine = await fakeMachine()
    await machine.file('favorites.js', JSON.stringify([{ type: 'telepathy', server: 'a', nickname: 'Mind' }, { type: 'sftp', nickname: 'Nowhere' }, { url: 'https://www.example.com/', name: 'Page' }, { type: 'sftp', server: 'ok' }]))
    expect(await read(machine, 'expandrive', 'favorites.js')).toEqual({ hosts: ['ok'], skipped: [{ name: 'Mind', reason: NO_PROTOCOL }, { name: 'Nowhere', reason: NO_SERVER }, { name: 'Page', reason: NO_PROTOCOL }] })
    // Port 21 may well be used with TLS: better no bookmark than one that sends the password unencrypted.
    await machine.file('sites.xml', '<sites><site name="New" hName="a" port="21" ptcl="77"/><site name="Shell" hName="b" port="22" ptcl="78"/></sites>')
    expect(await read(machine, 'crossftp', 'sites.xml')).toEqual({ hosts: ['b'], skipped: [{ name: 'New', reason: NO_PROTOCOL }] })
    // Nothing was recognised: the application may have changed its format.
    await machine.file('com.eltima.cloudmounter.plist', buildPlist({ SUHasLaunchedBefore: true, Windows: ['x'] }))
    expect(await read(machine, 'cloudmounter', 'com.eltima.cloudmounter.plist')).toEqual({ hosts: [], skipped: [{ name: 'com.eltima.cloudmounter.plist', reason: 'No servers were found in this file' }] })
  })
  it('include damaged files', async () => {
    const machine = await fakeMachine()
    await machine.file('Bookmarks/good.duck', buildPlist({ Protocol: 'ftp', Hostname: 'ok', Port: '21' }))
    await machine.file('Bookmarks/bad.duck', '<plist><dict>')
    const result = await read(machine, 'cyberduck', 'Bookmarks')
    expect(result).toMatchObject({ hosts: ['ok'], skipped: [{ name: 'bad.duck', reason: expect.stringMatching(/^Invalid property list/) }] })
    await machine.file('Favorites/a.xml', '<FavoriteItem><Name>x</Name></FavoriteItem>')
    await machine.file('Favorites/b.xml', '<FavoriteItem><Host>ok</Host></FavoriteItem>')
    expect(await read(machine, 'smartftp', 'Favorites')).toEqual({ hosts: ['ok'], skipped: [{ name: 'a.xml', reason: NO_SERVER }] })
  })
})
