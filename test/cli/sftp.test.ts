import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bundle, createHome, python, startSftp } from './support.ts'
import type { Home, PythonServer, Result, RunOptions } from './support.ts'

describe.skipIf(!python)('uduck with an SFTP server', () => {
  let cli: string, server: PythonServer, home: Home
  const remote = (name: string) => join(server.root, name)
  const store = (name: string, content: string | Buffer = name) => { mkdirSync(join(remote(name), '..'), { recursive: true }); writeFileSync(remote(name), content) }
  const url = (path: string) => `sftp://user@127.0.0.1:${server.port}${path}`
  const run = (args: string[], o: RunOptions = {}): Promise<Result> => home.run([...args, '--assumeyes'], { ...o, env: { UDUCK_PASSWORD: 'secret', ...o.env } })
  let folder = 0
  /** Every test works in a folder of its own. */
  let top: string

  beforeAll(async () => { [cli, server] = await Promise.all([bundle(), startSftp()]) })
  afterAll(() => server?.stop())
  beforeEach(() => { home = createHome(cli); top = `t${folder++}`; mkdirSync(remote(top)) })
  afterEach(() => home.remove())

  it('lists names on standard output and nothing else', async () => {
    store(`${top}/b.txt`); store(`${top}/a b.txt`); store(`${top}/sub/c.txt`)
    const result = await run(['--list', url(`/${top}/`), '--quiet'])
    expect(result.stdout).toBe('a b.txt\nb.txt\nsub/\n')
    expect(result.code).toBe(0)
  })

  it('prints permissions, size and date', async () => {
    store(`${top}/a.txt`, '12345')
    const { stdout, code } = await run(['--longlist', url(`/${top}/`)])
    expect(stdout).toMatch(process.platform === 'win32' ? /^-rw-rw-rw- +5 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d a\.txt\n$/ : /^-rw-r--r-- +5 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d a\.txt\n$/)
    expect(code).toBe(0)
  })

  it('uploads and downloads files under the same and other names', async () => {
    const one = home.file('one.txt', 'eins'), two = home.file('two words.txt', 'zwei')
    const up = await run(['--upload', url(`/${top}/new/`), one, two])
    expect(up).toMatchObject({ code: 0, stdout: '' })
    expect(up.stderr).toContain('Uploaded 2 files')
    expect(readFileSync(remote(`${top}/new/two words.txt`), 'utf8')).toBe('zwei')
    expect((await run(['--upload', url(`/${top}/other.txt`), one])).code).toBe(0)
    expect(readFileSync(remote(`${top}/other.txt`), 'utf8')).toBe('eins')
    expect((await run(['--download', url(`/${top}/new/two%20words.txt`), home.file('local.txt')])).code).toBe(0)
    expect(home.read('local.txt')).toBe('zwei')
    expect((await run(['--download', url(`/${top}/new/two words.txt`)])).code).toBe(0)
    expect(home.read('two words.txt')).toBe('zwei')
  })

  it('copies the contents of a folder that ends with a slash, else the folder', async () => {
    home.file('site/index.html', 'i'); home.file('site/img/x.png', 'x')
    expect((await run(['--upload', url(`/${top}/`), home.file('site') + '/'])).code).toBe(0)
    expect(existsSync(remote(`${top}/img/x.png`))).toBe(true)
    expect((await run(['--upload', url(`/${top}/`), home.file('site')])).code).toBe(0)
    expect(existsSync(remote(`${top}/site/img/x.png`))).toBe(true)
    expect((await run(['--download', url(`/${top}/site/`), 'contents/'])).code).toBe(0)
    expect(home.read('contents/img/x.png')).toBe('x')
    mkdirSync(home.file('into'))
    expect((await run(['--download', url(`/${top}/site`), 'into'])).code).toBe(0)
    expect(home.read('into/site/index.html')).toBe('i')
  })

  it('uploads the current folder without its name, but only one folder', async () => {
    home.file('one/a.txt', 'a'); home.file('two/b.txt', 'b')
    expect((await run(['--upload', url(`/${top}/`), '.'], { cwd: home.file('one') })).code).toBe(0)
    expect(existsSync(remote(`${top}/a.txt`))).toBe(true)
    const refused = await run(['--upload', url(`/${top}/both/`), 'one/', 'two/'])
    expect(refused.code).toBe(2)
    expect(existsSync(remote(`${top}/both`))).toBe(false)
    expect((await run(['--upload', url(`/${top}/both/`), 'one', 'two'])).code).toBe(0)
    expect(readFileSync(remote(`${top}/both/two/b.txt`), 'utf8')).toBe('b')
  })

  it('writes long listings completely into a pipe', async () => {
    const names = Array.from({ length: 2500 }, (_, i) => `file number ${String(i).padStart(5, '0')} with a long name to fill the buffer of a pipe.txt`)
    for (const name of names) store(`${top}/${name}`, '')
    const { stdout, code } = await run(['--list', url(`/${top}/`)])
    expect(stdout.trimEnd().split('\n').sort()).toEqual(names)
    expect(code).toBe(0)
    // A reader that has seen enough, such as `head`.
    const { child, result } = home.start(['--list', url(`/${top}/`), '-y'], { env: { UDUCK_PASSWORD: 'secret' } })
    child.stdout!.once('data', () => child.stdout!.destroy())
    expect((await result).stderr).not.toMatch(/EPIPE|at .*\.cjs/)
  })

  it('expands wildcards on the server', async () => {
    for (const name of ['a.css', 'b.css', 'c.js', '.hidden.css', 'sub/d.css']) store(`${top}/${name}`)
    expect((await run(['--list', url(`/${top}/*.css`)])).stdout).toBe('a.css\nb.css\n')
    expect((await run(['--list', url(`/t*/su?/*.css`)])).stdout).toContain('d.css\n')
    expect((await run(['--download', url(`/${top}/*.css`), 'css/'])).code).toBe(0)
    expect(existsSync(home.file('css/a.css')) && existsSync(home.file('css/b.css'))).toBe(true)
    expect(existsSync(home.file('css/c.js')) || existsSync(home.file('css/.hidden.css'))).toBe(false)
    const none = await run(['--download', url(`/${top}/*.pdf`), 'css/'])
    expect(none).toMatchObject({ code: 5, stdout: '' })
    expect(none.stderr).toContain('Nothing matches the pattern')
  })

  it('expands wildcards of local files, which shells on Windows do not', async () => {
    home.file('x/1.jpg', '1'); home.file('x/2.jpg', '2'); home.file('x/3.png', '3')
    expect((await run(['--upload', url(`/${top}/`), 'x/*.jpg'])).code).toBe(0)
    expect((await run(['--list', url(`/${top}/`)])).stdout).toBe('1.jpg\n2.jpg\n')
  })

  it('deletes files, matching files, and folders only when they are written with a slash', async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'dir/deep/d.txt', 'dir2/e.txt']) store(`${top}/${name}`)
    expect((await run(['--delete', url(`/${top}/a.txt`)])).code).toBe(0)
    expect(existsSync(remote(`${top}/a.txt`))).toBe(false)
    const refused = await run(['--delete', url(`/${top}/dir`)])
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('is a folder. Add / at the end')
    const some = await run(['--delete', url(`/${top}/*`)])
    expect(some.code).toBe(0)
    expect(some.stderr).toContain('Folders are kept: dir, dir2')
    expect(existsSync(remote(`${top}/b.txt`))).toBe(false)
    expect(existsSync(remote(`${top}/dir/deep/d.txt`))).toBe(true)
    expect((await run(['--delete', url(`/${top}/dir/`)])).code).toBe(0)
    expect(existsSync(remote(`${top}/dir`))).toBe(false)
    expect((await run(['--delete', url(`/${top}/d*/`)])).code).toBe(0)
    expect(existsSync(remote(`${top}/dir2`))).toBe(false)
  })

  it.each(['/', '', '/~/', '/~'])('never deletes the top of a server or the home folder: %j', async path => {
    store(`${top}/keep.txt`)
    expect((await run(['--delete', url(path)])).code).toBe(2)
    expect(existsSync(remote(`${top}/keep.txt`))).toBe(true)
  })

  it('moves and copies on the server', async () => {
    store(`${top}/a.txt`, 'A'); store(`${top}/dir/b.txt`, 'B'); store(`${top}/taken.txt`, 'T')
    expect((await run(['--move', url(`/${top}/a.txt`), url(`/${top}/moved.txt`)])).code).toBe(0)
    expect(existsSync(remote(`${top}/a.txt`))).toBe(false)
    expect((await run(['--copy', url(`/${top}/moved.txt`), url(`/${top}/copied.txt`)])).code).toBe(0)
    expect(readFileSync(remote(`${top}/moved.txt`), 'utf8') + readFileSync(remote(`${top}/copied.txt`), 'utf8')).toBe('AA')
    expect((await run(['--copy', url(`/${top}/dir/`), url(`/${top}/dir2/`)])).code).toBe(0)
    expect(readFileSync(remote(`${top}/dir2/b.txt`), 'utf8')).toBe('B')
    expect((await run(['--move', url(`/${top}/moved.txt`), url(`/${top}/taken.txt`), '--existing', 'skip'])).code).toBe(0)
    expect(readFileSync(remote(`${top}/taken.txt`), 'utf8')).toBe('T')
    expect((await run(['--move', url(`/${top}/moved.txt`), url(`/${top}/taken.txt`), '--existing', 'cancel'])).code).toBe(1)
    expect((await run(['--move', url(`/${top}/moved.txt`), url(`/${top}/taken.txt`), '--existing', 'overwrite'])).code).toBe(0)
    expect(readFileSync(remote(`${top}/taken.txt`), 'utf8')).toBe('A')
    expect((await run(['--copy', url(`/${top}/taken.txt`), url(`/${top}/dir/`)])).code).toBe(2)
    expect((await run(['--move', url(`/${top}/dir/`), url(`/${top}/dir/inner/`)])).code).toBe(2)
  })

  it('creates folders and empty files, but does not touch existing ones', async () => {
    expect((await run(['--mkdir', url(`/${top}/new/`)])).code).toBe(0)
    expect((await run(['--touch', url(`/${top}/new/empty`)])).code).toBe(0)
    expect(readFileSync(remote(`${top}/new/empty`), 'utf8')).toBe('')
    store(`${top}/full`, 'content')
    expect((await run(['--touch', url(`/${top}/full`)])).code).toBe(1)
    expect(readFileSync(remote(`${top}/full`), 'utf8')).toBe('content')
    expect((await run(['--mkdir', url(`/${top}/new/`)])).code).toBe(1)
  })

  it('synchronizes in the wanted direction', async () => {
    store(`${top}/server.txt`, 'server'); home.file('s/local.txt', 'local')
    const args = ['--synchronize', url(`/${top}/`), home.file('s') + '/']
    expect((await run([...args, '--existing', 'cancel'])).code).toBe(0)
    expect((await run([...args, '--existing', 'overwrite'])).code).toBe(0)
    expect(readFileSync(remote(`${top}/local.txt`), 'utf8')).toBe('local')
    expect(existsSync(home.file('s/server.txt'))).toBe(false)
    expect((await run([...args, '--existing', 'mirror'])).code).toBe(0)
    expect(home.read('s/server.txt')).toBe('server')
    const again = await run([...args, '--existing', 'mirror'])
    expect(again.code).toBe(0)
    expect(again.stderr).toContain('Synchronized 0 files')
  })

  it('treats existing files as told', async () => {
    store(`${top}/a.txt`, 'new'); store(`${top}/longer.txt`, '0123456789')
    const get = (name: string, ...more: string[]) => run(['--download', url(`/${top}/${name}`), './', ...more])
    home.file('a.txt', 'old')
    expect((await get('a.txt', '--existing', 'skip')).code).toBe(0)
    expect(home.read('a.txt')).toBe('old')
    const canceled = await get('a.txt', '--existing', 'cancel')
    expect(canceled.code).toBe(1)
    expect(canceled.stderr).toContain('This file already exists')
    expect(home.read('a.txt')).toBe('old')
    expect((await get('a.txt', '--existing', 'rename')).code).toBe(0)
    expect(home.read('a.txt')).toBe('old')
    expect((await get('a.txt', '--existing', 'rename-existing')).code).toBe(0)
    expect(home.read('a.txt')).toBe('new')
    home.file('longer.txt', '01234')
    expect((await get('longer.txt', '-existing', 'resume')).code).toBe(0)
    expect(home.read('longer.txt')).toBe('0123456789')
    home.file('a.txt', 'old')
    expect((await get('a.txt')).code).toBe(0)
    expect(home.read('a.txt')).toBe('new')
  })

  it('does not hang or overwrite without a terminal', async () => {
    store(`${top}/a.txt`, 'new'); store(`${top}/b.txt`, 'b'); home.file('a.txt', 'old')
    expect((await run(['--list', url(`/${top}/`)])).code).toBe(0) // the key of the server is known from here on
    const o = { env: { UDUCK_PASSWORD: 'secret' } }
    const result = await home.run(['--download', url(`/${top}/a.txt`), './'], o)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('--existing overwrite')
    expect(home.read('a.txt')).toBe('old')
    const moved = await home.run(['--move', url(`/${top}/a.txt`), url(`/${top}/b.txt`)], o)
    expect(moved.code).toBe(1)
    expect(moved.stderr).toContain('--existing')
    const sync = await home.run(['--synchronize', url(`/${top}/`), './'], o)
    expect(sync.code).toBe(1)
    expect(sync.stderr).toContain('--existing upload, download or mirror')
    expect(readFileSync(remote(`${top}/b.txt`), 'utf8')).toBe('b')
  })

  /**
   * Resuming keeps what was certainly stored when the program was killed, and compares the beginning and the end of that. A
   * mark between them shows whether it is transferred again.
   */
  const MARK = 500_000
  const mark = (path: string) => { const data = readFileSync(path); data[MARK] = 0x21; writeFileSync(path, data) }
  function expectMarked(path: string, content: Buffer) {
    const data = readFileSync(path), expected = Buffer.from(content)
    expected[MARK] = 0x21
    expect(data.length).toBe(content.length)
    expect(data.equals(expected)).toBe(true)
  }

  it('continues an interrupted download', async () => {
    const content = Buffer.alloc(8 * 1024 * 1024, 'x')
    store(`${top}/big.bin`, content)
    const args = ['--download', url(`/${top}/big.bin`), './']
    const { child, result } = home.start([...args, '-y', '--throttle', '1500000'], { env: { UDUCK_PASSWORD: 'secret' } })
    const part = home.file('big.bin.duckpart')
    // The position is recorded every few seconds.
    const recorded = () => { try { return (JSON.parse(readFileSync(part + '.json', 'utf8')) as { stored?: number }).stored ?? 0 } catch { return 0 } }
    await expect.poll(recorded, { timeout: 15_000 }).toBeGreaterThan(1024 * 1024)
    child.kill('SIGKILL')
    await result
    expect(existsSync(home.file('big.bin'))).toBe(false)
    mark(part)
    expect((await run(args)).code).toBe(0)
    expectMarked(home.file('big.bin'), content)
  })

  it('continues an interrupted upload', async () => {
    const content = Buffer.alloc(8 * 1024 * 1024, 'y')
    const args = ['--upload', url(`/${top}/`), home.file('big.bin', content)]
    const { child, result } = home.start([...args, '-y', '--throttle', '1500000'], { env: { UDUCK_PASSWORD: 'secret' } })
    const target = remote(`${top}/big.bin`)
    // The last megabytes are sent again, because the server may have stored them with gaps.
    await expect.poll(() => existsSync(target) && readFileSync(target).length, { timeout: 15_000 }).toBeGreaterThan(5 * 1024 * 1024)
    child.kill('SIGKILL')
    await result
    expect(readFileSync(target).length).toBeLessThan(content.length)
    mark(target)
    expect((await run([...args, '--existing', 'resume'])).code).toBe(0)
    expectMarked(target, content)
  })

  it('reports missing files with their own exit code', async () => {
    for (const args of [['--list', url('/nowhere/')], ['--download', url('/nowhere')], ['--delete', url('/nowhere')], ['--upload', url('/'), 'missing.txt']]) {
      const result = await run(args)
      expect(result, args.join(' ')).toMatchObject({ code: 5, stdout: '' })
      expect(result.stderr).not.toBe('')
    }
  })

  it('fails when one of several files fails, and transfers the others', async () => {
    home.file('up/a.txt', 'a'); home.file('up/b.txt', 'b'); store(`${top}/a.txt/occupied`, '')
    const result = await run(['--upload', url(`/${top}/`), 'up/'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('1 of 2 files were not transferred')
    expect(readFileSync(remote(`${top}/b.txt`), 'utf8')).toBe('b')
  })

  describe('login', () => {
    it('stops after a wrong password without a terminal', async () => {
      const result = await run(['--list', url('/')], { env: { UDUCK_PASSWORD: 'wrong-Pa55' } })
      expect(result).toMatchObject({ code: 4, stdout: '' })
      expect(result.stderr).toContain('There is no terminal')
      expect(result.stderr).not.toContain('wrong-Pa55')
    })

    it('accepts the password from the URL, an option and standard input, and warns about the first two', async () => {
      const secure = await run(['--list', url('/'), '--password-stdin', '-v'], { input: 'secret\n', env: { UDUCK_PASSWORD: 'wrong' } })
      expect(secure.code).toBe(0)
      expect(secure.stderr).not.toContain('Warning')
      const option = await run(['--list', url('/'), '--password', 'secret', '--verbose'], { env: { UDUCK_PASSWORD: 'wrong' } })
      expect(option.code).toBe(0)
      expect(option.stderr).toContain('other users')
      const inUrl = await run(['--list', `sftp://user:secret@127.0.0.1:${server.port}/`, '-v'], { env: { UDUCK_PASSWORD: 'wrong' } })
      expect(inUrl.code).toBe(0)
      expect(inUrl.stderr).toContain('other users')
      for (const { stderr } of [secure, option, inUrl]) expect(stderr).not.toMatch(/\bsecret\b/)
      const named = await run(['--username', 'user', '--list', `sftp://127.0.0.1:${server.port}/`])
      expect(named.code).toBe(0)
    })

    it('reads one line of standard input and does not wait for its end', async () => {
      expect((await home.run(['--list', url('/'), '--password-stdin', '-y'], { input: 'secret\r\nmore', keepOpen: true })).code).toBe(0)
      expect((await home.run(['--list', url('/'), '--password-stdin', '-y'])).code).toBe(4)
    })

    it('refuses an unknown server without a terminal, and remembers it with --assumeyes', async () => {
      const o = { env: { UDUCK_PASSWORD: 'secret' } }
      const unknown = await home.run(['--list', url('/')], o)
      expect(unknown).toMatchObject({ code: 4, stdout: '' })
      expect(unknown.stderr).toContain('SHA256:')
      expect(existsSync(join(home.path, '.ssh', 'known_hosts'))).toBe(false)
      expect((await home.run(['--list', url('/'), '--assumeyes'], o)).code).toBe(0)
      expect(readFileSync(join(home.path, '.ssh', 'known_hosts'), 'utf8')).toContain(`[127.0.0.1]:${server.port} ssh-ed25519 `)
      expect((await home.run(['--list', url('/')], o)).code).toBe(0)
    })

    it('refuses a changed host key even with --assumeyes', async () => {
      const other = `[127.0.0.1]:${server.port} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n`
      writeFileSync(join(home.path, '.ssh', 'known_hosts'), other)
      const result = await run(['--list', url('/')])
      expect(result).toMatchObject({ code: 4, stdout: '' })
      expect(result.stderr).toContain('HAS CHANGED')
      expect(readFileSync(join(home.path, '.ssh', 'known_hosts'), 'utf8')).toBe(other)
    })

    it('reports a server that cannot be reached', async () => {
      expect((await run(['--list', 'sftp://user@127.0.0.1:1/', '--retry', '0'])).code).toBe(3)
      expect((await run(['--list', 'sftp://user@name.invalid/', '--retry', '0'])).code).toBe(3)
    })
  })

  it('takes preferences from the environment and leaves the files of the application alone', async () => {
    home.file('.htaccess', 'h'); home.file('a.txt', 'a')
    const preferences = join(home.path, 'support', 'preferences.json')
    writeFileSync(preferences, '{"queue.upload.skip.regex":"nothing"}')
    const result = await run(['--upload', url(`/${top}/`), './'], { env: { 'queue.upload.skip.regex': '\\..*' } })
    expect(result.code).toBe(0)
    expect((await run(['--list', url(`/${top}/`)])).stdout).toBe('a.txt\n')
    expect(readFileSync(preferences, 'utf8')).toBe('{"queue.upload.skip.regex":"nothing"}')
    expect(existsSync(join(home.path, 'support', 'Transfers', 'uploads'))).toBe(false)
  })
})
