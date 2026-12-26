import { describe, expect, it } from 'vitest'
import { environmentProxy, isBypassed, isLoopback, parsePac, parseProxyUrl } from '../../../src/core/proxy/rules.ts'

describe('proxy rules', () => {
  it('parses PAC results', () => {
    expect(parsePac('PROXY a.example:8080; SOCKS5 b.example ;SOCKS [2001:db8::1]:99;HTTPS c.example;QUIC d:1; DIRECT')).toEqual([
      { kind: 'http', host: 'a.example', port: 8080 }, { kind: 'socks5', host: 'b.example', port: 1080 }, { kind: 'socks4', host: '2001:db8::1', port: 99 },
      { kind: 'https', host: 'c.example', port: 443 }, 'direct',
    ])
    expect(parsePac('')).toEqual([])
    expect(parsePac('PROXY a:99999')).toEqual([])
  })
  it('parses proxy URLs', () => {
    expect(parseProxyUrl('proxy.example:3128')).toEqual({ kind: 'http', host: 'proxy.example', port: 3128 })
    expect(parseProxyUrl('socks5h://us%40er:p%3Aa:ss@[::1]:1081/')).toEqual({ kind: 'socks5', host: '::1', port: 1081, username: 'us@er', password: 'p:a:ss' })
    expect(parseProxyUrl('https://joe@proxy.example')).toEqual({ kind: 'https', host: 'proxy.example', port: 443, username: 'joe' })
    for (const bad of ['', 'ftp://x:1', 'http://', 'a b']) expect(parseProxyUrl(bad)).toBeUndefined()
  })
  it.each<[string, string, number, boolean]>([
    ['example.com', 'example.com', 443, true], ['example.com', 'www.EXAMPLE.com', 443, true], ['example.com', 'notexample.com', 443, false],
    ['.example.com', 'www.example.com', 443, true], ['*.example.com', 'www.example.com', 443, true], ['*.example.com', 'example.com', 443, false],
    ['example.com:8080', 'example.com', 8080, true], ['example.com:8080', 'example.com', 443, false], ['https://example.com/', 'example.com', 443, true],
    ['<local>', 'nas', 22, true], ['<local>', 'nas.lan', 22, false], ['<local>', '::1', 22, false], ['*', 'anything.example', 1, true],
    ['10.0.0.0/8', '10.1.2.3', 22, true], ['10.0.0.0/8', '11.1.2.3', 22, false], ['10.0.0.0/8', 'ten.example', 22, false], ['10.0.0.0/33', '10.1.2.3', 22, false],
    ['192.168.*', '192.168.7.1', 22, true], ['192.168.7.1', '192.168.7.1', 22, true], ['fe80::/10', 'fe80::1%eth0', 22, true], ['2001:DB8::/32', '2001:db8:1::5', 22, true],
    ['[2001:db8::1]:22', '2001:db8:0::1', 22, true], ['2001:db8::1', '[2001:db8::1]', 22, true], ['', 'x', 1, false], ['a.c', 'abc', 1, false],
  ])('rule %s for %s:%i is %s', (rule, host, port, expected) => { expect(isBypassed({ host, port }, [rule])).toBe(expected) })
  it('knows loopback names', () => {
    for (const h of ['localhost', 'a.localhost', '127.8.8.8', '::1', '[::1]']) expect(isLoopback(h)).toBe(true)
    for (const h of ['localhost.example.com', '128.0.0.1', 'nas']) expect(isLoopback(h)).toBe(false)
  })
  it('reads the environment like curl', () => {
    const env = { https_proxy: 'http://a:1', HTTPS_PROXY: 'http://b:2', ALL_PROXY: 'socks5://c:3', no_proxy: 'internal.example, 10.0.0.0/8' }
    expect(environmentProxy({ host: 'x.example', port: 443 }, env)).toMatchObject({ host: 'a' })
    expect(environmentProxy({ host: 'x.example', port: 80 }, env)).toMatchObject({ kind: 'socks5', host: 'c' })
    expect(environmentProxy({ host: 'x.internal.example', port: 443 }, env)).toBe('direct')
    expect(environmentProxy({ host: '10.9.9.9', port: 22 }, env)).toBe('direct')
    expect(environmentProxy({ host: 'x.example', port: 443 }, { NO_PROXY: '*' })).toBeUndefined()
  })
})
