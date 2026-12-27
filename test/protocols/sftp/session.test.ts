import { createHash, randomBytes } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect as connectSocket, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import ssh2 from 'ssh2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ArchiveFormat, Checksum, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import type { TestContext } from '../../support/context.ts'
import { available, connect, opensshSftpServer, posixPath, posixShell, python, startServer, temporaryFolder } from './server.ts'
import type { TestServer } from './server.ts'

const md5 = (data: Buffer) => createHash('md5').update(data).digest('hex')
const user = { username: 'user', password: 'secret' }

describe.skipIf(!available || !opensshSftpServer || !posixShell)('SFTP operations with OpenSSH', () => {
  const temporary = temporaryFolder('session')
  const root = posixPath(temporary.path)
  const local = (name: string) => join(temporary.path, name)
  const at = (name: string) => `${root}/${name}`
  let server: TestServer
  let session: Session
  let context: TestContext
  const put = (name: string, data: string | Buffer) => session.features.write!(file(at(name)), bufferStream(data), { size: data.length })
  const text = async (name: string) => (await readAll(await session.features.read(file(at(name))))).toString()
  beforeAll(async () => {
    // Git for Windows has no `zip`. This one accepts exactly the arguments that Info-ZIP documents for the purpose.
    mkdirSync(local('.tools'))
    writeFileSync(local('.tools/zip.py'), [
      'import os, sys, zipfile', 'flags, target, *names = sys.argv[1:]', 'assert flags == "-qry" and names and not any(n.startswith("-") for n in names)',
      'if not all(os.path.lexists(n) for n in names): sys.exit("zip warning: name not matched: No such file")',
      'def add(z, name):', '  info = zipfile.ZipInfo.from_file(name)', '  info.create_system = 3 # Unix', '  info.external_attr = (0o40755 if info.is_dir() else 0o100644) << 16', '  z.writestr(info, b"" if info.is_dir() else open(name, "rb").read())',
      'with zipfile.ZipFile(target, "x") as z:', '  for n in names:', '    add(z, n)', '    for folder, _, files in os.walk(n):', '      for f in files: add(z, os.path.join(folder, f))',
    ].join('\n'))
    writeFileSync(local('.tools/zip'), `#!/bin/sh\nflags=$1; target=$2; shift 2\ncommand -v cygpath >/dev/null && target=$(cygpath -m "$target")\nexec '${posixPath(python!)}' '${local('.tools/zip.py').replaceAll('\\', '/')}' "$flags" "$target" "$@"\n`, { mode: 0o755 })
    // The Git for Windows on the machines of GitHub lacks `unzip` as well.
    if (process.platform === 'win32' && !existsSync('C:\\Program Files\\Git\\usr\\bin\\unzip.exe')) {
      writeFileSync(local('.tools/unzip.py'), ['import re, sys, zipfile', 'flags, archive = sys.argv[1:]', 'assert flags == "-oq"', 'zipfile.ZipFile(re.sub(r"\\[(.)\\]", r"\\1", archive)).extractall(".")'].join('\n'))
      writeFileSync(local('.tools/unzip'), `#!/bin/sh\nexec '${posixPath(python!)}' '${local('.tools/unzip.py').replaceAll('\\', '/')}' "$@"\n`, { mode: 0o755 })
    }
    server = await startServer({ root: temporary.path, tools: local('.tools'), sftpServer: opensshSftpServer, shell: posixShell, options: { server_version: 'OpenSSH_10.2' } })
    ;({ session, context } = await connect(server.port))
  })
  afterAll(async () => { await session?.close(); await server?.stop(); await temporary.remove() })

  it('finds the home folder', async () => {
    expect(await session.features.home()).toEqual(folder(root))
    expect(session.concurrent).toBe(true)
  })
  it('lists large folders with owners', async () => {
    mkdirSync(local('many'))
    for (let i = 0; i < 700; i++) writeFileSync(local(`many/f${i}`), '')
    const items = await listAll(session, folder(at('many')))
    expect(new Set(items.map(i => i.name)).size).toBe(700)
    expect(items).toHaveLength(700)
    const { owner, group } = items[0]!.attributes
    expect(owner).toMatch(/\D/)
    // The same names without a listing.
    const other = await connect(server.port)
    expect((await other.session.features.stat(file(at('many/f1')))).attributes).toMatchObject({ owner, group })
    await other.session.close()
  })
  it('resolves symbolic links', async () => {
    mkdirSync(local('links/folder'), { recursive: true })
    await put('links/target.txt', 'target')
    const { symlink } = session.features
    expect(await symlink!(file(at('links/to-file')), 'target.txt')).toMatchObject({ type: 'symlink', linkTarget: 'target.txt', linkTargetType: 'file' })
    await symlink!(file(at('links/to-folder')), at('links/folder'))
    await expect(symlink!(file(at('links/to-file')), 'other')).rejects.toMatchObject({ code: 'conflict' })
    const items = Object.fromEntries((await listAll(session, folder(at('links')))).map(i => [i.name, i]))
    expect(items['to-file']).toMatchObject({ type: 'symlink', linkTarget: 'target.txt', linkTargetType: 'file', attributes: { size: 6 } })
    expect(items['to-folder']).toMatchObject({ type: 'symlink', linkTarget: at('links/folder'), linkTargetType: 'directory' })
    expect(items.folder!.type).toBe('directory')
    expect(await text('links/to-file')).toBe('target')
    await session.features.delete!.run([items['to-file']!, items['to-folder']!])
    expect(existsSync(local('links/target.txt'))).toBe(true)
    await put('links/gone.txt', '')
    await symlink!(file(at('links/broken')), 'gone.txt')
    await session.features.delete!.run([file(at('links/gone.txt'))])
    const broken = await session.features.stat(file(at('links/broken')))
    expect(broken).toMatchObject({ type: 'symlink', linkTarget: 'gone.txt' })
    expect(broken.linkTargetType).toBeUndefined()
  })
  it('transfers large files in parallel', async () => {
    const files = [randomBytes(9_000_001), randomBytes(5_000_000)]
    await Promise.all(files.map((data, i) => put(`large${i}`, data)))
    for (const [i, data] of files.entries()) expect(md5(readFileSync(local(`large${i}`)))).toBe(md5(data))
    const read = await Promise.all(files.map(async (_, i) => readAll(await session.features.read(file(at(`large${i}`))))))
    expect(read.map(md5)).toEqual(files.map(md5))
    const range = await readAll(await session.features.read(file(at('large0')), { offset: 1_234_567, length: 3_000_000 }))
    expect(md5(range)).toBe(md5(files[0]!.subarray(1_234_567, 4_234_567)))
    expect((await readAll(await session.features.read(file(at('large0')), { offset: 9_000_001 }))).length).toBe(0)
  })
  it('appends to interrupted uploads', async () => {
    const data = randomBytes(700_000)
    await put('resume.bin', data.subarray(0, 400_000))
    const { write } = session.features
    await write!(file(at('resume.bin')), bufferStream(data.subarray(300_000)), { append: true, offset: 300_000, size: 400_000 })
    expect(md5(readFileSync(local('resume.bin')))).toBe(md5(data))
    // A longer file is cut at the offset.
    await write!(file(at('resume.bin')), bufferStream('end'), { append: true, offset: 10 })
    expect(readFileSync(local('resume.bin')).equals(Buffer.concat([data.subarray(0, 10), Buffer.from('end')]))).toBe(true)
    await write!(file(at('resume.bin')), bufferStream('!'), { append: true })
    expect(readFileSync(local('resume.bin')).length).toBe(14)
  })
  it('sets the date while writing', async () => {
    const modified = Date.UTC(2021, 5, 4, 3, 2, 1)
    const result = await session.features.write!(file(at('dated.txt')), bufferStream('dated'), { size: 5, modified, mode: 0o640 })
    expect(result).toMatchObject({ ref: file(at('dated.txt')), attributes: { size: 5, modified } })
    expect((await session.features.stat(file(at('dated.txt')))).attributes.modified).toBe(modified)
  })
  it('rejects incomplete sources and unknown parents', async () => {
    const { write, mkdir } = session.features
    await expect(write!(file(at('short')), bufferStream('abc'), { size: 4 })).rejects.toMatchObject({ code: 'interoperability' })
    await expect(write!(file(at('no/such/file')), bufferStream('abc'), { size: 3 })).rejects.toMatchObject({ code: 'not-found' })
    await expect(write!(file(at('broken')), Readable.from((async function* () { yield Buffer.from('a'); throw new Error('disk failed') })()), {})).rejects.toMatchObject({ name: 'BackendError', message: 'disk failed' })
    await mkdir!(folder(at('twice')))
    await expect(mkdir!(folder(at('twice')))).rejects.toMatchObject({ code: 'conflict' })
    await expect(mkdir!(folder(at('no/such')))).rejects.toMatchObject({ code: 'not-found' })
    await expect(mkdir!(folder(at('nul\0')))).rejects.toMatchObject({ code: 'invalid-filename' })
  })
  it('does not overwrite by accident', async () => {
    const { move, copy, delete: del } = session.features
    await put('one', '1'); await put('two', '2')
    await expect(move!.run(file(at('one')), file(at('two')))).rejects.toMatchObject({ code: 'conflict' })
    await expect(copy!.run(file(at('one')), file(at('two')))).rejects.toMatchObject({ code: 'conflict' })
    await expect(copy!.run(file(at('one')), file(at('one')), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(await text('two')).toBe('2')
    await copy!.run(file(at('one')), file(at('two')), { overwrite: true })
    expect(await text('two')).toBe('1')
    mkdirSync(local('full')); await put('full/file', '')
    await expect(del!.run([folder(at('full'))])).rejects.toMatchObject({ code: 'conflict' })
    await expect(del!.run([file(at('full/none'))])).rejects.toMatchObject({ code: 'not-found' })
  })
  it('copies folders on the server', async () => {
    mkdirSync(local("it's a folder/sub"), { recursive: true })
    await put("it's a folder/sub/ü $(x) `y`.txt", 'deep')
    const { copy } = session.features
    expect(copy!.recursive).toBe(true)
    expect(await copy!.run(folder(at("it's a folder")), folder(at('copy of it')))).toMatchObject({ type: 'directory', name: 'copy of it' })
    expect(await text('copy of it/sub/ü $(x) `y`.txt')).toBe('deep')
    await copy!.run(folder(at("it's a folder/sub")), folder(at('copy of it')), { overwrite: true })
    expect((await listAll(session, folder(at('copy of it')))).map(i => i.name)).toEqual(['ü $(x) `y`.txt'])
  })
  it('never loses the source or the old target', async () => {
    const { copy, move } = session.features
    mkdirSync(local('nest/inner'), { recursive: true }); await put('nest/inner/precious', 'precious'); await put('nest/plain', 'plain')
    await expect(copy!.run(folder(at('nest/inner')), folder(at('nest')), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    await expect(copy!.run(folder(at('nest')), folder(at('nest/inner/new')), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    await expect(copy!.run(file(at('nest/plain')), folder(at('nest/inner')), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    await expect(copy!.run(folder(at('nest/nowhere')), folder(at('nest/inner')), { overwrite: true })).rejects.toMatchObject({ code: 'not-found' })
    // A link to the source must not be written through.
    await session.features.symlink!(file(at('nest/link')), 'plain')
    await copy!.run(file(at('nest/plain')), file(at('nest/link')), { overwrite: true })
    expect((await session.features.stat(file(at('nest/link')))).type).toBe('file')
    await expect(move!.run(file(at('nest/nowhere')), file(at('nest/plain')), { overwrite: true })).rejects.toMatchObject({ code: 'not-found' })
    expect((await listAll(session, folder(at('nest')))).map(i => i.name).sort()).toEqual(['inner', 'link', 'plain'])
    expect([await text('nest/inner/precious'), await text('nest/plain')]).toEqual(['precious', 'plain'])
  })
  it('distinguishes names that only differ in case', async () => {
    const { copy, move } = session.features
    await put('Case.txt', 'content')
    const insensitive = existsSync(local('CASE.TXT'))
    if (insensitive) for (const overwrite of [false, true]) await expect(copy!.run(file(at('Case.txt')), file(at('CASE.txt')), { overwrite })).rejects.toMatchObject({ code: 'conflict' })
    expect(await text('Case.txt')).toBe('content')
    await move!.run(file(at('Case.txt')), file(at('CASE.txt')))
    expect((await listAll(session, folder(root))).map(i => i.name).filter(n => /^case\.txt$/i.test(n))).toEqual(['CASE.txt'])
    expect(await text('CASE.txt')).toBe('content')
  })
  it('reports free space', async () => {
    const quota = await session.features.quota!()
    expect(quota.used).toBeGreaterThan(0)
    expect(quota.available).toBeGreaterThan(0)
    await expect(session.features.quota!({ path: folder(at('nowhere')) })).rejects.toMatchObject({ code: 'not-found' })
  })
  it('changes owner and group', async () => {
    await put('owned', '')
    const { attributes } = await session.features.stat(file(at('owned')))
    // Other owners need privileges; these requests are complete with the numbers learned before.
    await session.features.permissions!.setOwner!(file(at('owned')), attributes.owner!)
    await session.features.permissions!.setGroup!(file(at('owned')), attributes.group!)
    await expect(session.features.permissions!.setOwner!(file(at('owned')), 'no-such-user')).rejects.toMatchObject({ code: expect.stringMatching(/interoperability|invalid-argument/) })
  })

  describe('cancellation', () => {
    it('stops reading', async () => {
      await put('cancel.bin', Buffer.alloc(8_000_000))
      const controller = new AbortController()
      const stream = await session.features.read(file(at('cancel.bin')), { signal: controller.signal })
      await expect((async () => { for await (const _ of stream) controller.abort() })()).rejects.toMatchObject({ code: 'canceled' })
      expect(stream.destroyed).toBe(true)
      await session.ping!()
    })
    it('stops writing, even when the source is silent', async () => {
      const source = new Readable({ read() {} })
      source.push(Buffer.alloc(100_000))
      const writing = session.features.write!(file(at('partial.bin')), source, { signal: AbortSignal.timeout(300) })
      await expect(writing).rejects.toMatchObject({ code: 'canceled' })
      expect(source.destroyed).toBe(true)
      await session.ping!()
    })
    it('stops commands and listings', async () => {
      const started = Date.now()
      await expect(session.features.command!('sleep 5', () => {}, { signal: AbortSignal.timeout(300) })).rejects.toMatchObject({ code: 'canceled' })
      expect(Date.now() - started).toBeLessThan(3000)
      const controller = new AbortController()
      const listing = (async () => { for await (const _ of session.features.list(folder(at('many')), { signal: controller.signal })) controller.abort() })()
      await expect(listing).rejects.toMatchObject({ code: 'canceled' })
      await session.ping!()
    })
  })

  describe('commands', () => {
    const run = async (command: string, cwd?: string) => { const lines: string[] = []; await session.features.command!(command, l => lines.push(l), cwd ? { cwd: folder(cwd) } : {}); return lines }
    it('returns output line by line', async () => {
      expect(await run('pwd; printf "a\\nb"')).toEqual([root, 'a', 'b'])
      mkdirSync(local("it's cwd"))
      expect(await run('pwd', at("it's cwd"))).toEqual([at("it's cwd")])
      expect(await run('echo ü')).toEqual(['ü'])
      const failed = await run('echo problem >&2; exit 3')
      expect(failed).toEqual(['problem', 'Exit status 3'])
    })
    it('calculates checksums', async () => {
      const name = "sum's $HOME \\ü \n\"x\".txt"
      // Backslashes separate folders for the programs of Git for Windows.
      const path = process.platform === 'win32' ? name.replace('\\', '') : name
      await put(path, 'checksum')
      const hash = (a: string): Checksum => ({ algorithm: a as 'md5', hash: createHash(a).update('checksum').digest('hex') })
      const { checksum } = session.features
      expect(await checksum!(file(at(path)))).toEqual(hash('sha256'))
      for (const a of ['md5', 'sha1', 'sha384', 'sha512'] as const) expect(await checksum!(file(at(path)), a)).toEqual(hash(a))
      expect(await checksum!(file(at(path)), 'crc32c')).toBeUndefined()
      await expect(checksum!(file(at('nowhere')))).rejects.toMatchObject({ code: 'not-found' })
    })
    it.each<ArchiveFormat>(['tar', 'tar.gz', 'tar.bz2', 'zip'])('creates and expands %s archives', async format => {
      const { archive } = session.features
      expect(archive!.formats).toContain(format)
      const base = `archive [${format}]'s`
      mkdirSync(local(`${base}/-dir/sub`), { recursive: true })
      await put(`${base}/-dir/sub/ü.txt`, 'inner'); await put(`${base}/-rf *.txt`.replace('*', process.platform === 'win32' ? '' : '*'), 'outer')
      const items = await listAll(session, folder(at(base)))
      const target = file(at(`${base}/all of it.${format}`))
      await archive!.create(items, target, format)
      // An existing archive is replaced.
      await archive!.create(items, target, format)
      expect(archive!.canExpand(target)).toBe(true)
      mkdirSync(local(`${base}/out`))
      const moved = await session.features.move!.run(target, file(at(`${base}/out/x[1].${format}`)))
      // Would match the name above as well.
      await put(`${base}/out/x1.${format}`, 'not an archive')
      await archive!.expand(moved)
      expect((await listAll(session, folder(at(`${base}/out`)))).map(i => i.name).sort()).toEqual([...items.map(i => i.name), `x1.${format}`, `x[1].${format}`].sort())
      expect(await text(`${base}/out/-dir/sub/ü.txt`)).toBe('inner')
      // A failure costs neither the old archive nor leaves half a new one.
      await put(`${base}/kept.${format}`, 'previous')
      await expect(archive!.create([items[0]!, file(at('nowhere'))], file(at(`${base}/kept.${format}`)), format)).rejects.toMatchObject({ code: 'not-found' })
      expect(await text(`${base}/kept.${format}`)).toBe('previous')
      expect((await listAll(session, folder(at(base)))).filter(i => i.name.endsWith('.tmp'))).toEqual([])
    })
    it('recognises archives by name', () => {
      const { canExpand } = session.features.archive!
      expect(['a.tgz', 'a.TBZ2', 'a.tar', 'a.zip', 'a.gz', 'a.txt'].map(n => canExpand(file(at(n))))).toEqual([true, true, true, true, false, false])
    })
  })

  it('is fast on slow lines', async () => {
    // 40 ms round trip: one request at a time would need more than 5 s for 4 MB.
    const delay = 20
    const proxy = createServer(client => {
      const upstream = connectSocket(server.port, '127.0.0.1')
      for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
        from.on('data', d => setTimeout(() => { if (to.writable) to.write(d) }, delay)).on('close', () => setTimeout(() => to.destroy(), delay)).on('error', () => {})
      }
    })
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
    const slow = await connect((proxy.address() as AddressInfo).port)
    const data = randomBytes(4_000_000)
    let started = Date.now()
    await slow.session.features.write!(file(at('slow.bin')), bufferStream(data), { size: data.length })
    const upload = Date.now() - started
    started = Date.now()
    expect(md5(await readAll(await slow.session.features.read(file(at('slow.bin')))))).toBe(md5(data))
    const download = Date.now() - started
    await slow.session.close()
    proxy.close()
    expect(upload).toBeLessThan(2500)
    expect(download).toBeLessThan(2500)
  })
  it('continues an upload after the connection broke', async () => {
    const data = randomBytes(12_000_000)
    let received = 0
    const proxy = createServer(client => {
      const upstream = connectSocket(server.port, '127.0.0.1')
      client.on('data', d => { upstream.write(d); if ((received += d.length) > 5_000_000) { client.destroy(); upstream.destroy() } }).on('error', () => {}).on('close', () => upstream.destroy())
      upstream.on('data', d => { if (client.writable) client.write(d) }).on('error', () => {}).on('close', () => client.destroy())
    })
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
    const broken = await connect((proxy.address() as AddressInfo).port)
    await expect(broken.session.features.write!(file(at('broken.bin')), bufferStream(data), { size: data.length })).rejects.toMatchObject({ code: 'connection-lost' })
    expect(broken.session.connected).toBe(false)
    await broken.session.close(); proxy.close()
    // The program of the server may still be writing what it has received.
    const size = async () => (await session.features.stat(file(at('broken.bin')))).attributes.size!
    let stored = -1
    while (stored !== await size()) { stored = await size(); await new Promise(r => setTimeout(r, 300)) }
    expect(stored).toBeGreaterThan(1_000_000)
    expect(readFileSync(local('broken.bin')).equals(data.subarray(0, stored))).toBe(true)
    await session.features.write!(file(at('broken.bin')), bufferStream(data.subarray(stored)), { append: true, offset: stored, size: data.length - stored })
    expect(md5(readFileSync(local('broken.bin')))).toBe(md5(data))
  })
  it('writes operations, but no contents, to the transcript', () => {
    expect(context.lines).toContainEqual({ kind: 'request', line: `LIST ${at('many')}` })
  })
})

describe.skipIf(!available)('restricted SFTP servers', () => {
  const temporary = temporaryFolder('restricted')
  afterAll(() => temporary.remove())
  const withServer = async (config: Omit<Parameters<typeof startServer>[0], 'root'>, test: (s: Session, server: TestServer) => Promise<void>, host = {}) => {
    const server = await startServer({ root: temporary.path, ...config })
    const { session } = await connect(server.port, user, {}, host)
    try { await test(session, server) } finally { await session.close(); await server.stop() }
  }
  const shellFeatures = (s: Session) => (['command', 'archive', 'checksum'] as const).filter(f => s.features[f])

  it.each([undefined, 'nologin', ...opensshSftpServer ? ['sftp-only'] : []])('omits commands (shell: %s)', async shell => {
    await withServer({ shell, ...(shell === 'sftp-only' && { sftpServer: opensshSftpServer }) }, async s => {
      expect(shellFeatures(s)).toEqual([])
      expect(s.features.copy!.recursive).toBe(false)
    })
  })
  it('gives up a shell that never stops printing', async () => {
    const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, client => {
      client.on('error', () => {}).on('authentication', c => c.accept()).on('session', accept => {
        accept().on('sftp', open => { const sftp = open(); sftp.on('REALPATH', id => sftp.name(id, [{ filename: '/', longname: '/', attrs: {} as never }])) })
          .on('exec', open => { const channel = open(); channel.on('error', () => {}); const more = () => { while (!channel.destroyed && channel.write(Buffer.alloc(32_768, 'x'))) sent += 32_768 }; channel.on('drain', more); more() })
      })
    })
    let sent = 0
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    const { session } = await connect((server.address() as AddressInfo).port)
    expect(shellFeatures(session)).toEqual([])
    // The window of the channel alone is 2 MB.
    expect(sent).toBeLessThan(8_000_000)
    await session.close(); await new Promise(r => server.close(r))
  })
  it.skipIf(process.platform !== 'win32')('offers commands of a Windows shell, but no archives', async () => {
    await withServer({ shell: 'cmd' }, async s => {
      expect(shellFeatures(s)).toEqual(['command'])
      const lines: string[] = []
      await s.features.command!('echo hello', l => lines.push(l))
      expect(lines).toEqual(['hello'])
    })
  })
  it.skipIf(!posixShell)('omits archives when the shell sees other files', async () => {
    // asyncssh presents the folder as `/`, the shell does not.
    await withServer({ shell: posixShell }, async s => expect(shellFeatures(s)).toEqual(['command']))
  })
  it('creates links whatever order of names the server expects', async () => {
    // Unknown servers: asyncssh follows the draft, the program of OpenSSH does not.
    for (const [name, sftpServer] of Object.entries({ asyncssh: undefined, ...opensshSftpServer && { openssh: opensshSftpServer } })) {
      await withServer({ sftpServer, options: { server_version: 'Unknown_1.0' } }, async s => {
        const home = (await s.features.home()).path.replace(/\/$/, '')
        const link = file(`${home}/link-${name}`)
        const target = `target-${name}`
        await s.features.write!(file(`${home}/${target}`), bufferStream('x'), { size: 1 })
        const item = await s.features.symlink!(link, target).catch(e => e)
        // Creating links needs a privilege on Windows, which the programs of Git do without.
        if (process.platform === 'win32' && !sftpServer && item instanceof Error) return
        // The confined server of asyncssh returns absolute names.
        expect(item).toMatchObject({ type: 'symlink', linkTarget: expect.stringContaining(target), linkTargetType: 'file' })
        expect((await listAll(s, folder(home || '/'))).map(i => i.name).filter(n => n.includes(name)).sort()).toEqual([`link-${name}`, target])
      })
    }
  })
  it.skipIf(!opensshSftpServer)('leaves nothing behind when a link cannot be created', async () => {
    await withServer({ sftpServer: opensshSftpServer, options: { server_version: 'Unknown_1.0' } }, async s => {
      const { path } = await s.features.home()
      await expect(s.features.symlink!(file(`${path}/no-such-folder/link`), 'stray')).rejects.toMatchObject({ code: 'not-found' })
      expect((await listAll(s, folder(path))).map(i => i.name)).not.toContain('stray')
    })
  })
  it('works without extensions and with incomplete reads', async () => {
    await withServer({ extensions: [], longestRead: 10_000 }, async s => {
      const { write, read, move, copy, quota } = s.features
      expect([copy, quota]).toEqual([undefined, undefined])
      const data = randomBytes(1_000_003)
      await write!(file('/plain.bin'), bufferStream(data), { size: data.length })
      expect(md5(await readAll(await read(file('/plain.bin'))))).toBe(md5(data))
      expect(md5(await readAll(await read(file('/plain.bin'), { offset: 5, length: 500_000 })))).toBe(md5(data.subarray(5, 500_005)))
      await write!(file('/old.bin'), bufferStream('old'), { size: 3 })
      await expect(move!.run(file('/plain.bin'), file('/old.bin'))).rejects.toMatchObject({ code: 'conflict' })
      expect((await move!.run(file('/plain.bin'), file('/old.bin'), { overwrite: true })).attributes.size).toBe(data.length)
      await expect(s.features.stat(file('/plain.bin'))).rejects.toMatchObject({ code: 'not-found' })
      // The old file survives a failed replacement.
      await expect(move!.run(file('/plain.bin'), file('/old.bin'), { overwrite: true })).rejects.toMatchObject({ code: 'not-found' })
      expect((await listAll(s, folder('/'))).filter(i => i.name.includes('.bin')).map(i => [i.name, i.attributes.size])).toEqual([['old.bin', data.length]])
      expect((await move!.run(file('/old.bin'), file('/OLD.bin'))).name).toBe('OLD.bin')
      expect((await listAll(s, folder('/'))).filter(i => i.name.includes('.bin')).map(i => i.name)).toEqual(['OLD.bin'])
    })
  })
  it('renames and deletes files whose names are not valid in the character set', async () => {
    // Latin-1 names on a server for UTF-8: "caf\xe9", and two that only differ in the invalid byte.
    const stored = join(temporary.path, 'raw')
    mkdirSync(join(stored, 'd=FCr'), { recursive: true })
    for (const name of ['caf=E9.txt', 'x=E4', 'x=F6', 'd=FCr/inner']) writeFileSync(join(stored, name), name)
    await withServer({ raw: true }, async s => {
      const { read, move, delete: del, mkdir } = s.features
      const items = await listAll(s, folder('/raw'))
      expect(new Set(items.map(i => i.name)).size).toBe(4)
      const find = (start: string) => items.filter(i => i.name.startsWith(start))
      expect((await readAll(await read(find('caf')[0]!))).toString()).toBe('caf=E9.txt')
      // The address survives what happens to paths on the way: JSON, URLs, structured clones.
      for (const { path } of items) expect(decodeURIComponent(encodeURIComponent(JSON.parse(JSON.stringify(path)) as string))).toBe(path)
      const [a, b] = find('x').sort((p, q) => p.name < q.name ? -1 : 1)
      expect([(await readAll(await read(a!))).toString(), (await readAll(await read(b!))).toString()]).toEqual(['x=E4', 'x=F6'])
      expect(await move!.run(find('caf')[0]!, file('/raw/café.txt'))).toMatchObject({ name: 'café.txt' })
      expect(existsSync(join(stored, 'caf=C3=A9.txt'))).toBe(true)
      await del!.run([a!])
      expect([existsSync(join(stored, 'x=E4')), existsSync(join(stored, 'x=F6'))]).toEqual([false, true])
      const directory = find('d')[0]!
      const [inner] = await listAll(s, directory)
      await mkdir!(folder(`${directory.path}/new`))
      expect(existsSync(join(stored, 'd=FCr/new'))).toBe(true)
      await del!.run([inner!, folder(`${directory.path}/new`), directory])
      expect(existsSync(join(stored, 'd=FCr'))).toBe(false)
    })
  })
  it('does not show names that would lead to another folder', async () => {
    mkdirSync(join(temporary.path, 'names'))
    writeFileSync(join(temporary.path, 'names/good'), '')
    await withServer({ names: ['../../evil', 'a/b', '/etc/passwd', ''] }, async s => {
      const hidden: string[] = []
      const items = []
      for await (const chunk of s.features.list(folder('/names'), { onUnreadable: e => hidden.push(e.path) })) items.push(...chunk)
      expect(items.map(i => i.path)).toEqual(['/names/good'])
      expect(hidden).toHaveLength(4)
    })
  })
  it('leaves no gaps after a failed or cancelled upload', async () => {
    const data = randomBytes(2_000_000)
    await withServer({ failWrite: 261120 }, async s => {
      const { write, read } = s.features
      const stored = async (path: string) => readAll(await read(file(path)))
      await expect(write!(file('/gap.bin'), bufferStream(data), { size: data.length })).rejects.toMatchObject({ name: 'BackendError' })
      // The writes after the failed one have succeeded.
      expect((await stored('/gap.bin')).length).toBe(261120)
      expect((await stored('/gap.bin')).equals(data.subarray(0, 261120))).toBe(true)
      const controller = new AbortController()
      const slow = Readable.from((async function* () { for (let i = 0; i < data.length; i += 100_000) { if (i === 1_000_000) controller.abort(); yield data.subarray(i, i + 100_000) } })(), { objectMode: false })
      await expect(write!(file('/stopped.bin'), slow, { size: data.length, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
      const rest = await stored('/stopped.bin')
      expect(rest.equals(data.subarray(0, rest.length))).toBe(true)
    })
  })
  it('reports a failed write although the source has stopped', async () => {
    await withServer({ failWrite: 0 }, async s => {
      const source = new Readable({ read() {} })
      source.push(Buffer.alloc(300_000))
      await expect(s.features.write!(file('/stalled.bin'), source, {})).rejects.toMatchObject({ name: 'BackendError', message: 'Disk error' })
      expect(source.destroyed).toBe(true)
    })
  }, 5000)
  it('does not empty a file that is copied to another name of itself', async () => {
    for (const extensions of [undefined, ['copy-file']]) {
      await withServer({ ...(extensions && { extensions }) }, async s => {
        await s.features.write!(file('/precious'), bufferStream('precious'), { size: 8 })
        rmSync(join(temporary.path, 'second-name'), { force: true })
        linkSync(join(temporary.path, 'precious'), join(temporary.path, 'second-name'))
        await s.features.copy!.run(file('/precious'), file('/second-name'), { overwrite: true })
        for (const name of ['precious', 'second-name']) expect(readFileSync(join(temporary.path, name), 'utf8')).toBe('precious')
      })
    }
  })
  it('keeps the old target when a copy fails', async () => {
    await withServer({}, async s => {
      mkdirSync(join(temporary.path, 'copy/unreadable'), { recursive: true })
      writeFileSync(join(temporary.path, 'copy/target'), 'previous')
      // The server cannot open a folder as a file.
      await expect(s.features.copy!.run(file('/copy/unreadable'), file('/copy/target'), { overwrite: true })).rejects.toMatchObject({ name: 'BackendError' })
      await expect(s.features.copy!.run(file('/copy/unreadable'), file('/copy/new'))).rejects.toMatchObject({ name: 'BackendError' })
      expect(readFileSync(join(temporary.path, 'copy/target'), 'utf8')).toBe('previous')
      expect((await listAll(s, folder('/copy'))).map(i => i.name).sort()).toEqual(['target', 'unreadable'])
    })
  })
  it('does not continue behind the end of a file', async () => {
    await withServer({}, async s => {
      const { write, read } = s.features
      await write!(file('/shrunk.bin'), bufferStream('0123'), { size: 4 })
      // The status tells the transfer where it can go on.
      await expect(write!(file('/shrunk.bin'), bufferStream('89'), { append: true, offset: 8, size: 2 })).rejects.toMatchObject({ code: 'conflict', status: 'resume:4' })
      expect((await readAll(await read(file('/shrunk.bin')))).toString()).toBe('0123')
    })
  })
  it('does not lose the old file when a replacement is cancelled', async () => {
    await withServer({ extensions: [], renameDelay: 0.3 }, async s => {
      const { write, move, read } = s.features
      mkdirSync(join(temporary.path, 'replace'))
      for (const delay of [100, 450]) {
        await write!(file('/replace/old'), bufferStream('old'), { size: 3 })
        await write!(file('/replace/new'), bufferStream('new'), { size: 3 })
        await move!.run(file('/replace/new'), file('/replace/old'), { overwrite: true, signal: AbortSignal.timeout(delay) }).catch(() => {})
        const names = (await listAll(s, folder('/replace'))).map(i => i.name).sort()
        expect(names.filter(n => n.endsWith('.tmp'))).toEqual([])
        expect((await readAll(await read(file('/replace/old')))).toString()).toBe(names.includes('new') ? 'old' : 'new')
      }
    })
  })
  it('reads complete files whatever the options say', async () => {
    const server = await startServer({ root: temporary.path })
    const { session } = await connect(server.port, user, { options: { 'sftp.read.maxunconfirmed': '0', 'sftp.write.maxunconfirmed': '0' } })
    const data = randomBytes(1_000_000)
    await session.features.write!(file('/options.bin'), bufferStream(data), { size: data.length })
    expect(md5(await readAll(await session.features.read(file('/options.bin'))))).toBe(md5(data))
    await session.close(); await server.stop()
  })
  it('is not connected any more when the server ends only SFTP', async () => {
    await withServer({}, async s => {
      await expect(s.features.stat(file('/close-channel'))).rejects.toMatchObject({ code: 'connection-lost' })
      expect(s.connected).toBe(false)
    })
  })
  it('reports free space with the space-available extension', async () => {
    for (const [space, used, available] of [[[1000, 400, 500, 300], 200, 300], [[1000, 400, 0, 0], 600, 400]] as const) {
      await withServer({ extensions: ['space-available'], space: [...space] }, async s => {
        expect(await s.features.quota!()).toEqual({ used, available })
        await expect(s.features.quota!({ path: folder('/nowhere') })).rejects.toMatchObject({ code: 'not-found' })
      })
    }
  })
  it('copies with the copy-file extension', async () => {
    await withServer({ extensions: ['copy-file'] }, async (s, server) => {
      await s.features.write!(file('/a.txt'), bufferStream('copied'), { size: 6 })
      expect(s.features.copy!.supported(folder('/a'), folder('/b'))).toBe(false)
      expect(await s.features.copy!.run(file('/a.txt'), file('/b.txt'))).toMatchObject({ path: '/b.txt', attributes: { size: 6 } })
      await expect(s.features.copy!.run(file('/a.txt'), file('/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
      await s.features.copy!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })
      expect(server.count('copy-file')).toBe(2)
    })
  })
  it('stores names in the character set of the bookmark', async () => {
    await withServer({ charset: 'cp850' }, async s => {
      const data = Buffer.from('latin')
      await s.features.write!(file('/übergröße.txt'), bufferStream(data), { size: data.length })
      expect((await listAll(s, folder('/'))).map(i => i.name)).toContain('übergröße.txt')
      expect(existsSync(join(temporary.path, 'übergröße.txt'))).toBe(true)
      await expect(s.features.stat(file('/中文'))).rejects.toMatchObject({ code: 'invalid-filename' })
    }, { encoding: 'IBM850' })
  })
})
