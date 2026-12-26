import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startProvider } from '../core/auth/provider.ts'
import { bundle, converse, createHome, python, startFtp, startS3, startSftp, startWebdav } from './support.ts'
import type { Home, PythonServer } from './support.ts'

/** Amazon S3 without encryption, for moto. */
const PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Protocol</key><string>s3</string><key>Vendor</key><string>moto</string><key>Description</key><string>Test server</string>
<key>Scheme</key><string>http</string><key>Schemes</key><array><string>moto</string></array>
<key>Default Hostname</key><string>127.0.0.1</string><key>Default Port</key><string>PORT</string>
<key>Properties</key><dict><key>s3.bucket.virtualhost.disable</key><string>true</string></dict>
</dict></plist>`

describe.skipIf(!python)('uduck with other servers', () => {
  let cli: string, sftp: PythonServer, ftp: PythonServer, dav: PythonServer, s3: PythonServer, home: Home
  beforeAll(async () => { [cli, sftp, ftp, dav, s3] = await Promise.all([bundle(), startSftp(), startFtp(), startWebdav(), startS3()]) })
  afterAll(() => Promise.all([sftp, ftp, dav, s3].map(s => s?.stop())))
  beforeEach(() => { home = createHome(cli) })
  afterEach(() => home.remove())

  const profile = () => home.file('moto.cyberduckprofile', PROFILE.replace('PORT', String(s3.port)))
  const inS3 = (args: string[], env: Record<string, string> = {}) => home.run(['--profile', profile(), '--username', 'AKIDEXAMPLE', '--assumeyes', ...args], { env: { UDUCK_PASSWORD: 'secret-key', ...env } })

  it.each([
    ['FTP', () => `ftp://duck@127.0.0.1:${ftp.port}/`, 'quack', () => ftp.root],
    ['WebDAV', () => `dav://tester@127.0.0.1:${dav.port}/`, 's3cret:pass', () => dav.root],
  ])('transfers, lists, moves and deletes over %s', async (_, base, password, root) => {
    const run = (...args: string[]) => home.run([...args, '-y'], { env: { UDUCK_PASSWORD: password } })
    home.file('dir/a.txt', 'A'); home.file('dir/sub/ü ñ.txt', 'U')
    expect(await run('--upload', base(), 'dir')).toMatchObject({ code: 0, stdout: '' })
    expect(readFileSync(join(root(), 'dir/sub/ü ñ.txt'), 'utf8')).toBe('U')
    expect(await run('--list', base() + 'dir/')).toMatchObject({ code: 0, stdout: 'a.txt\nsub/\n' })
    expect((await run('--longlist', base() + 'dir/a.txt')).stdout).toMatch(/^-.{9} +1 \d{4}-.* a\.txt\n$/)
    expect((await run('--download', base() + 'dir/sub/%C3%BC%20%C3%B1.txt', 'back.txt')).code).toBe(0)
    expect(home.read('back.txt')).toBe('U')
    expect((await run('--move', base() + 'dir/a.txt', base() + 'dir/b.txt')).code).toBe(0)
    expect((await run('--copy', base() + 'dir/b.txt', base() + 'dir/c.txt')).code).toBe(0)
    expect((await run('--list', base() + 'dir/*.txt')).stdout).toBe('b.txt\nc.txt\n')
    expect((await run('--delete', base() + 'dir/')).code).toBe(0)
    expect(existsSync(join(root(), 'dir'))).toBe(false)
    expect((await home.run(['--list', base()], { env: { UDUCK_PASSWORD: 'wrong' } })).code).toBe(4)
  })

  it('works with buckets of S3 through a profile that is not installed', async () => {
    expect(await inS3(['--mkdir', 'moto:/pictures/'])).toMatchObject({ code: 0 })
    expect((await inS3(['--list', 'moto:/'])).stdout).toBe('pictures/\n')
    home.file('a.txt', 'A'); home.file('dir/b.txt', 'B')
    expect((await inS3(['--upload', 'moto:/pictures/2026/', 'a.txt', 'dir'])).code).toBe(0)
    expect((await inS3(['--list', 'moto:pictures/2026/'])).stdout).toBe('a.txt\ndir/\n')
    // Without a scheme, the profile decides.
    expect((await inS3(['--list', '/pictures/2026/*.txt'])).stdout).toBe('a.txt\n')
    expect((await inS3(['--download', 'moto:/pictures/2026/', 'out/'])).code).toBe(0)
    expect(home.read('out/dir/b.txt')).toBe('B')
    expect((await inS3(['--copy', 'moto:/pictures/2026/', 'moto:/pictures/copy/'])).code).toBe(0)
    expect((await inS3(['--list', 'moto:/pictures/copy/'])).stdout).toBe('a.txt\ndir/\n')
    expect((await inS3(['--delete', 'moto:/pictures/'])).code).toBe(0)
    expect((await inS3(['--list', 'moto:/'])).stdout).toBe('')
    expect((await inS3(['--list', 'moto:/pictures/'])).code).toBe(5)
    expect(existsSync(join(home.path, 'support', 'Profiles', 'moto.cyberduckprofile'))).toBe(false)
  })

  it('sets metadata and access of uploads from the environment', async () => {
    expect((await inS3(['--mkdir', 'moto:/meta/'])).code).toBe(0)
    home.file('feed', '<a/>')
    expect((await inS3(['--upload', 'moto:/meta/', 'feed'], { 's3.metadata.default': 'Content-Type=application/xml', 's3.acl.default': 'public-read' })).code).toBe(0)
    const response = await fetch(`http://127.0.0.1:${s3.port}/meta/feed`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/xml')
  })

  it('copies between two servers, each with its own password', async () => {
    mkdirSync(join(sftp.root, 'from')); writeFileSync(join(sftp.root, 'from/x.txt'), 'X')
    const source = `sftp://user@127.0.0.1:${sftp.port}/from`, target = `ftp://duck@127.0.0.1:${ftp.port}/to`
    const env = { UDUCK_PASSWORD: 'secret', UDUCK_TARGET_PASSWORD: 'quack' }
    expect(await home.run(['--copy', source + '/x.txt', target + '.txt', '-y'], { env })).toMatchObject({ code: 0, stdout: '' })
    expect(readFileSync(join(ftp.root, 'to.txt'), 'utf8')).toBe('X')
    expect((await home.run(['--copy', source + '/', target + '/', '-y'], { env })).code).toBe(0)
    expect(readFileSync(join(ftp.root, 'to/x.txt'), 'utf8')).toBe('X')
    // The password of the first server is not tried at the second one.
    const refused = await home.run(['--copy', source + '/x.txt', target + '2.txt', '-y'], { env: { UDUCK_PASSWORD: 'secret' } })
    expect(refused.code).toBe(4)
    expect((await home.run(['--move', source + '/x.txt', target + '2.txt', '-y'], { env })).code).toBe(2)
  })

  it('logs in anonymously', async () => {
    writeFileSync(join(ftp.root, 'public.txt'), 'p')
    expect((await home.run(['--user', 'anonymous', '--list', `ftp://127.0.0.1:${ftp.port}/public.txt`, '-y'])).stdout).toBe('public.txt\n')
  })

  it('says when there is no content delivery network', async () => {
    expect((await inS3(['--mkdir', 'moto:/cdn/'])).code).toBe(0)
    const result = await inS3(['--purge', 'moto:/cdn/index.html'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('no content delivery network')
  })

  describe('vaults written by Cryptomator', () => {
    const passphrase = { UDUCK_VAULT_PASSPHRASE: 'correct horse battery staple' }
    beforeAll(async () => {
      // An object store has no limit for paths, unlike the test servers on Windows.
      const { files } = JSON.parse(gunzipSync(readFileSync('test/core/cryptomator/fixtures/v8-gcm.json.gz')).toString()) as { files: Record<string, string> }
      const put = async (path: string, body?: Buffer) => { expect((await fetch(`http://127.0.0.1:${s3.port}/vaults${path}`, { method: 'PUT', ...(body && { body: new Uint8Array(body) }) })).ok).toBe(true) }
      await put('')
      for (const [path, data] of Object.entries(files)) await put('/my vault/' + path.split('/').map(encodeURIComponent).join('/'), Buffer.from(data, 'base64'))
    })

    it('are found and unlocked for listings and downloads', async () => {
      const listing = await inS3(['--list', 'moto:/vaults/my vault/'], passphrase)
      expect(listing.code).toBe(0)
      expect(listing.stdout.split('\n')).toEqual(expect.arrayContaining(['hello.txt', 'nested/', 'Ünïcödé 中文 🦆.txt']))
      expect((await inS3(['--download', 'moto:/vaults/my vault/hello.txt', './'], passphrase)).code).toBe(0)
      expect(home.read('hello.txt')).toBe('Hello, vault!\n')
      expect((await inS3(['--download', 'moto:/vaults/my vault/nested/deeper/', 'deeper/', '--vault', '/vaults/my vault/'], passphrase)).code).toBe(0)
      expect(home.read('deeper/deepest/file.txt')).toBe('three levels down')
      expect((await inS3(['--list', 'moto:/vaults/my vault/*.bin'], passphrase)).stdout).toContain('70000.bin\n')
    })

    it('receive encrypted files, also in folders inside of them', async () => {
      home.file('secret plan.txt', 'plan')
      expect((await inS3(['--upload', 'moto:/vaults/my vault/nested/', 'secret plan.txt'], passphrase)).code).toBe(0)
      expect((await inS3(['--list', 'moto:/vaults/my vault/nested/'], passphrase)).stdout).toContain('secret plan.txt\n')
      const keys = await (await fetch(`http://127.0.0.1:${s3.port}/vaults`)).text()
      expect(keys).not.toContain('plan')
      expect((await inS3(['--move', 'moto:/vaults/my vault/nested/secret plan.txt', 'moto:/vaults/my vault/after/moved.txt'], passphrase)).code).toBe(0)
      expect((await inS3(['--download', 'moto:/vaults/my vault/after/moved.txt', './'], passphrase)).code).toBe(0)
      expect(home.read('moved.txt')).toBe('plan')
    })

    it('stay closed without the right passphrase, and nothing is stored in the clear', async () => {
      home.file('leak.txt', 'leak')
      for (const env of [{}, { UDUCK_VAULT_PASSPHRASE: 'wrong-phrase' }]) {
        for (const args of [['--list', 'moto:/vaults/my vault/'], ['--upload', 'moto:/vaults/my vault/nested/', 'leak.txt'], ['--upload', 'moto:/vaults/my vault/', 'leak.txt']]) {
          const result = await inS3(args, env)
          expect(result, args.join(' ')).toMatchObject({ code: 4, stdout: '' })
          expect(result.stderr).toContain('UDUCK_VAULT_PASSPHRASE')
          expect(result.stderr).not.toContain('wrong-phrase')
        }
      }
      expect(await (await fetch(`http://127.0.0.1:${s3.port}/vaults`)).text()).not.toContain('leak')
      const encrypted = await inS3(['--list', 'moto:/vaults/my vault/'], { 'cryptomator.vault.autodetect': 'false' })
      expect(encrypted.stdout).toContain('masterkey.cryptomator\n')
    })
  })

  it('signs in through the browser', async () => {
    const provider = await startProvider()
    try {
      const file = home.file('oidc.cyberduckprofile', PROFILE.replace('PORT', String(s3.port)).replace('<key>Properties</key><dict>', [
        ...Object.entries({ 'OAuth Client ID': 'my-client', 'OAuth Authorization Url': `${provider.url}/authorize?tenant=a%20b`, 'OAuth Token Url': `${provider.url}/token`, 'OAuth Redirect Url': 'http://127.0.0.1:0/callback' }).map(([k, v]) => `<key>${k}</key><string>${v}</string>`),
        '<key>Scopes</key><array><string>openid</string></array>', '<key>Properties</key><dict>',
        `<key>role_arn</key><string>arn:aws:iam::123456789012:role/web</string><key>s3.sts.endpoint</key><string>http://127.0.0.1:${s3.port}</string>`,
      ].join('')))
      const args = ['--profile', file, '--list', 'moto:/']
      // Follows the redirect like a browser after the user has agreed.
      const browser = home.file('browser.cjs', 'fetch(process.argv.at(-1))')
      const opened = await converse(home, args, [], { env: { BROWSER: `"${process.execPath}" "${browser}"` } })
      expect(opened.output).toContain('/authorize?tenant=a%20b')
      expect(opened.code).toBe(0)
      expect(provider.count('authorization_code')).toBe(1)
      const alone = await home.run(args)
      expect(alone.code).toBe(4)
      expect(alone.stderr).toContain('needs a browser')
    } finally { provider.close() }
  })
})
