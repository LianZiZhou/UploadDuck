import { isAbsolute } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeError, exitCode } from '../../src/cli/errors.ts'
import { fit, formatDuration, formatLong, formatMode, formatSize, printable } from '../../src/cli/format.ts'
import { createPlatform, parseInternetSettings, parseScutil, proxyFor, splitCommand, systemProgram } from '../../src/cli/platform.ts'
import { BackendError } from '../../src/core/errors.ts'
import { makeItem } from '../../src/core/util/paths.ts'

const secure = new URL('https://files.example.net:443/'), plain = new URL('http://files.example.net:80/')

describe('system proxy of Windows', () => {
  const settings = (enabled: number, server: string, bypass = '') => [
    '', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '    User Agent    REG_SZ    Mozilla/4.0',
    `    ProxyEnable    REG_DWORD    0x${enabled}`, `    ProxyServer    REG_SZ    ${server}`, ...(bypass ? [`    ProxyOverride    REG_SZ    ${bypass}`] : []), '',
  ].join('\r\n')
  it('uses one server for everything', () => {
    const rules = parseInternetSettings(settings(1, 'proxy:8080', '*.example.org;10.*;<local>'))
    expect(proxyFor(rules, secure)).toBe('PROXY proxy:8080')
    expect(proxyFor(rules, new URL('https://a.example.org/'))).toBe('DIRECT')
    expect(proxyFor(rules, new URL('https://intranet/'))).toBe('DIRECT')
  })
  it('uses different servers', () => {
    const rules = parseInternetSettings(settings(1, 'http=a:80;https=http://b:81/;ftp=x:1'))
    expect([proxyFor(rules, plain), proxyFor(rules, secure)]).toEqual(['PROXY a:80', 'PROXY b:81'])
    expect(proxyFor(parseInternetSettings(settings(1, 'socks=c:1080')), secure)).toBe('SOCKS5 c:1080')
  })
  it('is off or missing', () => {
    expect(proxyFor(parseInternetSettings(settings(0, 'proxy:8080')), secure)).toBe('DIRECT')
    expect(proxyFor(parseInternetSettings(''), secure)).toBe('DIRECT')
  })
})

it('reads the system proxy of macOS', () => {
  const rules = parseScutil(`<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  ExcludeSimpleHostnames : 1
  HTTPEnable : 0
  HTTPSEnable : 1
  HTTPSPort : 8443
  HTTPSProxy : proxy.example.com
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : socks.example.com
}`)
  expect(proxyFor(rules, secure)).toBe('PROXY proxy.example.com:8443')
  expect(proxyFor(rules, plain)).toBe('SOCKS5 socks.example.com:1080')
  expect(proxyFor(rules, new URL('https://printer.local/'))).toBe('DIRECT')
  expect(proxyFor(rules, new URL('https://intranet/'))).toBe('DIRECT')
})

describe('programs of the system', () => {
  it.runIf(process.platform === 'win32')('are started by their full path, not from the current folder', async () => {
    for (const name of ['reg.exe', 'rundll32.exe']) expect(isAbsolute(systemProgram(name))).toBe(true)
    for (const root of ['', '.', 'Windows']) expect(systemProgram('reg.exe', root)).toBe('C:\\Windows\\System32\\reg.exe')
    expect(await createPlatform({ interactive: true, env: {} }).resolveSystemProxy('https://example.net/')).toMatch(/^(DIRECT|PROXY |SOCKS5 )/)
  })
  it('open only web pages, and only when somebody can see them', async () => {
    const none = createPlatform({ interactive: false, env: { BROWSER: 'missing-program' } }), some = createPlatform({ interactive: true, env: { BROWSER: 'missing-program' } })
    await expect(none.openExternal('https://example.net/')).rejects.toMatchObject({ code: 'unsupported' })
    await expect(some.openExternal('file:///C:/Windows/System32/calc.exe')).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(some.openExternal('https://example.net/')).rejects.toMatchObject({ code: 'local-not-found' })
  })
  it('take arguments', () => { expect(splitCommand('"C:\\Program Files\\e.exe" --wait \'a b\'')).toEqual(['C:\\Program Files\\e.exe', '--wait', 'a b']) })
})

describe('output', () => {
  it('shows control characters', () => {
    expect(printable('a\x1b]0;x\x07\nb\u202ec\x9b')).toBe('a\\u001b]0;x\\u0007\\u000ab\\u202ec\\u009b')
    expect(printable('Ünïcödé 中文 🦆')).toBe('Ünïcödé 中文 🦆')
  })
  it('formats numbers', () => {
    expect([0, 1, 1023, 1024, 1536, 5 * 1024 ** 3].map(formatSize)).toEqual(['0 bytes', '1 byte', '1023 bytes', '1.0 KB', '1.5 KB', '5.0 GB'])
    expect([0, 59.6, 61, 3725].map(formatDuration)).toEqual(['0:00', '1:00', '1:01', '1:02:05'])
  })
  it('formats permissions', () => {
    expect(formatMode(makeItem('/a', 'directory', { mode: 0o755 }))).toBe('drwxr-xr-x')
    expect(formatMode(makeItem('/a', 'file', { mode: 0o4640 }))).toBe('-rwSr-----')
    expect(formatMode(makeItem('/a', 'directory', { mode: 0o1777 }))).toBe('drwxrwxrwt')
    expect(formatMode(makeItem('/a', 'file'))).toBe('----------')
  })
  it('shows the target of links and missing values', () => {
    expect(formatLong(makeItem('/l', 'symlink', { mode: 0o777 }, { linkTarget: '../x\x1b' }), printable)).toMatch(/^lrwxrwxrwx +- - +l -> \.\.\/x\\u001b$/)
  })
  it('cuts lines by the width of characters', () => {
    expect(fit('abcdef', 6)).toBe('abcdef')
    expect(fit('abcdef', 5)).toBe('abcd…')
    expect(fit('中文中文', 5)).toBe('中…')
  })
  it('has documented exit codes', () => { expect((['connection-refused', 'login-failure', 'host-key-rejected', 'not-found', 'conflict'] as const).map(exitCode)).toEqual([3, 4, 4, 5, 1]) })
  it('describes errors once and without secrets', () => {
    expect(describeError(new BackendError('not-found', undefined, { path: '/a\x1b' }))).toBe('File not found (/a\\u001b)')
    expect(describeError(new BackendError('login-failure', 'Wrong password'))).toBe('Login failed: Wrong password')
    expect(describeError(new BackendError('unknown', 'GET https://joe:pa55@h/?token=abc'))).not.toMatch(/pa55|abc/)
  })
})
