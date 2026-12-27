import { once } from 'node:events'
import { Duplex, Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { isUsable, parseEpsv, parsePasv } from '../../../src/protocols/ftp/data.ts'
import { fromNative, parsePwd, toNative } from '../../../src/protocols/ftp/dialect.ts'
import { ReplyParser } from '../../../src/protocols/ftp/reply.ts'
import { fileUrls } from '../../../src/protocols/ftp/urls.ts'
import { descriptors } from '../../../src/protocols/ftp/descriptor.ts'
import type { Connector, Host, Session } from '../../../src/core/contracts/index.ts'
import type { BackendError } from '../../../src/core/errors.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import type { Transfer } from '../../../src/protocols/ftp/connection.ts'
import { ControlConnection } from '../../../src/protocols/ftp/control.ts'
import { NameCodec } from '../../../src/protocols/ftp/names.ts'
import type { Reply } from '../../../src/protocols/ftp/reply.ts'
import { upload } from '../../../src/protocols/ftp/streams.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { makeItem } from '../../../src/core/util/paths.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { mockServer } from './mock.ts'
import type { MockClient, MockServer } from './mock.ts'
import { connect, createSession } from './support.ts'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

async function start(handlers: Parameters<typeof mockServer>[0], o: { greeting?: string[]; host?: Partial<Host>; context?: TestContextOptions } = {}): Promise<{ session: Session; server: MockServer; context: TestContext }> {
  const server = await mockServer(handlers, o.greeting)
  cleanups.push(() => server.close())
  const { session, context } = await connect('ftp', { port: server.port, timezone: 'UTC', ...o.host }, o.context)
  cleanups.push(() => session.close())
  return { session, server, context }
}
async function refused(handlers: Parameters<typeof mockServer>[0], greeting?: string[], id: 'ftp' | 'ftps' = 'ftp'): Promise<unknown> {
  const server = await mockServer(handlers, greeting)
  cleanups.push(() => server.close())
  return createSession(id, { port: server.port }).session.connect().then(() => undefined, e => e)
}
const feat = (...lines: string[]) => ['211-Features:', ...lines.map(l => ` ${l}`), '211 End']

describe('replies', () => {
  const parse = (...lines: string[]) => { const p = new ReplyParser(); return lines.map(l => p.push(l)) }
  it('assembles multi-line replies', () => {
    expect(parse('123-First line', 'Second line', '  234 A line beginning with numbers', '123-not the end', '123 The last line').at(-1)).toMatchObject({
      code: 123, text: 'First line\nSecond line\n234 A line beginning with numbers\nnot the end\nThe last line',
    })
    expect(parse('226')).toMatchObject([{ code: 226, text: '' }])
    expect(parse('hello', '220 x')).toMatchObject([null, { code: 220 }])
  })
  it('parses passive mode replies', () => {
    expect(parsePasv('Entering Passive Mode (192,168,1,2,4,1).')).toEqual({ address: '192.168.1.2', port: 1025 })
    expect(parsePasv('=10,0,0,1,200,10')).toEqual({ address: '10.0.0.1', port: 51210 })
    expect(parsePasv('Entering Passive Mode (300,1,1,1,4,1)')).toBeUndefined()
    expect(parseEpsv('Entering Extended Passive Mode (|||6446|)')).toBe(6446)
    expect(parseEpsv('Entering Extended Passive Mode (|||99999|)')).toBeUndefined()
  })
  it('decides on announced addresses', () => {
    expect(isUsable('192.168.1.2', '203.0.113.7')).toBe(false)
    expect(isUsable('192.168.1.2', 'ftp.example.net')).toBe(false)
    expect(isUsable('0.0.0.0', '203.0.113.7')).toBe(false)
    expect(isUsable('127.0.0.1', '10.0.0.1')).toBe(false)
    expect(isUsable('10.0.0.2', '10.0.0.1')).toBe(true)
    expect(isUsable('203.0.113.8', '203.0.113.7')).toBe(true)
  })
})

it('translates paths', () => {
  expect(parsePwd('"/a ""b"" c" is current')).toBe('/a "b" c')
  expect(fromNative('C:\\Data\\x')).toEqual({ dialect: 'dos', path: '/C:/Data/x' })
  expect(toNative('dos', '/C:/Data/x', false)).toBe('C:\\Data\\x')
  expect(toNative('dos', '/C:', true)).toBe('C:\\')
  expect(fromNative('DISK$USER:[SMITH.SRC]')).toEqual({ dialect: 'vms', path: '/DISK$USER:/SMITH/SRC' })
  expect(toNative('vms', '/DISK$USER:/SMITH/SRC', true)).toBe('DISK$USER:[SMITH.SRC]')
  expect(toNative('vms', '/DISK$USER:/SMITH/A.TXT', false)).toBe('DISK$USER:[SMITH]A.TXT')
  expect(toNative('vms', '/DISK$USER:', true)).toBe('DISK$USER:[000000]')
  expect(fromNative("'SMITH.'")).toEqual({ dialect: 'mvs', path: "/'SMITH.'" })
  expect(toNative('mvs', "/'SMITH.'", true)).toBe("'SMITH.'")
  expect(toNative('mvs', "/'SMITH.'/SRC.COBOL", true)).toBe("'SMITH.SRC.COBOL'")
  expect(toNative('mvs', "/'SMITH.'/SRC.COBOL/MAIN", false)).toBe("'SMITH.SRC.COBOL(MAIN)'")
  expect(toNative('mvs', "/'SMITH.'/ETC.", true)).toBe("'SMITH.ETC.'")
  expect(toNative('mvs', "/'SMITH.'/ETC./DATA", false)).toBe("'SMITH.ETC.DATA'")
  expect(toNative('mvs', '/u/smith/a.txt', false)).toBe('/u/smith/a.txt')
})

it('creates URLs', () => {
  const [ftp, ftps] = descriptors
  const urls = (host: Partial<Host>, path: string, d = ftp!) => fileUrls(testHost(d, { hostname: 'example.net', ...host }), d, '/home/duck', path).map(u => u.url)
  expect(urls({ username: 'duck' }, '/a b/ü#1.txt')).toEqual(['ftp://duck@example.net/a%20b/%C3%BC%231.txt', 'http://example.net/a%20b/%C3%BC%231.txt'])
  expect(urls({ port: 2121, webUrl: 'https://www.example.net/', defaultPath: '/home/duck/public_html/' }, '/home/duck/public_html/x.css', ftps)).toEqual(['ftps://example.net:2121/home/duck/public_html/x.css', 'https://www.example.net/x.css'])
  expect(urls({ webUrl: 'www.example.net', defaultPath: 'public_html' }, '/home/duck/public_html/x.css')[1]).toBe('http://www.example.net/x.css')
})

describe('login', () => {
  it('waits for a delayed greeting', async () => {
    expect((await start({}, { greeting: ['120 Service ready in 1 minute.', '220-Welcome', 'to this server', '220 Ready.'] })).session.connected).toBe(true)
  })
  it('does not ask for another password when the server is full', async () => {
    expect(await refused({ PASS: '530 Sorry, the maximum number of clients (10) from your host are already connected.' })).toMatchObject({ code: 'retriable', status: 530 })
    expect(await refused({}, ['421 Too many connections.'])).toMatchObject({ code: 'connection-lost', status: 421 })
  })
  it('explains that TLS is required', async () => {
    expect(await refused({ USER: '530 Non-anonymous sessions must use encryption.' })).toMatchObject({ code: 'ssl-failure' })
  })
  it('sends an account', async () => {
    const { server } = await start({ PASS: '332 Need account.', ACCT: '230 Ok.' }, { context: { answers: [{ password: 'sales' }] } })
    expect(server.commands).toContain('ACCT sales')
  })
  it('introduces itself and selects options', async () => {
    const { server } = await start({
      SYST: '215 UNIX Type: L8', FEAT: feat('CLNT', 'UTF8', 'HOST', 'MLST type*;size*;modify*;UNIX.mode;x.odd;', 'REST STREAM'), CLNT: '200 Ok', OPTS: '200 Ok', HOST: '220 Ok',
    }, { host: { hostname: 'localhost' } })
    const { commands } = server
    expect(commands.indexOf('HOST localhost')).toBeLessThan(commands.indexOf('USER duck'))
    expect(commands).toEqual(expect.arrayContaining(['CLNT UploadDuck/test', 'OPTS UTF8 ON', 'OPTS MLST type;size;modify;UNIX.mode;']))
  })
  it('rejects data injected before the TLS handshake', async () => {
    for (const injected of ['230 Logged in.', '230-Logged']) {
      expect(await refused({ AUTH: ['234 Go ahead.', injected] }, undefined, 'ftps')).toMatchObject({ code: 'ssl-failure', message: expect.stringContaining('before the TLS handshake') })
    }
  })
})

describe('listings', () => {
  const line = '-rw-r--r--   1 duck  staff   3 Jan  5  2020 a.txt'
  it('falls through to the first usable command', async () => {
    const { session, server } = await start({
      FEAT: feat('MLST type*;'), MLSD: '500 Not understood.', STAT: ['211-Server status', ' All fine', '211 End'],
      'LIST -a': '550 -a: No such file or directory.', LIST: (_, c) => c.send(`total 1\r\n${line}\r\n`),
    })
    expect(await listAll(session, folder('/x'))).toMatchObject([{ path: '/x/a.txt', attributes: { size: 3 } }])
    await listAll(session, folder('/x'))
    expect(server.commands.filter(c => c === 'MLSD')).toHaveLength(1)
  })
  it('uses STAT and recognises empty folders', async () => {
    const { session, server } = await start({
      FEAT: feat('SIZE'), STAT: path => path === '/x' ? ['213-Status of /x:', `213-${line}`, 'drwxr-xr-x   2 duck  staff   3 Jan  5  2020 .', '213 End'] : ['213-Status:', 'total 0', '213 End'],
    })
    expect((await listAll(session, folder('/x'))).map(i => i.name)).toEqual(['a.txt'])
    expect(await listAll(session, folder('/empty'))).toEqual([])
    expect(server.commands).not.toContain('PASV')
  })
  it('does not take the entry of a link for the contents of its target', async () => {
    const { session } = await start({
      STAT: ['213-Status:', 'lrwxrwxrwx   1 duck  staff   3 Jan  5  2020 link -> /target', '213 End'], 'LIST -a': (_, c) => c.send(`${line}\r\n`),
    })
    expect((await listAll(session, folder('/link'))).map(i => i.name)).toEqual(['a.txt'])
  })
  it('accepts odd replies for empty folders', async () => {
    const { session } = await start({ 'LIST -a': '550 No files found.' })
    expect(await listAll(session, folder('/x'))).toEqual([])
  })
  it('resolves links', async () => {
    const { session } = await start({
      CWD: path => path === '/file' ? '550 Not a directory.' : '250 Ok.',
      'LIST -a': (_, c) => c.send(['folder -> /srv', 'file -> a.txt'].map(n => `lrwxrwxrwx   1 duck  staff   3 Jan  5  2020 ${n}\r\n`).join('')),
    })
    expect(await listAll(session, folder('/'))).toMatchObject([
      { name: 'folder', type: 'symlink', linkTarget: '/srv', linkTargetType: 'directory' }, { name: 'file', linkTarget: 'a.txt', linkTargetType: 'file' },
    ])
  })
  it('fails for unknown formats and broken transfers', async () => {
    const { session } = await start({ LIST: (_, c) => c.send('something else\r\n') })
    await expect(listAll(session, folder('/'))).rejects.toMatchObject({ code: 'interoperability' })
    const broken = await start({ LIST: (_, c) => c.send(`${line}\r\n`, '451 Error reading the directory.') })
    await expect(listAll(broken.session, folder('/'))).rejects.toMatchObject({ code: 'retriable', status: 451 })
  })
  it('delivers large folders in chunks', async () => {
    const { session } = await start({ LIST: (_, c) => c.send(Array.from({ length: 1200 }, (_x, i) => `${line}${i}\r\n`).join('')) })
    const sizes: number[] = []
    for await (const chunk of session.features.list(folder('/'))) sizes.push(chunk.length)
    expect(sizes).toEqual([500, 500, 200])
  })
  it('browses z/OS data sets', async () => {
    const { session, server } = await start({
      SYST: '215 MVS is the operating system of this server. FTP Server is running on z/OS.', PWD: `257 "'SMITH.'" is working directory.`,
      LIST: (_, c) => c.send(c.state.cwd === "'SMITH.'"
        ? 'Volume Unit    Referred Ext Used Recfm Lrecl BlkSz Dsorg Dsname\r\nWRKLB1 3390   2023/06/12  1   15  FB      80  6160  PO  SRC\r\n'
        : ' Name     VV.MM   Created       Changed      Size  Init   Mod   Id\r\nMAIN      01.03 2022/09/12 2023/10/11 09:37    11    11     0 SMITH\r\n'),
      CWD: (path, c) => { c.state.cwd = path; return '250 Ok.' }, RETR: (path, c) => path === "'SMITH.SRC(MAIN)'" ? c.send('data') : '550 Not found.',
    })
    const home = await session.features.home()
    const [source] = await listAll(session, home)
    expect(source).toMatchObject({ path: "/'SMITH.'/SRC", type: 'directory' })
    const [member] = await listAll(session, source!)
    expect((await readAll(await session.features.read(member!))).toString()).toBe('data')
    expect(server.commands).toContain('TYPE A')
  })
  it('browses VMS', async () => {
    const { session } = await start({
      SYST: '215 VMS OpenVMS V8.4', PWD: '257 "DISK:[SMITH]" is current directory.', CWD: path => path === 'DISK:[SMITH]' ? '250 Ok.' : '550 No such directory.',
      LIST: (_, c) => c.send('README.TXT;4                2/3    18-APR-2023 10:40:36  [GROUP,SMITH]  (RWED,RWED,RE,)\r\n'),
      RETR: (path, c) => path === 'DISK:[SMITH]README.TXT' ? c.send('data') : '550 Not found.',
    })
    const [readme] = await listAll(session, await session.features.home())
    expect((await readAll(await session.features.read(readme!))).toString()).toBe('data')
  })
})

describe('transfers', () => {
  it('requires the confirmation of the server', async () => {
    const { session } = await start({ RETR: (_, c) => c.send('half', '426 Connection closed; transfer aborted.'), STOR: async (_, c) => { await c.receive(); return '451 Local error in processing.' } })
    await expect(readAll(await session.features.read(file('/a')))).rejects.toMatchObject({ code: 'retriable', status: 426 })
    await expect(session.features.write!(file('/a'), bufferStream('x'), {})).rejects.toMatchObject({ status: 451 })
    expect(session.connected).toBe(true)
  })
  it('fails when the connection breaks before the confirmation', async () => {
    const { session } = await start({ RETR: async (_, c) => { c.reply('150 Ok.'); const s = await c.data(); s.end('all'); c.hangUp() } })
    await expect(readAll(await session.features.read(file('/a')))).rejects.toMatchObject({ code: 'connection-lost' })
    expect(session.connected).toBe(false)
  })
  it('gives up a connection that does not recover from an abort', async () => {
    const { session } = await start({ RETR: (_, c) => { c.reply('150 Ok.') } })
    const stream = await session.features.read(file('/a'))
    stream.destroy()
    await expect(session.features.stat(file('/a'))).rejects.toMatchObject({ name: 'BackendError' })
    expect(session.connected).toBe(false)
  }, 10_000)
  it('stops when the server refuses the rest of an upload', async () => {
    const { session } = await start({ STOR: async (_, c) => { c.reply('150 Ok.'); const s = await c.data(); await once(s, 'data'); s.destroy(); return '552 Disk full.' }, SIZE: '550 No such file.' })
    const endless = Readable.from((async function* () { for (;;) yield Buffer.alloc(65536) })(), { objectMode: false })
    await expect(session.features.write!(file('/a'), endless, {})).rejects.toMatchObject({ code: 'quota-exceeded' })
    expect(session.connected).toBe(true)
  })
  it('reports refused uploads before any data is sent', async () => {
    const { session } = await start({ STOR: '553 Could not create file.' })
    const source = bufferStream('x')
    await expect(session.features.write!(file('/a'), source, {})).rejects.toMatchObject({ code: 'access-denied', path: '/a' })
    expect(source.destroyed).toBe(true)
  })
  it('skips data when the server cannot restart', async () => {
    const { session, server } = await start({ REST: '502 Not implemented.', RETR: (_, c) => c.send('0123456789') })
    expect((await readAll(await session.features.read(file('/a'), { offset: 3, length: 4 }))).toString()).toBe('3456')
    expect((await readAll(await session.features.read(file('/a'), { offset: 8 }))).toString()).toBe('89')
    expect(server.commands).toContain('REST 3')
  })
  it('does not carry an unused offset over to the next transfer', async () => {
    const { session, server } = await start({
      REST: async (position, c) => { c.state.rest = position; if (position !== '0') await new Promise(done => setTimeout(done, 100)); return '350 Ok.' },
      RETR: (_, c) => { const from = Number(c.state.rest ?? 0); c.state.rest = '0'; return c.send('0123456789'.slice(from)) },
    })
    const abort = new AbortController()
    const aborted = session.features.read(file('/a'), { offset: 5, signal: abort.signal })
    await expect.poll(() => server.commands).toContain('REST 5')
    abort.abort()
    await expect(aborted).rejects.toMatchObject({ code: 'canceled' })
    expect((await readAll(await session.features.read(file('/a')))).toString()).toBe('0123456789')
    expect((await readAll(await session.features.read(file('/a')))).toString()).toBe('0123456789')
    expect(server.commands.filter(c => c.startsWith('REST'))).toEqual(['REST 5', 'REST 0'])
  })
  it('ignores repeated preliminary replies', async () => {
    const { session } = await start({ RETR: (_, c) => { c.reply('125 Data connection open.'); return c.send('x') } })
    expect((await readAll(await session.features.read(file('/a')))).toString()).toBe('x')
  })
  it.each([0, 60])('accepts that the data connection of an empty file or folder is closed before the first reply (%i ms)', async wait => {
    const early = async (_: string, c: MockClient) => {
      const data = await c.data(), closed = once(data, 'close')
      data.resume().end()
      await closed
      await new Promise(done => setTimeout(done, wait))
      return ['150 Here it comes.', '226 Done.']
    }
    const { session } = await start({ RETR: early, LIST: early })
    expect((await readAll(await session.features.read(file('/empty')))).length).toBe(0)
    expect(await listAll(session, folder('/'))).toEqual([])
  })
  it('accepts servers that skip the preliminary reply', async () => {
    const { session } = await start({ RETR: async (_, c) => { (await c.data()).end(); return '226 Empty file.' } })
    expect(await readAll(await session.features.read(file('/a')))).toHaveLength(0)
  })
  it('switches to active mode after 425', async () => {
    const { session, server } = await start({ RETR: (_, c) => c.state.port ? '550 No such file.' : `425 Can't open data connection.`, PORT: (_, c) => { c.state.port = '1'; return '200 Ok.' } })
    await expect(session.features.read(file('/a'))).rejects.toMatchObject({ code: 'not-found' })
    expect(server.commands.some(c => c.startsWith('PORT 127,0,0,1,'))).toBe(true)
  })
})

describe('extensions', () => {
  const extended = {
    SYST: '215 UNIX Type: L8',
    FEAT: feat('HASH SHA-256;SHA-1*;MD5', 'XCRC', 'SITE UTIME', 'SITE SYMLINK', 'SITE RMDIR', 'MLST type*;size*;'),
    'SITE HELP': ['214-The following SITE commands are recognized (* =>\'s unimplemented)', ' CHMOD   CHGRP   CHOWN*', '214 Direct comments to root'],
    MLST: ['250-Begin', ' type=file;size=3; /x', '250 End'],
  }
  it('offers what the server announced', async () => {
    const { features } = (await start(extended)).session
    expect(features.delete?.recursive).toBe(true)
    expect(features.symlink).toBeDefined()
    expect(features.timestamps).toBeDefined()
    expect(features.permissions?.setGroup).toBeDefined()
    expect(features.permissions?.setOwner).toBeUndefined()
    const plain = (await start({ SYST: '215 Windows_NT' })).session.features
    expect(plain).not.toHaveProperty('permissions')
    expect(plain).not.toHaveProperty('timestamps')
    expect(plain).not.toHaveProperty('checksum')
    expect(plain).not.toHaveProperty('symlink')
  })
  it('calculates checksums', async () => {
    const sha256 = 'f0ad929cd259957e160ea442eb80986b5f01b9b4e3b5a4b7a0b8b5d0e7a1c2d3'
    const { session, server } = await start({ ...extended, 'OPTS HASH': '200 Ok', HASH: path => `213 SHA-256 0-49 ${sha256.toUpperCase()} ${path}`, XCRC: '250 XCRC successful: 1234ABC', STOR: async (_, c) => { await c.receive(); return '226 Ok' } })
    expect(await session.features.checksum!(file('/a b'))).toEqual({ algorithm: 'sha256', hash: sha256 })
    expect(server.commands).toContain('OPTS HASH SHA-256')
    expect(await session.features.checksum!(file('/a b'), 'crc32')).toEqual({ algorithm: 'crc32', hash: '01234abc' })
    expect(server.commands).toContain('XCRC "/a b"')
    expect(await session.features.checksum!(file('/a'), 'sha512')).toBeUndefined()
    await session.features.write!(file('/a'), bufferStream('x'), { checksum: { algorithm: 'sha256', hash: sha256 } })
    await expect(session.features.write!(file('/a'), bufferStream('x'), { checksum: { algorithm: 'sha256', hash: '0'.repeat(64) } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
  })
  it('uses SITE commands', async () => {
    const { session, server } = await start({
      ...extended, 'SITE UTIME': argument => argument.endsWith('UTC') ? '500 Syntax error.' : '200 Ok', 'SITE SYMLINK': '200 Ok', 'SITE RMDIR': '200 Ok', 'SITE CHGRP': '200 Ok',
      MLSD: (_, c) => c.send('type=OS.unix=slink:/t; l\r\n'),
    })
    await session.features.timestamps!.set(file('/x y'), { modified: Date.UTC(2024, 1, 29, 12, 34, 56) })
    expect(server.commands).toEqual(expect.arrayContaining(['SITE UTIME /x y 20240229123456 20240229123456 20240229123456 UTC', 'SITE UTIME 20240229123456 /x y']))
    expect(await session.features.symlink!(file('/l'), '/t')).toMatchObject({ path: '/l', type: 'symlink', linkTarget: '/t' })
    expect(server.commands).toContain('SITE SYMLINK /t /l')
    await expect(session.features.symlink!(file('/l l'), '/t')).rejects.toMatchObject({ code: 'invalid-filename' })
    await session.features.delete!.run([folder('/d')])
    expect(server.commands).toContain('SITE RMDIR /d')
    await session.features.permissions!.setGroup!(file('/x'), 'staff')
    expect(server.commands).toContain('SITE CHGRP staff /x')
  })
  it('withdraws MDTM as a way to set dates once it failed', async () => {
    const { session } = await start({ FEAT: feat('MDTM'), MDTM: '550 20240229123456 /x: No such file or directory.' })
    await expect(session.features.timestamps!.set(file('/x'), { modified: 0 })).rejects.toMatchObject({ code: 'unsupported' })
    expect(session.features.timestamps).toBeUndefined()
  })
  it('does not replace files by accident', async () => {
    const { session, server } = await start({ ...extended, RNFR: '350 Ready.', RNTO: '250 Ok.' })
    await expect(session.features.move!.run(file('/x'), file('/y'))).rejects.toMatchObject({ code: 'conflict' })
    expect(server.commands).not.toContain('RNTO /y')
  })
  it('keeps the old file when it cannot be replaced', async () => {
    const files = new Map([['/new', 'new'], ['/old', 'old']])
    const script = (replaceable: boolean) => ({
      ...extended, RNFR: (path: string, c: MockClient) => { c.state.from = path; return files.has(path) ? '350 Ready.' : '550 No such file.' },
      RNTO: (path: string, c: MockClient) => {
        const from = c.state.from!
        if (files.has(path)) return '550 File exists.'
        if (from === '/new' && !replaceable) return '550 Permission denied.'
        files.set(path, files.get(from)!)
        files.delete(from)
        return '250 Ok.'
      },
      DELE: (path: string) => { files.delete(path); return '250 Ok.' },
    })
    const denied = await start(script(false))
    await expect(denied.session.features.move!.run(file('/new'), file('/old'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
    expect([...files].sort()).toEqual([['/new', 'new'], ['/old', 'old']])
    const allowed = await start(script(true))
    await allowed.session.features.move!.run(file('/new'), file('/old'), { overwrite: true })
    expect([...files]).toEqual([['/old', 'new']])
  })
  it('finds files without MLST or a readable parent', async () => {
    const { session } = await start({ CWD: path => path === '/secret' ? '550 Permission denied.' : '550 Not found.', SIZE: path => path === '/secret/a' ? '213 42' : '550 No such file.', MDTM: '213 20240229123456' })
    expect(await session.features.stat(file('/secret/a'))).toEqual(makeItem('/secret/a', 'file', { size: 42, modified: Date.UTC(2024, 1, 29, 12, 34, 56) }))
  })
})

describe('unsafe situations', () => {
  const line = (name: string, kind = '-') => `${kind}rw-r--r--   1 duck  staff   3 Jan  5  2020 ${name}`

  describe('resumed uploads', () => {
    /** Keeps one file like servers do: STOR truncates unless REST was sent, and never shortens a file after REST. */
    const storage = (content: string | undefined, o: { ignoreRest?: boolean; size?: boolean } = {}) => {
      const file = { content }
      const store = async (c: MockClient, from: number) => { const data = await c.receive(); const old = file.content ?? ''; file.content = from < 0 ? data : old.slice(0, from) + data + old.slice(from + data.length); return '226 Ok.' }
      return { file, handlers: {
        SIZE: () => file.content === undefined ? '550 No such file.' : `213 ${file.content.length}`,
        'LIST -a': (_: string, c: MockClient) => c.send(file.content === undefined ? `${line('.', 'd')}\r\n` : `-rw-r--r-- 1 a b ${file.content.length} Jan  5  2020 a\r\n`),
        REST: (position: string, c: MockClient) => { c.state.rest = position; return '350 Ok.' },
        APPE: (_: string, c: MockClient) => store(c, file.content?.length ?? 0),
        STOR: (_: string, c: MockClient) => { const from = Number(c.state.rest ?? 0); c.state.rest = '0'; return store(c, from && !o.ignoreRest ? from : -1) },
      } }
    }
    const resume = async (content: string | undefined, offset: number, data: string, o?: Parameters<typeof storage>[1]) => {
      const { file: stored, handlers } = storage(content, o)
      const { session } = await start(handlers)
      const error = await session.features.write!(file('/a'), bufferStream(data), { append: true, offset, size: data.length }).then(() => undefined, e => e)
      return { error, content: stored.content }
    }
    it('continues where the file ends', async () => {
      expect(await resume('0123', 4, '4567')).toEqual({ error: undefined, content: '01234567' })
      expect(await resume('0123xx', 4, '4567')).toEqual({ error: undefined, content: '01234567' })
    })
    it('starts again when the file has vanished or shrunk', async () => {
      expect(await resume(undefined, 4, '4567')).toEqual({ error: expect.objectContaining({ code: 'conflict', status: 'resume:0' }), content: undefined })
      expect(await resume('01', 4, '4567')).toEqual({ error: expect.objectContaining({ code: 'conflict', status: 'resume:0' }), content: '01' })
    })
    it('starts again when a rest of the old content would remain', async () => {
      expect(await resume('0123xxxxxx', 4, '45')).toEqual({ error: expect.objectContaining({ code: 'conflict', status: 'resume:0' }), content: '0123xxxxxx' })
    })
    it('notices servers that ignore the position', async () => {
      expect((await resume('0123xx', 4, '4567', { ignoreRest: true })).error).toMatchObject({ code: 'conflict', status: 'resume:0' })
    })
    it('does not ask a server again that replaces files instead of appending to them', async () => {
      // `rclone serve ftp` confirms APPE although it keeps only the new part.
      const { file: stored, handlers } = storage('0123')
      const { session, server } = await start({ ...handlers, APPE: async (_, c) => { stored.content = await c.receive(); return '226 OK, received 4 bytes' } })
      const append = () => session.features.write!(file('/a'), bufferStream('4567'), { append: true, offset: 4, size: 4 })
      await expect(append()).rejects.toMatchObject({ code: 'conflict', status: 'resume:0' })
      await expect(append()).rejects.toMatchObject({ code: 'unsupported' })
      expect(server.commands.filter(c => c.startsWith('APPE'))).toHaveLength(1)
    })
    it('reports servers that do not allow it as such', async () => {
      const { session } = await start({ SIZE: '213 4', APPE: '451 /a: Append/Restart not permitted, try again' })
      await expect(session.features.write!(file('/a'), bufferStream('4567'), { append: true, offset: 4, size: 4 })).rejects.toMatchObject({ code: 'unsupported' })
    })
  })

  it('does not mistake a prompt confirmation for a refusal', async () => {
    let confirm: (r: Reply) => void
    const final = new Promise<Reply>(resolve => { confirm = resolve })
    const socket = new Duplex({ read() { /* nothing arrives */ }, write: (_chunk, _encoding, done) => done(), final(done) { confirm({ code: 226, lines: [], text: '', guessed: false }); setTimeout(done, 30) } })
    const transfer: Transfer = { socket, final: () => final, finish: async () => { await final }, fail: async e => e as BackendError, drop: () => socket.destroy() }
    expect(await upload(transfer, bufferStream('data'), 1000)).toBe(4)
  })
  it('breaks the connection when an upload fails, so that the server does not take the rest for a complete file', async () => {
    const ends: string[] = []
    const { session } = await start({ STOR: async (_, c) => {
      c.reply('150 Ok.')
      const s = await c.data()
      const end = await new Promise<string>(done => { s.on('data', () => undefined); s.once('end', () => done('end')); s.once('error', () => done('reset')) })
      ends.push(end)
      return end === 'end' ? '226 Ok.' : '426 Aborted.'
    } })
    const source = (end: () => Promise<void>) => Readable.from((async function* () { yield Buffer.alloc(1000); await new Promise(done => setTimeout(done, 50)); await end() })(), { objectMode: false })
    await expect(session.features.write!(file('/a'), source(async () => { throw new Error('disk') }), {})).rejects.toMatchObject({ code: 'local-io' })
    const abort = new AbortController()
    await expect(session.features.write!(file('/a'), source(async () => { abort.abort(); await new Promise(done => setTimeout(done, 200)) }), { signal: abort.signal })).rejects.toMatchObject({ code: 'canceled' })
    await expect.poll(() => ends).toEqual(['reset', 'reset'])
  })

  it('does not replace another file when only the case of a name changes', async () => {
    const list = (...names: string[]) => ({ 'LIST -a': (_: string, c: MockClient) => c.send(['.', ...names].map(n => `${line(n)}\r\n`).join('')), RNFR: '350 Ready.', RNTO: '250 Ok.' })
    const sensitive = await start(list('a.txt', 'A.TXT'))
    await expect(sensitive.session.features.move!.run(file('/a.txt'), file('/A.TXT'))).rejects.toMatchObject({ code: 'conflict' })
    expect(sensitive.server.commands).not.toContain('RNTO /A.TXT')
    const insensitive = await start({ ...list('a.txt'), RNTO: (_, c) => { c.state.done = '1'; return '250 Ok.' }, 'LIST -a': (_, c) => c.send(`${line('.')}\r\n${line(c.state.done ? 'A.TXT' : 'a.txt')}\r\n`) })
    expect(await insensitive.session.features.move!.run(file('/a.txt'), file('/A.TXT'))).toMatchObject({ path: '/A.TXT' })
  })
  it('never moves a folder out of the way of a file', async () => {
    const { session, server } = await start({ RNFR: '350 Ready.', RNTO: '550 Is a directory.', 'LIST -a': (_, c) => c.send(`${line('.', 'd')}\r\n${line('a')}\r\n${line('b', 'd')}\r\n`) })
    await expect(session.features.move!.run(file('/a'), file('/b'), { overwrite: true })).rejects.toMatchObject({ name: 'BackendError', path: '/b' })
    expect(server.commands).not.toContain('RNFR /b')
  })

  it('reports why a file cannot be renamed when nothing is in its way', async () => {
    const { session } = await start({ RNFR: '350 Ready.', RNTO: '553 Permission denied.', 'LIST -a': (_, c) => c.send(`${line('.', 'd')}\r\n${line('a')}\r\n`) })
    await expect(session.features.move!.run(file('/a'), file('/b'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied', status: 553 })
  })

  it('does not leave the deletion of folders with ambiguous names to the server', async () => {
    // ProFTPD takes SITE commands apart at blanks: `a  b` would delete the folder `a b`.
    const listing: Record<string, string[]> = { '/a  b': [line('x'), line('sub', 'd'), line('link -> /srv', 'l')], '/a  b/sub': [line('y')] }
    const { session, server } = await start({
      'SITE HELP': '214 RMDIR', 'SITE RMDIR': '200 Ok.', CWD: (path, c) => { c.state.cwd = path; return '250 Ok.' }, DELE: '250 Ok.', RMD: '250 Ok.',
      'LIST -a': (_, c) => c.send([line('.', 'd'), ...listing[c.state.cwd!] ?? []].map(l => `${l}\r\n`).join('')),
    })
    const deleted: string[] = []
    await session.features.delete!.run([folder('/a  b')], { onDeleted: i => deleted.push(i.path) })
    expect(server.commands.filter(c => /^(SITE RMDIR|DELE|RMD)/.test(c))).toEqual(['DELE /a  b/x', 'DELE /a  b/sub/y', 'RMD /a  b/sub', 'DELE /a  b/link', 'RMD /a  b'])
    expect(deleted).toEqual(['/a  b'])
  })
  it('does not change the attributes of files with ambiguous names through SITE', async () => {
    const { session, server } = await start({ 'SITE HELP': '214 CHMOD CHGRP UTIME', SITE: '200 Ok.' })
    for (const name of ['/a  b', '/a ', '/a "b"']) {
      await expect(session.features.permissions!.set(file(name), 0o644)).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(session.features.permissions!.setGroup!(file(name), 'staff')).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(session.features.timestamps!.set(file(name), { modified: 0 })).rejects.toMatchObject({ code: 'invalid-filename' })
    }
    expect(server.commands.filter(c => /^SITE (CHMOD|CHGRP|UTIME)/.test(c))).toEqual([])
    await session.features.permissions!.set(file('/a b'), 0o644)
  })
  it('removes directory links of Windows without their targets', async () => {
    const { session, server } = await start({ SYST: '215 Windows_NT', DELE: '550 Access is denied.', RMD: '250 Ok.' })
    await session.features.delete!.run([{ path: '/junction', type: 'symlink' }])
    expect(server.commands.slice(-2)).toEqual(['DELE /junction', 'RMD /junction'])
    const unix = await start({ SYST: '215 UNIX Type: L8', DELE: '550 Permission denied.', RMD: '250 Ok.' })
    await expect(unix.session.features.delete!.run([{ path: '/link', type: 'symlink' }])).rejects.toMatchObject({ code: 'access-denied' })
    expect(unix.server.commands).not.toContain('RMD /link')
  })

  it('shows hidden files of servers that leave them out of STAT', async () => {
    // vsftpd has no MLSD, and lists dot files only with the option `-a`.
    const { session, server } = await start({ FEAT: feat('SIZE'), STAT: argument => ['213-Status follows:', ...argument.startsWith('-a ') ? [line('.', 'd'), line('..', 'd'), line('.htaccess')] : [], line('a.txt'), '213 End of status'] })
    expect((await listAll(session, folder('/x'))).map(i => i.name)).toEqual(['.htaccess', 'a.txt'])
    expect(server.commands).toContain('STAT -a /x')
    expect(server.commands).not.toContain('PASV')
  })
  it('does not trust an empty answer to LIST -a', async () => {
    const { session } = await start({ 'LIST -a': (_, c) => c.send('total 0\r\n'), LIST: (_, c) => c.send(`${line('a.txt')}\r\n`) })
    expect((await listAll(session, folder('/x'))).map(i => i.name)).toEqual(['a.txt'])
  })

  it('opens data connections to the server itself only, unless another computer is allowed', async () => {
    const attempt = async (verify: string) => {
      const targets: string[] = []
      const connector = createConnector({ trust: { verify: async () => true }, timeout: 5000 })
      const redirecting: Connector = { ...connector, connect: async o => {
        targets.push(o.host)
        return Object.defineProperty(await connector.connect({ ...o, host: '127.0.0.1' }), 'remoteAddress', { value: '198.51.100.7' })
      } }
      const { session } = await start({ PASV: async (_, c) => (await c.pasv()).replace('127,0,0,1', '203,0,113,9'), RETR: (_, c) => c.send('x') }, { context: { connector: redirecting, options: { 'ftp.datachannel.verify': verify } } })
      expect((await readAll(await session.features.read(file('/a')))).toString()).toBe('x')
      return targets.at(-1)
    }
    expect(await attempt('true')).toBe('198.51.100.7')
    expect(await attempt('false')).toBe('203.0.113.9')
  })
  it('refuses commands that change the format of transfers', async () => {
    const { session } = await start({ MODE: '200 Ok.', STRU: '200 Ok.' })
    for (const command of ['MODE Z', 'stru R']) await expect(session.features.command!(command, () => undefined)).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('limits what a server can make it remember', async () => {
    const flood = await start({ RETR: (_, c) => { c.reply('150 Ok.', ...Array.from({ length: 5000 }, () => '200 More')) } })
    await expect(readAll(await flood.session.features.read(file('/a')))).rejects.toMatchObject({ code: 'interoperability' })
    const endless = await start({ LIST: (_, c) => c.send('x'.repeat(3_000_000)) })
    await expect(listAll(endless.session, folder('/'))).rejects.toMatchObject({ code: 'interoperability', message: expect.stringContaining('too long') })
  })
  it('recognises missing files from the code 551', async () => {
    const { session } = await start({ RETR: '551 File not available' })
    await expect(session.features.read(file('/a'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('ends an operation when the server says 421', async () => {
    const { session } = await start({ RETR: async (_, c) => { c.reply('150 Ok.'); (await c.data()).write('part'); return '421 Timeout.' } })
    await expect(readAll(await session.features.read(file('/a')))).rejects.toMatchObject({ code: 'connection-lost', status: 421, message: 'Timeout.' })
    expect(session.connected).toBe(false)
  })
  it('forgets the bytes of a name once it is spelled in UTF-8', () => {
    const codec = new NameCodec('UTF-8', new Map())
    codec.remember('/caf\u00e9', 'caf\u00e9', codec.decode(Buffer.from('caf\u00e9', 'latin1')))
    expect(codec.encodePath('/caf\u00e9').toString('latin1')).toBe('/caf\u00e9')
    codec.remember('/caf\u00e9', 'caf\u00e9', codec.decode(Buffer.from('caf\u00e9')))
    expect(codec.encodePath('/caf\u00e9').toString()).toBe('/caf\u00e9')
  })
  it('reads the hash and not the name of a file', async () => {
    const [hash, name] = ['a'.repeat(64), 'b'.repeat(64)]
    const { session } = await start({ FEAT: feat('HASH SHA-256*'), OPTS: '200 Ok.', HASH: `213 SHA-256 0-3 ${hash} ${name}` })
    expect(await session.features.checksum!(file(`/dir/${name}`))).toEqual({ algorithm: 'sha256', hash })
  })
  it('creates a folder even when its permissions cannot be set', async () => {
    const { session } = await start({ MKD: '257 Created.', 'LIST -a': (_, c) => c.send(`${line('.', 'd')}\r\n${line('d', 'd')}\r\n`) })
    expect(await session.features.mkdir!(folder('/d'), { mode: 0o700 })).toMatchObject({ path: '/d', type: 'directory' })
  })
  it('has large files started again when the server cannot restart', async () => {
    // Every segment of a download would transfer all the bytes before it.
    const { session, server } = await start({ REST: '502 Not implemented.', RETR: (_, c) => c.send('0123456789') })
    await expect(session.features.read(file('/a'), { offset: 5 * 1024 * 1024, length: 100 })).rejects.toMatchObject({ code: 'unsupported' })
    expect(server.commands.some(c => c.startsWith('RETR'))).toBe(false)
    expect((await readAll(await session.features.read(file('/a'), { offset: 8 }))).toString()).toBe('89')
  })
  it('does not report confirmed changes as failures in folders that cannot be listed', async () => {
    const { session } = await start({ CWD: '550 Permission denied.', RNFR: '350 Ready.', RNTO: '250 Ok.', MKD: '257 Created.', SIZE: '550 Permission denied.' })
    expect(await session.features.move!.run(file('/in/a.part'), file('/in/a'), { overwrite: true })).toMatchObject({ path: '/in/a', type: 'file' })
    expect(await session.features.mkdir!(folder('/in/d'))).toMatchObject({ path: '/in/d', type: 'directory' })
  })
  it('says where the old file is when it cannot be put back', async () => {
    let renames = 0
    const { session } = await start({ RNFR: '350 Ready.', RNTO: () => ++renames === 2 ? '250 Ok.' : '550 Access is denied.', 'LIST -a': (_, c) => c.send(['a', 'b'].map(n => `${line(n)}\r\n`).join('')) })
    await expect(session.features.move!.run(file('/a'), file('/b'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied', message: expect.stringMatching(/previous file is now called b\.\w+~/) })
  })
  it('does not have folder names expanded as patterns by STAT', async () => {
    const { session, server } = await start({ FEAT: feat('SIZE'), STAT: ['213-Status:', line('.', 'd'), line('foreign.txt'), '213 End'], 'LIST -a': (_, c) => c.send(`${line('own.txt')}\r\n`) })
    for (const name of ['/a[1]', '/a*', '/a?', '/{a,b}']) expect((await listAll(session, folder(name))).map(i => i.name)).toEqual(['own.txt'])
    expect(server.commands.some(c => c.startsWith('STAT'))).toBe(false)
  })
  it('checks the bytes of a command and not only its characters', async () => {
    // U+0A0D consists of a line feed and a carriage return in UTF-16.
    const control = new ControlConnection(new Duplex({ read() { /* silent */ }, write: (_c, _e, done) => done() }), { codec: new NameCodec('UTF-8', new Map()), transcript: () => undefined, timeout: 1000, onClosed: () => undefined })
    expect(() => control.send('DELE', { text: '\u0a0d', bytes: Buffer.from('\u0a0d', 'utf16le') })).toThrow(expect.objectContaining({ code: 'invalid-argument' }))
    control.destroy()
  })
  it('refuses names that have no encoding', () => {
    // Two such names would become the same one.
    expect(() => new NameCodec('UTF-8', new Map()).encode('a\ud800')).toThrow(expect.objectContaining({ code: 'invalid-filename' }))
  })
  it('hides a password that the server repeats', async () => {
    const server = await mockServer({ PASS: argument => `530 Cannot understand PASS ${argument}` })
    cleanups.push(() => server.close())
    const { session, context } = createSession('ftp', { port: server.port })
    await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(JSON.stringify([context.lines, context.prompts])).not.toContain('quack')
    expect(context.prompts[0]!.reason).toBe('Cannot understand PASS ********')
  })
  it('uses only the listing commands that are enabled', async () => {
    const used = async (options: Record<string, string>) => {
      const { session, server } = await start({ FEAT: feat('MLST type*;') }, { context: { options } })
      await listAll(session, folder('/')).catch(() => undefined)
      return server.commands.filter(c => /^(MLSD|STAT|LIST)/.test(c))
    }
    expect(await used({})).toEqual(['MLSD', 'STAT -a /', 'STAT /', 'LIST -a', 'LIST'])
    expect(await used({ 'ftp.command.mlsd': 'false', 'ftp.command.stat': 'false', 'ftp.command.lista': 'false' })).toEqual(['LIST'])
  })
  it('withdraws the permissions when the server does not know SITE CHMOD', async () => {
    const { session } = await start({ SITE: `500 'SITE CHMOD' not understood.` })
    await expect(session.features.permissions!.set(file('/a'), 0o644)).rejects.toMatchObject({ code: 'unsupported' })
    expect(session.features.permissions).toBeUndefined()
  })
})
