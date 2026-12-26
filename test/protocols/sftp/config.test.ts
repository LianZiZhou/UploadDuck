import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listHostAliases, resolveHostConfig, splitArguments } from '../../../src/protocols/sftp/config.ts'

describe('ssh_config', () => {
  let dir: string
  let count = 0
  beforeAll(() => { mkdirSync('.tmp/sftp', { recursive: true }); dir = mkdtempSync(resolve('.tmp/sftp/config-')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const write = (text: string, name = `config${count++}`) => { const path = join(dir, name); writeFileSync(path, text); return path }
  const read = (text: string, alias: string, options = {}) => resolveHostConfig(alias, { file: write(text), ...options })

  it('keeps the first value and collects identity files', async () => {
    const config = await read([
      '# comment', 'Host web  # trailing', '  HostName web.example.net', '  Port 2222', '  User=alice', '  IdentityFile ~/.ssh/web', '',
      'Host *', '  User bob', '  Port 22', '  IdentityFile "~/.ssh/with space"', '  IdentitiesOnly yes', '  PreferredAuthentications password,publickey',
    ].join('\r\n'), 'web')
    expect(config).toEqual({
      hostname: 'web.example.net', port: 2222, user: 'alice', identityFiles: [join(homedir(), '.ssh', 'web'), join(homedir(), '.ssh', 'with space')], certificateFiles: [],
      identitiesOnly: true, compression: false, preferredAuthentications: ['password', 'publickey'],
    })
  })
  it('returns the alias when nothing is configured', async () => {
    expect(await resolveHostConfig('plain', { file: join(dir, 'missing') })).toEqual({ hostname: 'plain', identityFiles: [], certificateFiles: [], identitiesOnly: false, compression: false })
  })
  it('matches patterns with negation', async () => {
    const text = 'Host *.example.net !secret.example.net ??.org\n  User star\n'
    expect((await read(text, 'a.example.net')).user).toBe('star')
    expect((await read(text, 'ab.org')).user).toBe('star')
    expect((await read(text, 'abc.org')).user).toBeUndefined()
    expect((await read(text, 'secret.example.net')).user).toBeUndefined()
  })
  it('evaluates Match blocks', async () => {
    const text = [
      'Host alias', '  HostName real.example.net', 'Match host real.example.net user carol,dave', '  Port 1', 'Match originalhost alias', '  IdentityFile /k/original',
      'Match !host real.example.net', '  IdentityFile /k/negated', 'Match exec "exit 0"', '  IdentityFile /k/exec', 'Match final', '  IdentityFile /k/final', 'Match all', '  IdentityFile /k/all',
    ].join('\n')
    const config = await read(text, 'alias', { user: 'dave' })
    expect(config).toMatchObject({ hostname: 'real.example.net', port: 1, identityFiles: ['/k/original', '/k/all'] })
    expect((await read(text, 'alias', { user: 'eve' })).port).toBeUndefined()
  })
  it('expands tokens', async () => {
    process.env.UPLOADDUCK_TEST_DIR = '/env'
    const config = await read('Host box\n  HostName %h.lan\n  User u\n  Port 7\n  IdentityFile ${UPLOADDUCK_TEST_DIR}/%r@%h:%p-%n%%\n  IdentityAgent $UPLOADDUCK_TEST_DIR\n  ProxyCommand nc -x "a b" %h %p # kept\n', 'box')
    expect(config).toMatchObject({ hostname: 'box.lan', identityFiles: ['/env/u@box.lan:7-box%'], identityAgent: '/env', proxyCommand: 'nc -x "a b" box.lan 7 # kept' })
    delete process.env.UPLOADDUCK_TEST_DIR
  })
  it('lets the first of ProxyJump and ProxyCommand win', async () => {
    expect(await read('ProxyJump a,b\nProxyCommand c', 'x')).toMatchObject({ proxyJump: 'a,b' })
    expect((await read('ProxyCommand c\nProxyJump a', 'x')).proxyJump).toBeUndefined()
    const none = await read('Host x\n ProxyJump none\nHost *\n ProxyJump a', 'x')
    expect([none.proxyJump, none.proxyCommand]).toEqual([undefined, undefined])
  })
  it('does not let names add commands to ProxyCommand', async () => {
    for (const host of ['$(touch x)', 'a;b', '-oProxyCommand=x', '`x`', 'a|b', 'a b']) await expect(read('ProxyCommand nc %h %p', host)).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(read('ProxyCommand nc -l %r %h', 'host', { user: "x'; y" })).rejects.toMatchObject({ code: 'invalid-argument' })
    expect((await read('ProxyCommand nc %h %p', 'fe80::1')).proxyCommand).toBe('nc fe80::1 22')
    expect((await read('ProxyCommand nc fixed 22', '$(x)')).proxyCommand).toBe('nc fixed 22')
  })
  it('follows Include with wildcards, only inside blocks that apply', async () => {
    write('Host one\n  User first\n', 'inc-1.conf'); write('User second\nHost two\n  Port 5\n', 'inc-2.conf')
    const text = `Host no\n  Include ${dir}/inc-1.conf\nHost *\n  Include ${dir}/inc-*.conf\nHost three\n`
    expect(await read(text, 'one')).toMatchObject({ user: 'first' })
    expect(await read(text, 'two')).toMatchObject({ user: 'second', port: 5 })
    expect(await listHostAliases(write(text))).toEqual(['no', 'one', 'two', 'three'])
  })
  it('refuses files that include themselves, at once', async () => {
    mkdirSync(join(dir, 'loop.d'))
    // Following every way through these files up to the depth limit would take years.
    for (let i = 0; i < 12; i++) write(`Include ${dir}/loop.d/*\nHost loop${i}\n`, `loop.d/${i}.conf`)
    const started = Date.now()
    await expect(read(`Include ${dir}/loop.d/*\n`, 'x')).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('includes itself') })
    expect(Date.now() - started).toBeLessThan(1000)
  })
  it('reads large files quickly', async () => {
    const text = Array.from({ length: 5000 }, (_, i) => `Host host${i}\n  HostName ${i}.example.net\n  User=user${i}\n  IdentityFile ~/.ssh/id_${i}\n`).join('') + 'x' + ' '.repeat(100_000) + 'y\n'
    const started = Date.now()
    expect(await read(text, 'host4999')).toMatchObject({ hostname: '4999.example.net', user: 'user4999' })
    expect(Date.now() - started).toBeLessThan(1000)
  })
  it('splits arguments like OpenSSH', () => {
    expect(splitArguments('a "b c" d\\ e C:\\Users\\x\\.ssh\\id \'q "r\' # comment')).toEqual(['a', 'b c', 'd e', 'C:\\Users\\x\\.ssh\\id', 'q "r'])
    expect(splitArguments('a#b #c')).toEqual(['a#b'])
  })
})
