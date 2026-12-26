import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startProvider } from '../core/auth/provider.ts'
import { bundle, converse, createHome, PROFILE, python, runInside, startFtp, startS3, startSftp, startWebdav } from './support.ts'
import type { Home, PythonServer } from './support.ts'

/** Creates a distribution and prints its id, or prints the invalidated paths of one. */
const CLOUDFRONT = `import boto3, sys
url, action, value = sys.argv[1:]
client = boto3.client('cloudfront', endpoint_url=url, region_name='us-east-1', aws_access_key_id='x', aws_secret_access_key='x')
if action == 'paths':
    batches = client.list_invalidations(DistributionId=value)['InvalidationList'].get('Items', [])
    print(' '.join(sorted(p for b in batches for p in client.get_invalidation(DistributionId=value, Id=b['Id'])['Invalidation']['InvalidationBatch']['Paths']['Items'])))
else:
    amazon = value.endswith('.amazonaws.com')
    origin = {'S3OriginConfig': {'OriginAccessIdentity': ''}} if amazon else {'CustomOriginConfig': {'HTTPPort': 80, 'HTTPSPort': 443, 'OriginProtocolPolicy': 'https-only'}}
    print(client.create_distribution(DistributionConfig={'CallerReference': value, 'Comment': '', 'Enabled': True,
        'Origins': {'Quantity': 1, 'Items': [{'Id': 'o', 'DomainName': value, **origin}]},
        'DefaultCacheBehavior': {'TargetOriginId': 'o', 'ViewerProtocolPolicy': 'allow-all', 'MinTTL': 0, 'ForwardedValues': {'QueryString': False, 'Cookies': {'Forward': 'none'}}}})['Distribution']['Id'])`
const boto = (...args: string[]) => execFileSync(python!, ['-c', CLOUDFRONT, ...args], { env: { ...process.env, AWS_CONFIG_FILE: 'none', AWS_SHARED_CREDENTIALS_FILE: 'none' } }).toString().trim()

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

  it('sets region, metadata and access', async () => {
    expect((await inS3(['--mkdir', 'moto:/meta/', '--region', 'eu-central-1'])).code).toBe(0)
    expect(await (await fetch(`http://127.0.0.1:${s3.port}/meta?location`)).text()).toContain('eu-central-1')
    home.file('feed', '<a/>')
    expect((await inS3(['--upload', 'moto:/meta/', 'feed'], { 's3.metadata.default': 'Content-Type=application/xml', 's3.acl.default': 'public-read' })).code).toBe(0)
    const response = await fetch(`http://127.0.0.1:${s3.port}/meta/feed`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/xml')
  })

  it('leaves previous versions in a bucket that keeps them', async () => {
    expect((await inS3(['--mkdir', 'moto:/versions/'])).code).toBe(0)
    const bucket = `http://127.0.0.1:${s3.port}/versions`
    await fetch(bucket + '?versioning', { method: 'PUT', body: '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>' })
    home.file('a.txt', 'a'); home.file('b.txt', 'b')
    expect((await inS3(['--upload', 'moto:/versions/', 'a.txt', 'b.txt'])).code).toBe(0)
    expect((await inS3(['--delete', 'moto:/versions/a.txt'])).code).toBe(0)
    expect((await inS3(['--delete', 'moto:/versions/b*'])).code).toBe(0)
    expect((await inS3(['--list', 'moto:/versions/'])).stdout).toBe('')
    const versions = await (await fetch(bucket + '?versions')).text()
    expect(versions.match(/<DeleteMarker>/g)).toHaveLength(2)
    expect(versions.match(/<Version>/g)).toHaveLength(2)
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

  it('gives the password to the only server when the other side is the local disk', async () => {
    home.file('x.txt', 'X')
    const disk = 'file:' + home.file('.').replaceAll('\\', '/'), target = `ftp://duck@127.0.0.1:${ftp.port}/from-disk.txt`
    expect((await home.run(['--copy', disk + '/x.txt', target, '-y'], { env: { UDUCK_PASSWORD: 'quack' } })).code).toBe(0)
    expect(readFileSync(join(ftp.root, 'from-disk.txt'), 'utf8')).toBe('X')
    expect((await home.run(['--copy', target, disk + '/y.txt', '-y'], { env: { UDUCK_PASSWORD: 'quack' } })).code).toBe(0)
    expect(home.read('y.txt')).toBe('X')
  })

  it('tells when files with the same name get a number', async () => {
    home.file('a/i.txt', '1'); home.file('b/i.txt', '2')
    const result = await home.run(['--upload', `ftp://duck@127.0.0.1:${ftp.port}/twice/`, 'a/i.txt', 'b/i.txt', '-y'], { env: { UDUCK_PASSWORD: 'quack' } })
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('get a number: /twice/i.txt')
    expect(readdirSync(join(ftp.root, 'twice')).sort()).toEqual(['i (2).txt', 'i.txt'])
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

  it('invalidates files in CloudFront', async () => {
    // Everything that is meant for Amazon ends up at moto, which also shows that the proxy of the environment is used.
    const targets: string[] = []
    const proxy = createServer().on('connect', (request, client: Socket, head: Buffer) => {
      targets.push(request.url!)
      const upstream = connect(s3.port, '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); upstream.write(head); client.pipe(upstream).pipe(client) })
      for (const socket of [client, upstream]) socket.on('error', () => { client.destroy(); upstream.destroy() })
    })
    await new Promise<void>(done => proxy.listen(0, '127.0.0.1', done))
    try {
      const moto = `http://127.0.0.1:${s3.port}`
      const id = boto(moto, 'create', 'site.s3.amazonaws.com')
      const file = home.file('aws.cyberduckprofile', PROFILE.replace('PORT', '80').replace('<string>127.0.0.1</string>', '<string>s3.amazonaws.com</string>'))
      const env = { UDUCK_PASSWORD: 'k', http_proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, UPLOADDUCK_CONNECTION_PROXY_ENABLE: 'true', UPLOADDUCK_S3_CLOUDFRONT_ENDPOINT: moto }
      const run = (...args: string[]) => home.run(['--profile', file, '-u', 'AKIDEXAMPLE', ...args], { env })
      expect((await run('--mkdir', 'moto:/site/')).code).toBe(0)
      for (const path of ['moto:/site/index.html', 'moto:/site/css/']) expect(await run('--purge', path)).toMatchObject({ code: 0, stdout: '' })
      expect(boto(moto, 'paths', id)).toBe('/css/* /index.html')
      expect(new Set(targets.map(t => t.replace(/^.*(amazonaws\.com:80)$/, '$1')))).toEqual(new Set(['amazonaws.com:80']))
      expect((await run('--mkdir', 'moto:/other/')).code).toBe(0)
      const none = await run('--purge', 'moto:/other/')
      expect(none.code).toBe(5)
      expect(none.stderr).toContain('There is no distribution')
      expect((await run('--purge', 'moto:/')).code).toBe(2)
    } finally { proxy.close(); proxy.closeAllConnections() }
  })

  it('invalidates files of a web server behind CloudFront, below the folder of its bookmark', async () => {
    const moto = `http://127.0.0.1:${s3.port}`, id = boto(moto, 'create', 'www.example.net')
    const bookmarks = join(home.path, 'support', 'Bookmarks')
    mkdirSync(bookmarks)
    writeFileSync(join(bookmarks, 'web.duck'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${Object.entries({
      'Protocol': 'ftp', 'UUID': 'web', 'Hostname': '127.0.0.1', 'Port': ftp.port, 'Username': 'duck', 'Path': '/htdocs', 'Web URL': 'https://www.example.net/',
    }).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join('')}</dict></plist>`)
    const secrets = new Map([[`UploadDuck: ftp://127.0.0.1:${ftp.port}|duck`, 'quack']])
    const { code, messages } = await runInside(home, ['--purge', `ftp://127.0.0.1:${ftp.port}/htdocs/css/`, '-y'], { secrets, answers: ['AKIDEXAMPLE', 'secret-key'], env: { UPLOADDUCK_S3_CLOUDFRONT_ENDPOINT: moto } })
    expect(code, messages.join('\n')).toBe(0)
    expect(boto(moto, 'paths', id)).toBe('/css/*')
  })

  it.runIf(process.platform === 'win32')('understands drive letters in file URLs', async () => {
    home.file('disk/f.txt', 'F')
    const folder = home.file('disk')
    for (const url of [`file:${folder}\\`, `file:/${folder}/`, `file://${folder}/`, `file:///${folder.replaceAll('\\', '/')}/`]) expect(await home.run(['--list', url]), url).toMatchObject({ code: 0, stdout: 'f.txt\n' })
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

    it('are not left out by mistake', async () => {
      home.file('a.txt', 'a')
      const outside = await inS3(['--upload', 'moto:/vaults/other/', 'a.txt', '--vault', '/vaults/my vault/'], passphrase)
      expect(outside.code).toBe(2)
      expect(outside.stderr).toContain('is not in the vault')
      expect((await inS3(['--list', 'moto:/vaults/'], passphrase)).stdout).toBe('my vault/\n')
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
      for (const env of [{}, { UDUCK_VAULT_PASSPHRASE: 'wrong-phrase' }] as Record<string, string>[]) {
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

  it('refuses an unknown certificate, unless told otherwise', async () => {
    const secure = await startFtp({ tls: 'explicit' })
    try {
      writeFileSync(join(secure.root, 'a.txt'), 'a')
      const args = ['--list', `ftps://duck@127.0.0.1:${secure.port}/`], env = { UDUCK_PASSWORD: 'quack' }
      const refused = await home.run(args, { env })
      expect(refused).toMatchObject({ code: 4, stdout: '' })
      expect(refused.stderr).toMatch(/self-signed[\s\S]*SHA-256/)
      const accepted = await home.run([...args, '-y'], { env })
      expect(accepted).toMatchObject({ code: 0, stdout: 'a.txt\n' })
      expect(accepted.stderr).toContain('may not be the one it claims to be')
      // Not for good: the next run asks again.
      expect((await home.run(args, { env })).code).toBe(4)
      expect((await converse(home, args, [['SHA-256[\\s\\S]*Choice \\[n\\]:', 'y\r']], { env })).code).toBe(0)
      expect(await home.run(args, { env })).toMatchObject({ code: 0, stdout: 'a.txt\n' })
    } finally { await secure.stop() }
  })

  it('lets several runs share the files of the application', async () => {
    const base = `ftp://duck@127.0.0.1:${ftp.port}/shared`
    mkdirSync(join(ftp.root, 'shared'))
    const names = Array.from({ length: 6 }, (_, i) => `n${i}.txt`)
    for (const name of names) home.file(name, name)
    const results = await Promise.all(names.map(name => home.run(['--upload', base + '/', name, '-y'], { env: { UDUCK_PASSWORD: 'quack' } })))
    expect(results.map(r => r.code)).toEqual(names.map(() => 0))
    expect(names.map(name => readFileSync(join(ftp.root, 'shared', name), 'utf8'))).toEqual(names)
    // No run leaves its transfer behind in the list of the application.
    expect(readdirSync(join(home.path, 'support', 'Transfers')).filter(n => n !== 'uploads')).toEqual([])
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
      const browser = home.file('browser.py', 'import sys, urllib.request\nurllib.request.urlopen(sys.argv[1]).read()\n')
      const opened = await converse(home, args, [], { env: { BROWSER: `"${python}" "${browser}"` } })
      expect(opened.output).toContain('/authorize?tenant=a%20b')
      expect(opened.code).toBe(0)
      expect(provider.count('authorization_code')).toBe(1)
      const alone = await home.run(args)
      expect(alone.code).toBe(4)
      expect(alone.stderr).toContain('needs a browser')
    } finally { provider.close() }
  })
})
