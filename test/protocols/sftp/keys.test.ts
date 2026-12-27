import { execFileSync } from 'node:child_process'
import { createHmac, createPublicKey, verify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ssh2 from 'ssh2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { certifiedKey, fingerprint, isCertificate, keyType, parsePrivateKey, parsePublicKey, readKeyFile, signatureAlgorithms } from '../../../src/protocols/sftp/keys.ts'
import type { PrivateKey } from '../../../src/protocols/sftp/keys.ts'
import { string, WireReader } from '../../../src/protocols/sftp/wire.ts'
import puttygen from './fixtures/puttygen.json' with { type: 'json' }

const electron = process.versions.electron !== undefined
const DATA = Buffer.from('data to sign')

/** Verifies with ssh2, which is independent of the code under test. */
function verifies(key: PrivateKey, algorithm = keyType(key.publicKey)): boolean {
  const reader = new WireReader(key.sign(DATA, algorithm))
  expect(reader.text()).toBe(algorithm)
  const signature = reader.string()
  expect(reader.remaining).toBe(0)
  const parsed = ssh2.utils.parseKey(`${keyType(key.publicKey)} ${key.publicKey.toString('base64')}`)
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('Unreadable public key')
  const hash = { 'rsa-sha2-256': 'sha256', 'rsa-sha2-512': 'sha512', 'ssh-rsa': 'sha1', 'ssh-dss': 'sha1', 'ecdsa-sha2-nistp256': 'sha256', 'ecdsa-sha2-nistp384': 'sha384', 'ecdsa-sha2-nistp521': 'sha512' }[algorithm] ?? null
  if (!algorithm.startsWith('ecdsa')) return verify(hash, DATA, { key: createPublicKey(parsed.getPublicPEM()), dsaEncoding: 'ieee-p1363' }, signature)
  const pair = new WireReader(signature)
  const size = Math.ceil(Number(algorithm.slice(-3)) / 8)
  const fixed = (n: Buffer) => { const b = Buffer.alloc(size); const digits = n.subarray(Math.max(0, n.length - size)); digits.copy(b, size - digits.length); return b }
  return verify(hash, DATA, { key: createPublicKey(parsed.getPublicPEM()), dsaEncoding: 'ieee-p1363' }, Buffer.concat([fixed(pair.string()), fixed(pair.string())]))
}

describe('PuTTY keys written by puttygen', () => {
  for (const { command, passphrase, content } of puttygen.keys) {
    const [header, encryption] = content.split('\n')
    const dsa = header!.includes('ssh-dss')
    it.skipIf(electron && dsa)(`${header} (${encryption}; ${command})`, () => {
      const file = parsePrivateKey(content)!
      expect(file.encrypted).toBe(passphrase !== '')
      expect(header).toContain(keyType(file.publicKey!))
      const key = file.unlock(passphrase)
      expect(key.publicKey.equals(file.publicKey!)).toBe(true)
      expect(verifies(key)).toBe(true)
      if (file.encrypted) {
        expect(() => file.unlock('wrong')).toThrow(expect.objectContaining({ code: 'login-failure' }))
        expect(() => file.unlock()).toThrow(expect.objectContaining({ code: 'login-failure' }))
      }
    })
  }
  it('reads comments that are not UTF-8', async () => {
    // Older versions store the comment in the character set of Windows; the MAC covers its bytes.
    const plain = puttygen.keys.find(k => k.passphrase === '')!.content
    const field = (name: string) => new RegExp(`${name}: (.*)`).exec(plain)![1]!
    const lines = (name: string) => { const all = plain.split('\n'), i = all.findIndex(l => l.startsWith(name)); return Buffer.from(all.slice(i + 1, i + 1 + Number(field(name))).join(''), 'base64') }
    const comment = Buffer.from('Schl\xfcssel', 'latin1')
    const mac = createHmac('sha256', '')
      .update(Buffer.concat([field('PuTTY-User-Key-File-3'), 'none', comment, lines('Public-Lines'), lines('Private-Lines')].map(b => string(b)))).digest('hex')
    mkdirSync('.tmp/sftp', { recursive: true })
    const path = join(mkdtempSync(resolve('.tmp/sftp/comment-')), 'key.ppk')
    writeFileSync(path, Buffer.from(plain.replace(/Comment: .*/, 'Comment: Schl\xfcssel').replace(/Private-MAC: .*/, `Private-MAC: ${mac}`), 'latin1'))
    expect((await readKeyFile(path))!.unlock().publicKey.equals(lines('Public-Lines'))).toBe(true)
    rmSync(join(path, '..'), { recursive: true })
  })
  it('detects a modified public half', () => {
    const plain = puttygen.keys.find(k => k.passphrase === '')!.content
    expect(() => parsePrivateKey(plain.replace('Comment: a@b', 'Comment: a@c'))!.unlock()).toThrow(expect.objectContaining({ code: 'invalid-argument' }))
    expect(parsePrivateKey(plain.replaceAll('\n', '\r\n'))!.unlock().publicKey.length).toBeGreaterThan(0)
  })
})

const keygen = [process.env.SystemRoot + '\\System32\\OpenSSH\\ssh-keygen.exe', 'C:\\Program Files\\Git\\usr\\bin\\ssh-keygen.exe', '/usr/bin/ssh-keygen'].find(p => existsSync(p))
describe.skipIf(!keygen)('keys written by ssh-keygen', () => {
  let dir: string
  beforeAll(() => { mkdirSync('.tmp/sftp', { recursive: true }); dir = mkdtempSync(resolve('.tmp/sftp/keys-')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const run = (...args: string[]) => execFileSync(keygen!, args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString()
  const generate = (name: string, ...args: string[]) => { const path = join(dir, name); run('-q', '-C', 'a comment', '-f', path, ...args); return path }
  const read = (path: string) => readFileSync(path, 'utf8')

  const types: [string, string[]][] = [['rsa', ['-t', 'rsa', '-b', '2048']], ['ed25519', ['-t', 'ed25519']], ['ecdsa256', ['-t', 'ecdsa', '-b', '256']], ['ecdsa384', ['-t', 'ecdsa', '-b', '384']], ['ecdsa521', ['-t', 'ecdsa', '-b', '521']]]
  const formats: [string, string[]][] = [['OpenSSH', []], ['PEM', ['-m', 'PEM']], ['PKCS8', ['-m', 'PKCS8']]]
  for (const [type, typeArgs] of types) for (const [format, formatArgs] of formats) for (const passphrase of ['', 'secret ü']) {
    it(`${type} ${format}${passphrase && ' encrypted'}`, t => {
      let path: string
      // The ssh-keygen of macOS writes Ed25519 keys in its own format only.
      try { path = generate(`${type}-${format}-${passphrase.length}`, ...typeArgs, ...formatArgs, '-N', passphrase) } catch (e) { if (/error in libcrypto/.test(String(e))) return t.skip(); throw e }
      const file = parsePrivateKey(read(path))!
      const publicKey = parsePublicKey(read(path + '.pub'))!
      expect(file.encrypted).toBe(passphrase !== '')
      if (file.publicKey) expect(file.publicKey.equals(publicKey)).toBe(true)
      const key = file.unlock(passphrase)
      expect(key.publicKey.equals(publicKey)).toBe(true)
      for (const algorithm of signatureAlgorithms(publicKey, ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'])) expect(verifies(key, algorithm)).toBe(true)
      if (passphrase) expect(() => file.unlock('wrong')).toThrow(expect.objectContaining({ code: 'login-failure' }))
      expect(run('-l', '-f', path + '.pub')).toContain(fingerprint(publicKey))
    })
  }
  it('reads certificates and RFC 4716 files', () => {
    const ca = generate('ca', '-t', 'ed25519', '-N', '')
    for (const [type, typeArgs] of types) {
      const path = generate(`cert-${type}`, ...typeArgs, '-N', '')
      run('-q', '-s', ca, '-I', 'id', '-n', 'user', path + '.pub')
      const certificate = parsePublicKey(read(path + '-cert.pub'))!
      const publicKey = parsePublicKey(read(path + '.pub'))!
      expect(isCertificate(certificate)).toBe(true)
      expect(certifiedKey(certificate).equals(publicKey)).toBe(true)
      expect(parsePublicKey(run('-e', '-m', 'RFC4716', '-f', path + '.pub'))!.equals(publicKey)).toBe(true)
    }
  })
})

describe('key files', () => {
  it('chooses RSA signature algorithms by server capability', () => {
    const rsa = parsePrivateKey(puttygen.keys.at(-1)!.content)!.publicKey!
    expect(signatureAlgorithms(rsa, ['ssh-ed25519', 'rsa-sha2-256', 'rsa-sha2-512'])).toEqual(['rsa-sha2-512', 'rsa-sha2-256'])
    expect(signatureAlgorithms(rsa, undefined)).toEqual(['rsa-sha2-256', 'ssh-rsa'])
    expect(signatureAlgorithms(rsa, ['ssh-ed25519'])).toEqual([])
  })
  it('ignores other files', () => {
    expect(parsePrivateKey('hello')).toBeUndefined()
    expect(parsePublicKey('hello world')).toBeUndefined()
    expect(() => parsePrivateKey('-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----')).toThrow(expect.objectContaining({ code: 'invalid-argument' }))
  })
})
