import { cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createVaultService } from '../../src/core/cryptomator/index.ts'
import { descriptors } from '../../src/protocols/local/descriptor.ts'
import { protocol } from '../../src/protocols/local/index.ts'
import { createTestContext, testHost } from '../support/context.ts'
import { bundle, converse, createHome, PROFILE, python, startFtp, startS3, startSftp } from './support.ts'
import type { Home, PythonServer } from './support.ts'

/** Moving and copying unlocked vaults. The FTP server cannot copy, so that every file passes through uduck; S3 copies by itself. */
describe.skipIf(!python)('vaults that are moved and copied', () => {
  let cli: string, ftp: PythonServer, s3: PythonServer, home: Home
  let original: Record<string, string>
  const env = { UDUCK_PASSWORD: 'quack', UDUCK_VAULT_PASSPHRASE: 'correct', 'connection.unsecure.warning': 'false' }
  const url = (path: string) => `ftp://duck@127.0.0.1:${ftp.port}${path}`
  const run = (...args: string[]) => home.run(args, { env })

  /** What the FTP server has stored below a folder. */
  function stored(folder: string): Record<string, string> {
    const root = join(ftp.root, folder), files: Record<string, string> = {}
    for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) if (statSync(join(root, name)).isFile()) files[name.replaceAll('\\', '/')] = readFileSync(join(root, name)).toString('base64')
    return files
  }
  /** The same for a folder in the bucket. */
  async function storedInS3(folder: string): Promise<Record<string, string>> {
    const base = `http://127.0.0.1:${s3.port}/vaults`, files: Record<string, string> = {}
    // moto does not verify the signature, but wants to see one.
    const headers = { authorization: 'AWS4-HMAC-SHA256 Credential=x/20260101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=x' }
    const listing = await (await fetch(`${base}?list-type=2&prefix=${folder}/`, { headers })).text()
    for (const [, key = ''] of listing.matchAll(/<Key>([^<]*)<\/Key>/g)) {
      if (!key.endsWith('/')) files[key.slice(folder.length + 1)] = Buffer.from(await (await fetch(`${base}/${key.split('/').map(encodeURIComponent).join('/')}`, { headers })).arrayBuffer()).toString('base64')
    }
    return files
  }
  /** The vault can be opened and read there. */
  async function opens(list: (...args: string[]) => ReturnType<typeof run>, at: string): Promise<void> {
    expect(await list('--list', at)).toMatchObject({ code: 0, stdout: 'a.txt\nd/\n' })
    expect((await list('--download', at + 'd/b.txt', 'back.txt', '--existing', 'overwrite')).code).toBe(0)
    expect(home.read('back.txt')).toBe('more clear text')
  }

  beforeAll(async () => {
    [cli, ftp, s3] = await Promise.all([bundle(), startFtp(), startS3()])
    const session = protocol.createSession(testHost(descriptors[0]!), descriptors[0]!, createTestContext())
    await session.connect()
    const folder = join(ftp.root, 'v').replaceAll('\\', '/')
    await createVaultService().create(session, { path: folder.startsWith('/') ? folder : '/' + folder, type: 'directory' }, 'correct')
    await session.close()
    const first = createHome(cli)
    first.file('a.txt', 'clear text'); first.file('d/b.txt', 'more clear text')
    expect((await first.run(['--upload', url('/v/'), 'a.txt', 'd'], { env })).code).toBe(0)
    first.remove()
    original = stored('v')
    expect(Object.keys(original).length).toBeGreaterThan(4)
    expect(Object.values(original).some(v => Buffer.from(v, 'base64').includes('clear text'))).toBe(false)
  })
  afterAll(() => Promise.all([ftp?.stop(), s3?.stop()]))
  beforeEach(() => { home = createHome(cli) })
  afterEach(() => home.remove())

  it.each([['locked', []], ['unlocked', ['--vault', '/v/']], ['unlocked with --assumeyes', ['--vault', '/v/', '-y']]])('stay encrypted when they are copied file by file: %s', async (name, options) => {
    const target = `copy-${name.replaceAll(' ', '')}`
    const result = await run('--copy', url('/v/'), url(`/${target}/`), ...options)
    expect(result.code, result.stderr).toBe(0)
    if (options.length) expect(result.stderr).toContain('Keep Encrypted')
    expect(stored(target)).toEqual(original)
    await opens(run, url(`/${target}/`))
  })

  it.each([['locked', []], ['unlocked', ['--vault', '/from/']]])('stay encrypted when they are moved: %s', async (name, options) => {
    expect((await run('--copy', url('/v/'), url('/from/'))).code).toBe(0)
    expect((await run('--move', url('/from/'), url(`/moved-${name}/`), ...options)).code).toBe(0)
    expect(existsSync(join(ftp.root, 'from'))).toBe(false)
    expect(stored(`moved-${name}`)).toEqual(original)
    await opens(run, url(`/moved-${name}/`))
  })

  it('stay encrypted on another server, and when that one moves and copies them', async () => {
    const profile = home.file('moto.cyberduckprofile', PROFILE.replace('PORT', String(s3.port)))
    // The name is for the bucket, but each password still goes to its own server.
    const both = (...args: string[]) => home.run(['--profile', profile, '--username', 'AKIDEXAMPLE', ...args], { env: { ...env, UDUCK_TARGET_PASSWORD: 'secret-key' } })
    const inS3 = (...args: string[]) => home.run(['--profile', profile, '--username', 'AKIDEXAMPLE', ...args], { env: { ...env, UDUCK_PASSWORD: 'secret-key' } })
    const created = await inS3('--mkdir', 'moto:/vaults/')
    expect(created.code, created.stderr).toBe(0)
    const copied = await both('--copy', url('/v/'), 'moto:/vaults/one/', '--vault', '/v/')
    expect(copied.code, copied.stderr).toBe(0)
    expect(await storedInS3('one')).toEqual(original)
    expect((await inS3('--copy', 'moto:/vaults/one/', 'moto:/vaults/two/', '--vault', '/vaults/one/')).code).toBe(0)
    expect(await storedInS3('two')).toEqual(original)
    expect((await inS3('--move', 'moto:/vaults/two/', 'moto:/vaults/three/', '--vault', '/vaults/two/')).code).toBe(0)
    expect(await storedInS3('two')).toEqual({})
    expect(await storedInS3('three')).toEqual(original)
    await opens(inS3, 'moto:/vaults/three/')
  })

  it('do not lose files to a readable place unless a person agrees', async () => {
    for (const command of ['--copy', '--move']) for (const more of [[], ['-y']]) {
      const refused = await run(command, url('/v/a.txt'), url('/out.txt'), ...more)
      expect(refused, refused.stderr).toMatchObject({ code: 1, stdout: '' })
      expect(refused.stderr).toContain('stored decrypted')
    }
    expect(existsSync(join(ftp.root, 'out.txt'))).toBe(false)
    expect(stored('v')).toEqual(original)
    const ask = (answer: string) => converse(home, ['--copy', url('/v/a.txt'), url('/out.txt'), '-y'], [['want to continue\\? \\[y/N\\]', answer]], { env })
    expect((await ask('\r')).code).toBe(1)
    expect(existsSync(join(ftp.root, 'out.txt'))).toBe(false)
    expect((await ask('y\r')).code).toBe(0)
    expect(readFileSync(join(ftp.root, 'out.txt'), 'utf8')).toBe('clear text')
  })

  it('are decrypted when a person chooses so', async () => {
    const { code } = await converse(home, ['--copy', url('/v/'), url('/plain/'), '--vault', '/v/'], [['Choice \\[1\\]:', '2\r']], { env })
    expect(code).toBe(0)
    expect(Object.keys(stored('plain')).sort()).toEqual(['a.txt', 'd/b.txt'])
    expect(readFileSync(join(ftp.root, 'plain/d/b.txt'), 'utf8')).toBe('more clear text')
    expect(stored('v')).toEqual(original)
  })

  it('are not confused with their own folder d, which holds the encrypted files', async () => {
    expect((await run('--list', url('/v/d/'))).stdout).toBe('b.txt\n')
    home.file('secret.txt', 'clear text')
    for (const target of ['/v/d/', '/v/d/new/', '/v/d/named.txt']) expect((await run('--upload', url(target), 'secret.txt')).code, target).toBe(0)
    expect(readdirSync(join(ftp.root, 'v/d')).every(name => /^[A-Z2-7]{2}$/.test(name))).toBe(true)
    expect(Object.values(stored('v')).some(content => Buffer.from(content, 'base64').includes('clear text'))).toBe(false)
    expect((await run('--list', url('/v/d/'))).stdout).toBe('b.txt\nnamed.txt\nnew/\nsecret.txt\n')
    // Deleting the folder of the user leaves the vault intact.
    for (const path of ['/v/d/new/', '/v/d/named.txt', '/v/d/secret.txt']) expect((await run('--delete', url(path))).code).toBe(0)
    await opens(run, url('/v/'))
  })

  // The disks of Windows and macOS ignore case, and Windows also dots at the end.
  it.runIf(process.platform !== 'linux').each(['D', 'M', ...(process.platform === 'win32' ? ['d.', 'D..'] : [])])('are not damaged by another spelling of their own folder: %s', async name => {
    for (const args of [['--delete', '-y', url(`/v/${name}/`)], ['--move', '-y', url(`/v/${name}/`), url('/taken/')]]) {
      const result = await run(...args)
      expect(result.stderr).not.toMatch(/^(Deleted|Moved)/m)
      expect(result.code, args.join(' ')).not.toBe(0)
      expect(stored('v'), args.join(' ')).toEqual(original)
    }
    expect(existsSync(join(ftp.root, 'taken'))).toBe(false)
    await opens(run, url('/v/'))
  })

  it('do not lose their keys', async () => {
    for (const name of ['masterkey.cryptomator', 'vault.cryptomator', ...(process.platform === 'linux' ? [] : ['Masterkey.Cryptomator'])]) {
      for (const env of [{ UDUCK_VAULT_PASSPHRASE: 'correct' }, {}] as Record<string, string>[]) for (const args of [['--delete', '-y', url(`/v/${name}`)], ['--move', '-y', url(`/v/${name}`), url('/taken')]]) {
        const result = await home.run(args, { env: { UDUCK_PASSWORD: 'quack', 'connection.unsecure.warning': 'false', ...env } })
        expect(result.code, `${args.join(' ')}: ${result.stderr}`).toBeGreaterThan(1)
        expect(result.stderr).not.toContain('Unexpected error')
        expect(stored('v'), args.join(' ')).toEqual(original)
      }
    }
    expect((await run('--delete', '-y', url('/v/*.cryptomator'))).code).toBe(5)
    expect(stored('v')).toEqual(original)
  })

  it.runIf(process.platform === 'win32')('are not reached through the names that Windows has for the contents of a folder', async () => {
    const sftp = await startSftp()
    try {
      cpSync(join(ftp.root, 'v'), join(sftp.root, 'v'), { recursive: true })
      home.file('secret.txt', 'NEW CLEAR')
      const at = `sftp://user@127.0.0.1:${sftp.port}/v`, o = { env: { UDUCK_PASSWORD: 'secret', UDUCK_VAULT_PASSPHRASE: 'correct' } }
      const files = () => readdirSync(join(sftp.root, 'v'), { recursive: true, encoding: 'utf8' }).filter(n => statSync(join(sftp.root, 'v', n)).isFile())
      for (const name of ['d::$INDEX_ALLOCATION', 'd:$I30:$INDEX_ALLOCATION']) {
        const before = files()
        expect((await home.run(['--delete', '-y', `${at}/${name}/`], o)).code).not.toBe(0)
        expect(files()).toEqual(before)
        await home.run(['--upload', '-y', `${at}/${name}/`, 'secret.txt'], o)
        expect(files().some(n => readFileSync(join(sftp.root, 'v', n)).includes('NEW CLEAR'))).toBe(false)
      }
    } finally { await sftp.stop() }
  })

  describe('are opened when a wildcard leads into them', () => {
    /** A copy of the vault that a test may damage. */
    let vault: string, number = 0
    beforeEach(async () => {
      vault = `w${number++}x`
      expect((await run('--copy', url('/v/'), url(`/${vault}/`))).code).toBe(0)
    })
    const pattern = (rest: string) => url(`/${vault.slice(0, -1)}?/${rest}`)

    it.each(['d/', '*/', '?/'])('for --delete %s, which means the folders of the user', async rest => {
      expect((await run('--upload', url(`/${vault}/`), home.file('keep.txt', 'clear text'))).code).toBe(0)
      const result = await run('--delete', '-y', pattern(rest))
      expect(result.code, result.stderr).toBe(0)
      expect(result.stderr).toContain(`Deleted /${vault}/d`)
      expect(await run('--list', url(`/${vault}/`))).toMatchObject({ code: 0, stdout: 'a.txt\nkeep.txt\n' })
      expect((await run('--download', url(`/${vault}/a.txt`), 'back.txt', '--existing', 'overwrite')).code).toBe(0)
      expect(home.read('back.txt')).toBe('clear text')
    })

    it('for listings and downloads', async () => {
      expect(await run('--list', pattern('*'))).toMatchObject({ code: 0, stdout: 'a.txt\nd/\n' })
      expect(await run('--list', pattern('d/*'))).toMatchObject({ code: 0, stdout: 'b.txt\n' })
      expect((await run('--download', pattern('d/*.txt'), 'files/')).code).toBe(0)
      expect(home.read('files/b.txt')).toBe('more clear text')
      // The same as without a wildcard: a vault is downloaded decrypted.
      expect((await run('--download', url(`/${vault.slice(0, -1)}?`), 'whole/')).code).toBe(0)
      expect(home.read(`whole/${vault}/d/b.txt`)).toBe('more clear text')
      expect(readdirSync(home.file(`whole/${vault}`)).sort()).toEqual(['a.txt', 'd'])
    })

    it('and each of several with the passphrase of the environment', async () => {
      expect((await run('--copy', url('/v/'), url(`/${vault}2/`))).code).toBe(0)
      expect(await run('--list', url(`/${vault}*/d/*`))).toMatchObject({ code: 0, stdout: 'b.txt\nb.txt\n' })
    })

    it('or nothing happens without the passphrase', async () => {
      const before = stored(vault)
      for (const passphrase of [undefined, 'wrong']) for (const args of [['--delete', '-y', pattern('d/')], ['--delete', '-y', pattern('*/')], ['--delete', '-y', pattern('d/*')], ['--list', pattern('*')], ['--download', pattern('d/'), 'out/']]) {
        const result = await home.run(args, { env: { UDUCK_PASSWORD: 'quack', 'connection.unsecure.warning': 'false', ...(passphrase !== undefined && { UDUCK_VAULT_PASSPHRASE: passphrase }) } })
        expect(result, args.join(' ')).toMatchObject({ code: 4, stdout: '' })
      }
      expect(stored(vault)).toEqual(before)
      expect(existsSync(home.file('out'))).toBe(false)
    })
  })

  it.each(['cryptomator.vault.autodetect', 'cryptomator.enable'])('are ordinary folders when %s is false, as the documentation warns', async preference => {
    const at = `off-${preference.split('.').at(-1)}`, off = (...args: string[]) => home.run(args, { env: { UDUCK_PASSWORD: 'quack', 'connection.unsecure.warning': 'false', [preference]: 'false' } })
    expect((await run('--copy', url('/v/'), url(`/${at}/`))).code).toBe(0)
    expect((await off('--list', url(`/${at}/`))).stdout).toMatch(/^d\/\nmasterkey\.cryptomator\n(.*\n)?vault\.cryptomator\n/)
    // The complete folder can be moved without harm.
    expect((await off('--move', url(`/${at}/`), url(`/${at}-moved/`))).code).toBe(0)
    expect(stored(`${at}-moved`)).toEqual(original)
    await opens(run, url(`/${at}-moved/`))
    expect(await off('--delete', url(`/${at}-moved/d/`))).toMatchObject({ code: 0, stderr: `Deleted /${at}-moved/d\n` })
    expect(stored(`${at}-moved`)).toEqual(Object.fromEntries(Object.entries(original).filter(([name]) => !name.startsWith('d/'))))
  })

  it('encrypt again what stays inside of them', async () => {
    expect((await run('--copy', url('/v/a.txt'), url('/v/d/c.txt'))).code).toBe(0)
    expect((await run('--move', url('/v/d/c.txt'), url('/v/c.txt'))).code).toBe(0)
    expect((await run('--list', url('/v/'))).stdout).toBe('a.txt\nc.txt\nd/\n')
    expect(Object.values(stored('v')).some(v => Buffer.from(v, 'base64').includes('clear text'))).toBe(false)
    expect((await run('--delete', url('/v/c.txt'))).code).toBe(0)
  })
})
