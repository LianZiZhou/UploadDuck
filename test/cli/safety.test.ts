import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bundle, createHome, PROFILE, python, startFtp, startS3, startSftp, startWebdav } from './support.ts'
import type { Home, PythonServer } from './support.ts'

/** Files with their contents, relative to `root`. */
function contents(root: string): Record<string, string> {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)).map(p => [p.slice(root.length + 1).replaceAll('\\', '/'), readFileSync(p, 'utf8')]))
}
function fill(root: string, files: Record<string, string>): void {
  for (const name of readdirSync(root)) rmSync(join(root, name), { recursive: true })
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(root, name, '..'), { recursive: true }); writeFileSync(join(root, name), text) }
}

describe.skipIf(!python)('uduck does not destroy files', () => {
  let cli: string, sftp: PythonServer, ftp: PythonServer, dav: PythonServer, s3: PythonServer, home: Home
  beforeAll(async () => { [cli, sftp, ftp, dav, s3] = await Promise.all([bundle(), startSftp(), startFtp(), startWebdav(), startS3()]) })
  afterAll(() => Promise.all([sftp, ftp, dav, s3].map(s => s?.stop())))
  beforeEach(() => { home = createHome(cli) })
  afterEach(() => home.remove())

  it.each([
    ['SFTP', () => `sftp://user@127.0.0.1:${sftp.port}`, 'secret', () => sftp.root],
    ['FTP', () => `ftp://duck@127.0.0.1:${ftp.port}`, 'quack', () => ftp.root],
    ['WebDAV', () => `dav://tester@127.0.0.1:${dav.port}`, 's3cret:pass', () => dav.root],
  ])('by moving something onto a folder, or a folder onto a file: %s', async (_, base, password, root) => {
    const files = { 'a.txt': 'A', 'dir/keep.txt': 'K', 'dir/sub/keep.txt': 'S', 'src/a.txt': 'new' }
    fill(root(), files)
    const move = (from: string, to: string, ...more: string[]) => home.run(['--move', base() + from, base() + to, '-y', ...more], { env: { UDUCK_PASSWORD: password } })
    for (const [from, to] of [['/a.txt', '/dir'], ['/src/', '/dir/'], ['/src/', '/a.txt/']] as const) for (const more of [[], ['--existing', 'overwrite']]) {
      const result = await move(from, to, ...more)
      expect(result.code, `${from} ${to}: ${result.stderr}`).toBe(1)
      expect(result.stderr).toContain('already exists')
    }
    expect((await move('/a.txt', '/dir', '--existing', 'skip')).code).toBe(0)
    expect(contents(root())).toEqual(files)
  })

  it('by changing only the case of a name', async () => {
    fill(sftp.root, { 'folder/a.txt': 'A' })
    const url = (path: string) => `sftp://user@127.0.0.1:${sftp.port}${path}`, o = { env: { UDUCK_PASSWORD: 'secret' } }
    expect((await home.run(['--move', url('/folder/'), url('/Folder/'), '-y'], o)).code).toBe(0)
    // Nobody has to agree to anything.
    expect((await home.run(['--move', url('/Folder/a.txt'), url('/Folder/A.TXT')], o)).code).toBe(0)
    expect(contents(sftp.root)).toEqual({ 'Folder/A.TXT': 'A' })
  })

  it('by mistaking a name for a similar one', async () => {
    const file = home.file('moto.cyberduckprofile', PROFILE.replace('PORT', String(s3.port)))
    const run = (...args: string[]) => home.run(['--profile', file, '-u', 'AKIDEXAMPLE', '-y', ...args], { env: { UDUCK_PASSWORD: 'k' } })
    expect((await run('--mkdir', 'moto:/names/')).code).toBe(0)
    const names = ['report', 'report ', 'report\u00a0', 'per%41cent', 'q?x', 'qax', '#x', 'a+b']
    for (const [i, name] of names.entries()) {
      home.file('f', String(i))
      const url = 'moto:/names/' + encodeURIComponent(name)
      expect((await run('--upload', url, 'f')).code).toBe(0)
      expect((await run('--download', url, `out${i}`)).code).toBe(0)
      expect(home.read(`out${i}`)).toBe(String(i))
    }
    expect((await run('--list', 'moto:/names/')).stdout.split('\n').slice(0, -1).sort()).toEqual([...names].sort())
    expect((await run('--delete', 'moto:/names/report ')).stderr).toContain('Deleted /names/report \n')
    expect((await run('--delete', 'moto:/names/q%3Fx')).code).toBe(0)
    expect((await run('--list', 'moto:/names/')).stdout.split('\n').slice(0, -1).sort()).toEqual(names.filter(n => n !== 'report ' && n !== 'q?x').sort())
  })

  describe('when folders are synchronized', () => {
    const url = (path: string) => `sftp://user@127.0.0.1:${sftp.port}${path}`
    const sync = (path: string, local: string, action: string) => home.run(['--synchronize', url(path), local, '--existing', action, '-y'], { env: { UDUCK_PASSWORD: 'secret' } })
    const age = (path: string, day: number) => utimesSync(path, new Date(2026, 0, day), new Date(2026, 0, day))

    it.each<[string, { far: string; near: string }, Record<string, string>, Record<string, string>]>([
      ['upload', { far: 'far', near: 'near!' }, { 'both.txt': 'far', 'far.txt': 'f', 'near.txt': 'n' }, { 'both.txt': 'near!', 'near.txt': 'n' }],
      ['download', { far: 'far', near: 'near!' }, { 'both.txt': 'far', 'far.txt': 'f' }, { 'both.txt': 'far', 'far.txt': 'f', 'near.txt': 'n' }],
      ['mirror', { far: 'far', near: 'near!' }, { 'both.txt': 'far', 'far.txt': 'f', 'near.txt': 'n' }, { 'both.txt': 'far', 'far.txt': 'f', 'near.txt': 'n' }],
    ])('--existing %s deletes nothing and keeps the newer file', async (action, text, far, near) => {
      fill(sftp.root, { 's/both.txt': text.far, 's/far.txt': 'f' }); home.file('l/both.txt', text.near); home.file('l/near.txt', 'n')
      age(join(sftp.root, 's/both.txt'), 2); age(home.file('l/both.txt'), 1)
      expect((await sync('/s/', 'l/', action)).code).toBe(0)
      expect(contents(join(sftp.root, 's'))).toEqual(far)
      expect(contents(home.file('l'))).toEqual(near)
    })

    it('tells about files that still differ', async () => {
      fill(sftp.root, { 's/sub/same date.txt': 'far', 's/kind/x.txt': 'x' }); home.file('l/sub/same date.txt', 'near!'); home.file('l/kind', 'file')
      age(join(sftp.root, 's/sub/same date.txt'), 1); age(home.file('l/sub/same date.txt'), 1)
      const result = await sync('/s/', 'l/', 'mirror')
      expect(result.code).toBe(1)
      expect(result.stderr).toMatch(/Not synchronized:\n {2}kind: .*folder.*\n {2}sub\/same date\.txt: .*same modification date/)
      expect(result.stderr).toContain('2 files still differ')
      expect(home.read('l/sub/same date.txt')).toBe('near!')
    })

    it('refuses a side that is a file or does not exist', async () => {
      fill(sftp.root, { 'file.txt': 'f' }); home.file('l/near.txt', 'n'); home.file('local.txt', 't')
      for (const action of ['upload', 'download', 'mirror']) {
        for (const [path, local] of [['/file.txt', 'l/'], ['/', 'local.txt']] as const) expect((await sync(path, local, action)).code, `${path} ${local}`).toBe(2)
      }
      expect(await sync('/mistyped/', 'l/', 'download')).toMatchObject({ code: 5, stdout: '' })
      expect(await sync('/', 'mistyped/', 'upload')).toMatchObject({ code: 5, stdout: '' })
      expect(contents(sftp.root)).toEqual({ 'file.txt': 'f' })
      expect(readdirSync(home.file('.')).sort()).toEqual(['l', 'local.txt'])
      // What is missing is created when there is something to put into it.
      expect((await sync('/new/', 'l/', 'mirror')).code).toBe(0)
      expect((await sync('/new/', 'copy/', 'download')).code).toBe(0)
      expect(home.read('copy/near.txt')).toBe('n')
    })
  })
})
