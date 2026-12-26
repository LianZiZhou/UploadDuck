import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createKnownHosts, hashKnownHostsName, hostKeyFingerprint, knownHostsName, matchesKnownHost, parseKnownHostsLine, updateKnownHosts } from '../../../src/core/auth/known-hosts.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { testLogger, testPreferences, testPrompts } from './support.ts'
import type { TestPrompts } from './support.ts'

const root = path.resolve(`.tmp/session-services/known-hosts-${process.pid}`)
const candidates = process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\OpenSSH\\ssh-keygen.exe')] : ['/usr/bin/ssh-keygen', '/usr/local/bin/ssh-keygen']
const keygen = candidates.find(existsSync)
// Output goes to a file or is ignored where possible; ssh-keygen prints nothing secret.
const sshKeygen = (...args: string[]) => execFileSync(keygen!, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

// Published in RFC 4648 base64 by GitHub (docs.github.com, 'GitHub's SSH key fingerprints').
const GITHUB = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
const blob = (base64: string) => Buffer.from(base64, 'base64')
const fakeKey = (type: string, seed: number) => { const s = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }; return Buffer.concat([s(Buffer.from(type)), s(Buffer.alloc(32, seed))]) }

let file: string, run = 0, prompts: TestPrompts
beforeEach(async () => {
  const directory = path.join(root, String(run++))
  await fs.mkdir(directory, { recursive: true })
  file = path.join(directory, 'known_hosts')
  prompts = testPrompts({ 'host-key': () => ({ accept: true, always: true }) })
})
afterAll(() => fs.rm(root, { recursive: true, force: true }))
const open = (options: Record<string, string> = {}, global: string[] = [], platform: NodeJS.Platform = 'linux') => {
  const known = createKnownHosts({ preferences: testPreferences({ 'ssh.knownhosts': file, ...options }), log: testLogger(), global, platform })
  return { known, verify: (hostname: string, port: number, key: Uint8Array) => known.verify(prompts, { hostname, port }, key) }
}

describe('known_hosts format', () => {
  it('prints fingerprints like OpenSSH', () => { expect(hostKeyFingerprint(blob(GITHUB))).toBe('SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU') })
  it('parses lines with markers and comments', () => {
    expect(parseKnownHostsLine(`  @cert-authority *.example.com ssh-ed25519 ${GITHUB} my ca`)).toEqual({ marker: 'cert-authority', names: '*.example.com', type: 'ssh-ed25519', key: GITHUB })
    for (const bad of ['', '# x ssh-ed25519 AAAA', 'host ssh-ed25519', `@unknown h ssh-ed25519 ${GITHUB}`]) expect(parseKnownHostsLine(bad)).toBeUndefined()
  })
  it('matches wildcards, negation, ports and hashes', () => {
    const m = (names: string, host: string, port = 22) => matchesKnownHost({ names, type: 't', key: 'k' }, knownHostsName(host, port))
    expect(m('*.example.com,!bad.example.com', 'www.EXAMPLE.com')).toBe(true)
    expect(m('*.example.com,!bad.example.com', 'bad.example.com')).toBe(false)
    expect(m('!bad.example.com', 'www.example.com')).toBe(false)
    expect(m('host?.lan', 'host1.lan')).toBe(true)
    expect(m('hostx.lan', 'host1.lan')).toBe(false)
    expect(m('[example.com]:2222', 'example.com', 2222)).toBe(true)
    expect(m('example.com', 'example.com', 2222)).toBe(false)
    expect(m('::1', '[::1]')).toBe(true)
    expect(m(hashKnownHostsName('[example.com]:2222'), 'example.com', 2222)).toBe(true)
    expect(m(hashKnownHostsName('example.com'), 'example.org')).toBe(false)
    expect(m('|2|AAAA|BBBB', 'example.com')).toBe(false)
  })
  it('replaces outdated keys and keeps everything else', () => {
    const before = ['# comment', 'a.example,b.example ssh-rsa AAAA old', '*.example ssh-rsa AAAA', 'a.example ssh-ed25519 BBBB', '@revoked a.example ssh-rsa CCCC', `${hashKnownHostsName('a.example')} ssh-rsa AAAA`, ''].join('\r\n')
    expect(updateKnownHosts(before, 'a.example', 'ssh-rsa', 'DDDD')).toBe(['# comment', 'b.example ssh-rsa AAAA old', '*.example ssh-rsa AAAA', 'a.example ssh-ed25519 BBBB', '@revoked a.example ssh-rsa CCCC', 'a.example ssh-rsa DDDD', ''].join('\r\n'))
    expect(updateKnownHosts('', 'a', 't', 'K')).toBe('a t K\n')
    expect(updateKnownHosts('b t K', 'a', 't', 'K')).toBe('b t K\na t K\n')
  })
})

describe('host key verification', () => {
  const key = fakeKey('ssh-ed25519', 1), other = fakeKey('ssh-ed25519', 2)
  it('asks for unknown keys once, saves them and warns about changes', async () => {
    const { verify, known } = open()
    expect(await Promise.all([verify('Files.test', 22, key), verify('files.test', 22, key)])).toEqual([true, true])
    expect(prompts.asked).toMatchObject([{ kind: 'host-key', changed: false, type: 'ssh-ed25519', fingerprint: hostKeyFingerprint(key) }])
    expect(await fs.readFile(file, 'utf8')).toBe(`files.test ssh-ed25519 ${key.toString('base64')}\n`)
    expect(await known.knownTypes({ hostname: 'files.test', port: 22 })).toEqual(['ssh-ed25519'])
    expect(await open().verify('files.test', 22, key)).toBe(true)
    // Known without port: also good for another port of that machine.
    expect(await verify('files.test', 2222, key)).toBe(true)
    expect(prompts.asked).toHaveLength(1)
    expect(await verify('files.test', 22, other)).toBe(true)
    expect(prompts.asked[1]).toMatchObject({ changed: true })
    expect(await fs.readFile(file, 'utf8')).toBe(`files.test ssh-ed25519 ${other.toString('base64')}\n`)
  })
  it('does not save keys accepted once, and honours a refusal', async () => {
    const { verify } = open()
    prompts.on['host-key'] = () => ({ accept: true, always: false })
    expect(await verify('files.test', 22, key)).toBe(true)
    expect(await verify('files.test', 22, key)).toBe(true)
    expect(prompts.asked).toHaveLength(1)
    expect(existsSync(file)).toBe(false)
    prompts.on['host-key'] = () => ({ accept: false, always: true })
    expect(await verify('files.test', 22, other)).toBe(false)
    expect(existsSync(file)).toBe(false)
  })
  it('treats another key type of a known host as a change', async () => {
    await fs.writeFile(file, `files.test ssh-rsa ${fakeKey('ssh-rsa', 1).toString('base64')}\n`)
    await open().verify('files.test', 22, key)
    expect(prompts.asked).toMatchObject([{ changed: true }])
  })
  it('reads global files and refuses revoked keys', async () => {
    const global = file + '.global'
    await fs.writeFile(global, `*.test ssh-ed25519 ${key.toString('base64')}\n@revoked * ssh-ed25519 ${other.toString('base64')}\n`)
    const { verify } = open({}, [global])
    expect(await verify('files.test', 22, key)).toBe(true)
    await expect(verify('files.test', 22, other)).rejects.toMatchObject({ code: 'host-key-rejected' })
    expect(prompts.asked).toHaveLength(0)
  })
  it('takes only revocations from the global file on Windows, where other users may have created it', async () => {
    const global = file + '.global'
    await fs.writeFile(global, `files.test ssh-ed25519 ${key.toString('base64')}\n@revoked * ssh-ed25519 ${other.toString('base64')}\n`)
    prompts.on['host-key'] = () => ({ accept: false, always: false })
    const { verify, known } = open({}, [global], 'win32')
    expect(await verify('files.test', 22, key)).toBe(false)
    expect(prompts.asked).toMatchObject([{ changed: false }])
    expect(await known.knownTypes({ hostname: 'files.test', port: 22 })).toEqual([])
    await expect(verify('files.test', 22, other)).rejects.toMatchObject({ code: 'host-key-rejected' })
  })
  it('applies revocations and types recorded without port to other ports', async () => {
    await fs.writeFile(file, `@revoked files.test ssh-ed25519 ${other.toString('base64')}\nfiles.test ssh-rsa ${fakeKey('ssh-rsa', 1).toString('base64')}\n`)
    const { verify, known } = open()
    await expect(verify('files.test', 2222, other)).rejects.toMatchObject({ code: 'host-key-rejected' })
    expect(await known.knownTypes({ hostname: 'files.test', port: 2222 })).toEqual(['ssh-rsa'])
    expect(prompts.asked).toHaveLength(0)
  })
  it('keeps comments in any encoding, and ignores keys of SSH 1', async () => {
    const before = Buffer.concat([Buffer.from('# '), Buffer.from([0xe4, 0xff, 0x80]), Buffer.from('\nfiles.test 1024 35 1234567890\n')])
    await fs.writeFile(file, before)
    await open().verify('files.test', 22, key)
    expect(prompts.asked).toMatchObject([{ changed: false }])
    expect((await fs.readFile(file)).subarray(0, before.length).equals(before)).toBe(true)
  })
  it('files international names in their ASCII form', async () => {
    const { verify } = open()
    for (const name of ['bücher.test', '例え.test', '例え.test']) expect(await verify(name, 22, key)).toBe(true)
    expect(prompts.asked).toHaveLength(2)
    expect(await open().verify('xn--bcher-kva.test', 22, key)).toBe(true)
    expect(await open().verify('例え.test', 22, key)).toBe(true)
    expect(prompts.asked).toHaveLength(2)
    expect(await fs.readFile(file, 'latin1')).toMatch(/^[\x20-\x7e\n]*$/)
  })
  it('does not write names that would become other entries', async () => {
    for (const name of ['a.test\ngithub.com', 'a.test,github.com', '*', 'a.test b']) await expect(open().verify(name, 22, key), name).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(existsSync(file)).toBe(false)
  })
  it('reports malformed keys as such', async () => {
    for (const bad of [Buffer.alloc(2), Buffer.concat([key.subarray(0, 4), Buffer.from('ssh')]), Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from('ssh-ed25519-cert-v01@openssh.com')]), fakeKey('x AAAA\ngithub.com ssh-ed25519', 1)]) await expect(open().verify('files.test', 22, bad)).rejects.toMatchObject({ code: 'interoperability' })
    expect(existsSync(file)).toBe(false)
  })
  it('loses no entry when several processes save at the same time', async () => {
    // Each instance stands for a process: they share nothing but the file.
    const names = Array.from({ length: 8 }, (_, i) => `host${i}.test`)
    expect(await Promise.all(names.map(name => open().verify(name, 22, key)))).toEqual(names.map(() => true))
    expect((await fs.readFile(file, 'utf8')).trim().split('\n').map(l => l.split(' ')[0]).sort()).toEqual(names)
    expect(await fs.readdir(path.dirname(file))).toEqual(['known_hosts'])
  })
  it('saves the key although another program has the file open', async () => {
    await fs.writeFile(file, 'other.test ssh-rsa AAAA\n')
    const handle = await fs.open(file, 'r')
    setTimeout(() => void handle.close(), 60)
    await open().verify('files.test', 22, key)
    expect(await fs.readFile(file, 'utf8')).toContain('files.test ssh-ed25519')
  })
  it('leaves the question to the window: it can be withdrawn, and another window asks itself then', async () => {
    const { known } = open()
    const first = testPrompts(), second = testPrompts({ 'host-key': () => ({ accept: true, always: false }) })
    const signals: unknown[] = []
    let close = (_: Error) => {}
    first.ask = (_q, signal) => { signals.push(signal); return new Promise((_, reject) => { close = reject }) }
    const results = Promise.allSettled([known.verify(first, { hostname: 'files.test', port: 22 }, key), known.verify(first, { hostname: 'files.test', port: 22 }, key), known.verify(second, { hostname: 'files.test', port: 22 }, key)])
    await expect.poll(() => signals.length).toBe(1)
    close(new BackendError('canceled'))
    expect((await results).map(r => r.status === 'fulfilled' ? r.value : r.reason.code)).toEqual(['canceled', 'canceled', true])
    // A signal would tell the window that the asking side withdraws the question.
    expect(signals).toEqual([undefined])
    expect(second.asked).toHaveLength(1)
  })
})

describe.skipIf(!keygen)('interoperability with ssh-keygen', () => {
  const dir = path.join(root, 'keygen')
  beforeAll(async () => {
    await fs.mkdir(dir, { recursive: true })
    for (const [name, ...type] of [['ed25519', '-t', 'ed25519'], ['rsa', '-t', 'rsa', '-b', '2048'], ['p256', '-t', 'ecdsa', '-b', '256'], ['p384', '-t', 'ecdsa', '-b', '384'], ['p521', '-t', 'ecdsa', '-b', '521']] as const) {
      sshKeygen('-q', '-N', '', '-C', '', '-f', path.join(dir, name), ...type)
    }
  })
  const publicKey = async (name: string) => { const [type = '', key = ''] = (await fs.readFile(path.join(dir, name + '.pub'), 'utf8')).trim().split(' '); return { type, key, blob: blob(key) } }
  /** Signs the ed25519 key and returns the certificate blob. */
  const certify = async (ca: string, id: string, ...options: string[]) => {
    const copy = path.join(dir, `${ca}-${id}.pub`)
    await fs.copyFile(path.join(dir, 'ed25519.pub'), copy)
    sshKeygen('-q', '-s', path.join(dir, ca), '-I', id, ...options, copy)
    return blob((await fs.readFile(copy.replace(/\.pub$/, '-cert.pub'), 'utf8')).split(' ')[1]!)
  }

  it('writes files that ssh-keygen finds hosts in, and reads hashed ones back', async () => {
    const { type, key, blob: raw } = await publicKey('rsa')
    expect(await open({ 'ssh.knownhosts.hostname.hash': 'true' }).verify('files.test', 2222, raw)).toBe(true)
    expect(await fs.readFile(file, 'utf8')).toMatch(/^\|1\|/)
    expect(sshKeygen('-F', '[files.test]:2222', '-f', file)).toContain(`${type} ${key}`)
    expect(sshKeygen('-l', '-f', path.join(dir, 'rsa.pub'))).toContain(hostKeyFingerprint(raw))
    await fs.writeFile(file, `plain.test ${type} ${key}\n`)
    sshKeygen('-H', '-f', file)
    expect(await fs.readFile(file, 'utf8')).not.toContain('plain.test')
    expect(await open().verify('plain.test', 22, raw)).toBe(true)
    expect(prompts.asked).toHaveLength(1)
  })
  it.each(['ed25519', 'rsa', 'p256', 'p384', 'p521'])('accepts host certificates of a trusted %s authority', async ca => {
    const { type, key } = await publicKey(ca)
    await fs.writeFile(file, `@cert-authority *.test ${type} ${key}\n`)
    const certificate = await certify(ca, 'good', '-h', '-n', 'files.test,*.lan')
    const { verify } = open()
    expect(await verify('files.test', 22, certificate)).toBe(true)
    expect(prompts.asked).toHaveLength(0)
    // A manipulated certificate is not trusted; its key is treated as an unknown one.
    const forged = Buffer.from(certificate)
    forged[forged.length - 1]! ^= 1
    prompts.on['host-key'] = () => ({ accept: false, always: false })
    expect(await verify('files.test', 22, forged)).toBe(false)
    expect(prompts.asked).toMatchObject([{ type: 'ssh-ed25519', fingerprint: hostKeyFingerprint((await publicKey('ed25519')).blob) }])
  })
  it('accepts an authority recorded without port on other ports', async () => {
    const { type, key } = await publicKey('p256')
    await fs.writeFile(file, `@cert-authority *.test ${type} ${key}\n`)
    expect(await open().verify('files.test', 2222, await certify('p256', 'port', '-h', '-n', 'files.test'))).toBe(true)
    expect(prompts.asked).toHaveLength(0)
  })
  it('rejects certificates for other hosts, for users, expired ones and unknown or revoked authorities', async () => {
    const { type, key } = await publicKey('p256')
    await fs.writeFile(file, `@cert-authority *.test ${type} ${key}\n`)
    prompts.on['host-key'] = () => ({ accept: false, always: false })
    const { verify } = open()
    expect(await verify('files.test', 22, await certify('p256', 'name', '-h', '-n', 'other.test'))).toBe(false)
    expect(await verify('files.test', 22, await certify('p256', 'user', '-n', 'files.test'))).toBe(false)
    expect(await verify('files.test', 22, await certify('p256', 'old', '-h', '-n', 'files.test', '-V', '20200101:20210101'))).toBe(false)
    expect(await verify('files.test', 22, await certify('rsa', 'unknown', '-h', '-n', 'files.test'))).toBe(false)
    expect(prompts.asked).toHaveLength(4)
    await fs.appendFile(file, `@revoked * ${type} ${key}\n`)
    await expect(verify('files.test', 22, await certify('p256', 'revoked', '-h', '-n', 'files.test'))).rejects.toMatchObject({ code: 'host-key-rejected' })
  })
})
