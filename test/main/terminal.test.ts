import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, win32 } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import type { Host } from '../../src/core/contracts/index.ts'
import { fillTemplate, SCRIPT, shellQuote, terminalCommand, windowsQuote } from '../../src/main/terminal.ts'
import type { TerminalCommand } from '../../src/main/terminal.ts'

const dir = resolve('.tmp/electron-main/terminal test')
const marker = join(dir, 'injected.txt')
const received = join(dir, 'received.json')
/** Stands in for ssh: prints and stores the arguments it was given. */
const echo = join(dir, 'echo.cjs')
beforeAll(() => { mkdirSync(dir, { recursive: true }); writeFileSync(echo, 'const args = JSON.stringify(process.argv.slice(2)); require("node:fs").writeFileSync(__dirname + "/received.json", args); console.log(args)') })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const host = (h: Partial<Host> = {}): Host => ({ uuid: 'u', protocol: 'sftp', hostname: 'example.net', port: 2222, username: 'alice', ...h })
const NASTY = [
  '/plain', '/with space', "/it's", '/a"b', '/a\\', '/a\\"b', '/%PATH%', '/!DUCK_TITLE!', '/^caret^', '/$(touch x)`id`$HOME', '/a;b', '/-n', '/鸭子 é',
  `/x" & echo y> "${marker}" & "`, `/x & echo y> ${marker}`, `/x' ; echo y > '${marker.replaceAll('\\', '/')}' ; '`, `/x| echo y> ${marker}`,
]
/** Not the `sh` of Debian and Ubuntu, which does not let anybody replace `exec`. */
const sh = ['C:/Program Files/Git/bin/sh.exe', '/bin/bash', '/bin/sh'].find(f => existsSync(f))
/** What the remote shell makes of its command line; `$SHELL` prints the folder instead of starting. */
const remoteFolder = (command: string) => execFileSync(sh!, ['-c', `cd() { printf %s "$1"; }; exec() { :; }; ${command}`], { encoding: 'utf8' })

describe.runIf(process.platform === 'win32')('Windows', () => {
  const find = (name: string) => name === 'ssh.exe' ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : name.includes('putty') ? name : undefined
  /** Runs the command in a console without a window, with the stand-in in place of ssh.exe. */
  async function run(c: TerminalCommand): Promise<string[]> {
    // Like ssh.exe a program for the console. Electron is none: cmd.exe does not wait for it.
    const program = process.versions.electron ? 'node.exe' : process.execPath
    // Quoted only if the original is, because cmd.exe needs that.
    const env = { ...process.env, ...c.env, DUCK_COMMAND: c.env!.DUCK_COMMAND!.replace(/^(?:(")[^"]*"|\S+)/, (_, quote = '') => `${quote}${program}${quote} ${windowsQuote(echo)}`) }
    expect(c.verbatim).toBe(true)
    // The console ends early when its input does, so that stays open.
    const child = spawn(c.file, [`--headless ${c.args[0]}`], { env, windowsVerbatimArguments: true, stdio: ['pipe', 'ignore', 'ignore'], timeout: 15_000 })
    await once(child, 'exit')
    return JSON.parse(readFileSync(received, 'utf8')) as string[]
  }
  afterEach(() => rmSync(received, { force: true }))
  test.each(NASTY)('folder %s arrives unchanged through cmd.exe', async folder => {
    const args = await run(terminalCommand('win32', host(), folder, { find }))
    expect(args.slice(0, -1)).toEqual(['-t', '-p', '2222', '-l', 'alice', '--', 'example.net'])
    if (sh) expect(remoteFolder(args.at(-1)!)).toBe(folder)
    expect(existsSync(marker)).toBe(false)
  })
  test('user, server and key file are protected as well', async () => {
    const h = host({ username: 'DOM\\a&calc', hostname: 'h|calc', identityFile: 'C:\\my keys\\id_rsa' })
    expect((await run(terminalCommand('win32', h, '/', { find }))).slice(0, -1)).toEqual(['-t', '-p', '2222', '-l', 'DOM\\a&calc', '-i', 'C:\\my keys\\id_rsa', '--', 'h|calc'])
  })
  test('a program of the same name in the current folder is not started instead', async () => {
    const planted = join(dir, 'planted')
    mkdirSync(planted, { recursive: true })
    for (const name of ['conhost.exe', 'cmd.exe']) copyFileSync('C:\\Windows\\System32\\where.exe', join(planted, name))
    const c = terminalCommand('win32', host(), '/', { find })
    expect(c.file).toBe(win32.join(process.env.SystemRoot!, 'System32', 'conhost.exe'))
    expect(c.args[0]).toMatch(/^"[a-z]:\\[^"]*\\System32\\cmd\.exe" \/d /i)
    const before = process.cwd()
    process.chdir(planted)
    try { expect((await run(c)).at(-2)).toBe('example.net') } finally { process.chdir(before) }
  })
  test('PuTTY gets the remote command in a file', () => {
    const c = terminalCommand('win32', host(), '/a b', { find, command: 'D:\\tools\\putty.exe' })
    expect(c).toMatchObject({ file: 'D:\\tools\\putty.exe', args: ['-ssh', '-t', '-P', '2222', '-l', 'alice', '-m', SCRIPT, 'example.net'], script: { extension: '.txt' } })
    expect(c.script!.content).toBe("cd '/a b'; exec \"$SHELL\" -l")
  })
  test('PuTTY in the home folder stands in for a missing or unwanted ssh.exe', () => {
    const both = (name: string) => find(name) ?? (name.endsWith('putty.exe') ? name : undefined)
    expect(terminalCommand('win32', host(), '/', { find: both, home: 'C:\\Users\\a' }).file).toMatch(/conhost\.exe$/)
    expect(terminalCommand('win32', host(), '/', { find: both, home: 'C:\\Users\\a', openssh: false }).file).toBe('C:\\Users\\a\\putty.exe')
    expect(() => terminalCommand('win32', host(), '/', { find: name => name === 'ssh.exe' ? name : undefined, home: 'C:\\Users\\a', openssh: false })).toThrow(/OpenSSH client/)
  })
  test('a missing ssh.exe is explained', () => {
    expect(() => terminalCommand('win32', host(), '/', { find: () => undefined })).toThrow(/OpenSSH client is not installed/)
  })
})

describe.runIf(sh)('POSIX shells', () => {
  const local = (script: string) => execFileSync(sh!, ['-c', script], { encoding: 'utf8' })
  const print = `ssh() { ${shellQuote(process.execPath.replaceAll('\\', '/'))} ${shellQuote(echo.replaceAll('\\', '/'))} "$@"; };`
  // Git's shell on Windows converts arguments that look like paths unless told otherwise.
  const env = { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' }
  const ssh = (script: string) => JSON.parse(execFileSync(sh!, ['-c', print + script], { encoding: 'utf8', env })) as string[]

  test.each(NASTY)('quoted %s is one word', text => { expect(local(`printf %s ${shellQuote(text)}`)).toBe(text) })

  test.each(NASTY)('macOS script and Linux arguments carry the folder %s', folder => {
    const mac = terminalCommand('darwin', host(), folder, { find: () => undefined })
    expect(mac).toMatchObject({ file: '/usr/bin/open', args: [SCRIPT], script: { extension: '.command' } })
    expect(mac.script!.content).toMatch(/^#!\/bin\/sh\nrm -f -- "\$0"\nexec ssh /)
    expect(remoteFolder(ssh(mac.script!.content.replace(/^.*\n.*\nexec /, '')).at(-1)!)).toBe(folder)
    const linux = terminalCommand('linux', host(), folder, { find: n => n === 'xterm' ? '/usr/bin/xterm' : undefined })
    expect([linux.file, ...linux.args.slice(0, -1)]).toEqual(['/usr/bin/xterm', '-e', 'sh', '-c', 'ssh "$@"; [ $? -ne 255 ] || read -r _', 'ssh', '-t', '-p', '2222', '-l', 'alice', '--', 'example.net'])
    expect(remoteFolder(linux.args.at(-1)!)).toBe(folder)
  })

  // The documented form of the hidden option.
  const template = 'ssh -t {0} {1}@{2} -p {3} "cd {4} && exec \\$SHELL -l"'
  test.each(NASTY)('the custom command carries the folder %s', folder => {
    const args = ssh(fillTemplate(template, [['-i', '/my keys/id'], 'alice', 'example.net', '2222', folder]))
    expect(args.slice(0, -1)).toEqual(['-t', '-i', '/my keys/id', 'alice@example.net', '-p', '2222'])
    expect(args.at(-1)).toMatch(/&& exec \$SHELL -l$/)
    expect(remoteFolder(args.at(-1)!)).toBe(folder)
    expect(existsSync(marker)).toBe(false)
  })
  test.each(NASTY)('and inside single quotes %s', folder => { expect(remoteFolder(ssh(fillTemplate("ssh h 'cd {4}'", ['', '', '', '', folder]))[1]!)).toBe(folder) })
  test('an unused key file leaves no gap', () => { expect(fillTemplate('ssh {0} {2}', ['', '', 'h'])).toBe('ssh  h') })
})

test('names that could act as options or break lines are refused', () => {
  const find = (n: string) => n
  for (const h of [{ hostname: '-oProxyCommand=calc' }, { username: '-x' }, { hostname: '' }, { username: 'a\nb' }]) {
    for (const p of ['win32', 'darwin', 'linux'] as const) expect(() => terminalCommand(p, host(h), '/', { find })).toThrow(/characters that cannot be passed/)
  }
  expect(() => terminalCommand('linux', host(), '/a\nb', { find })).toThrow()
  expect(() => terminalCommand('linux', host({ protocol: 'ftp' }), '/', { find })).toThrow(/Only SFTP/)
})

test('the preferred Linux terminal comes first and a missing one is explained', () => {
  const find = (n: string) => `/usr/bin/${n.split('/').pop()}`
  const start = (preferred: string) => { const c = terminalCommand('linux', host(), '/', { find, preferred }); return [c.file, ...c.args].slice(0, 3) }
  expect(start('kitty')).toEqual(['/usr/bin/kitty', 'sh', '-c'])
  expect(start('/opt/st')).toEqual(['/usr/bin/st', '-e', 'sh'])
  expect(() => terminalCommand('linux', host(), '/', { find: () => undefined })).toThrow(/TERMINAL/)
  expect(terminalCommand('darwin', host(), '/', { find, bundle: 'com.googlecode.iterm2' }).args).toEqual(['-b', 'com.googlecode.iterm2', SCRIPT])
})
