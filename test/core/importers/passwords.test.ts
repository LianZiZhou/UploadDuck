import { createCipheriv } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { revealPassword as flashfxp } from '../../../src/core/importers/flashfxp.ts'
import { decryptPassword as smartftp } from '../../../src/core/importers/smartftp.ts'
import { revealBytes as totalCommander } from '../../../src/core/importers/totalcommander.ts'
import { revealPassword as winscp } from '../../../src/core/importers/winscp.ts'
import { revealPassword as wsftp } from '../../../src/core/importers/wsftp.ts'
import { hideWinscp } from './vectors.ts'

describe('WS_FTP', () => {
  it.each([
    // Hispasec advisory on WS_FTP Pro 6.0
    ['VDED00FCA4CC412E95C835119F5639D9E6567679495', 'aaaaa'],
    ['V9531EA5D4BA4D755B85141767D3F98519A9796956A', 'aaaaa'],
    ['V48D2FBED3895FC3552495CD76F115E61959A67966B686C6C9CA2', 'aaaaaaaaaa'],
    ['V4A911E7EB29CEB9E231E3C30CCA3B58895649C96966C9E6E6B9D', 'ababababab'],
    // bacik.org and lab.artlung.com
    ['VAE14E12F61EF8FE8DEC0332931D366797167A6AA80A5AA71', 'password'],
    ['V1DF32C1C88985F24FE8A3D03783C07E2A1667BA9AD77A96E', 'password'],
    // insecure.org, original scheme
    ['616F71717D727B7A48', 'anonymus@'],
    // SecurityXploded, version 12
    ['_BBNZuGbsK1b2UH0RpASDXLAcPNggmdJS4QOKKJC7eCg=', 'password123'],
  ])('reads the published value %s', (value, password) => { expect(wsftp(value)).toBe(password) })

  it.each(['', '_', '_AAAA', 'Vxyz', 'V00', 'no hex', '01'])('ignores the unusable value %j', value => { expect(wsftp(value)).toBeUndefined() })
})

describe('SmartFTP', () => {
  // Encrypted with the Windows CryptoAPI (MD5, CryptDeriveKey, 128 bit RC4) like the application does.
  it('decrypts values of the Windows CryptoAPI', () => {
    expect(smartftp('B722972F927CF95A78DB894E23968440')).toBe('Pa$$w0rd')
    expect(smartftp('9722122FC57CAE5A')).toBe('päss')
  })
  it('ignores other content', () => { for (const value of ['', 'zz', 'B7229']) expect(smartftp(value)).toBeUndefined() })
})

describe('FlashFXP', () => {
  // Example of the aluigi.org forum: the name of the entry is the key.
  it('uses the entry name as key when it contains 0x03', () => {
    expect(flashfxp('C60854FF47', '39831.6882242824\x03testftp.co.uk')).toBe('test')
    expect(flashfxp('C60854FF47', 'other')).not.toBe('test')
  })
  it('uses the fixed key for named sites', () => {
    // Forward direction of the scheme: c[i+1] = (p[i] + c[i]) mod 255 ^ key[i]
    const key = Buffer.from('yA36zA48dEhfrvghGRg57h5UlDv3')
    const out = [0x5c]
    for (const [i, byte] of Buffer.from('correct horse battery staple 42').entries()) out.push((byte + out[i]!) % 255 ^ key[i % key.length]!)
    expect(flashfxp(Buffer.from(out).toString('hex'), 'My Site')).toBe('correct horse battery staple 42')
  })
  it('ignores other content', () => { for (const value of ['', '00', 'xyz']) expect(flashfxp(value, 'a')).toBeUndefined() })
})

describe('Total Commander', () => {
  it('matches the vector of an independent implementation', () => {
    // Test of the Rust crate total-commander-ftp-password-recovery
    expect(Buffer.from(totalCommander('00112233445566778899aabbccddeeff')!).toString('hex')).toBe('fdf3b350e9b8c5fbe82d478d')
  })
  it('ignores other content', () => { for (const value of ['', '!', '00112233', '0011223344556677z8']) expect(totalCommander(value)).toBeUndefined() })
})

describe('WinSCP', () => {
  it('matches the byte transformation described by Unit 42', () => { expect(hideWinscp(['Aa123456'])).toBe('1D3D6D6E6F68696A') })
  it('removes filler, user and host', () => {
    const login = 'userhost.example.com'
    const secret = `${login}pässword`
    const size = Buffer.byteLength(secret)
    expect(winscp(hideWinscp([0xff, 0, size, 3, 'xyz', secret, 'trailing filler']), login)).toBe('pässword')
    expect(winscp(hideWinscp([0xff, 2, 0, size, 0, secret]), login)).toBe('pässword')
  })
  it('reads long passwords with a two byte length', () => {
    const long = 'x'.repeat(300)
    expect(winscp(hideWinscp([0xff, 2, 301 >> 8, 301 & 0xff, 1, '-', `u${long}`]), 'u')).toBe(long)
  })
  it('reads the old form without marker', () => { expect(winscp(hideWinscp([6, 2, 'ab', 'secret']), 'user')).toBe('secret') })
  it('rejects master password records, other logins and damage', () => {
    expect(winscp(hideWinscp([0xff, 1, 5, 0, 'usecr']), 'u')).toBeUndefined()
    expect(winscp(hideWinscp([0xff, 0, 7, 0, 'usecret']), 'other')).toBeUndefined()
    expect(winscp(hideWinscp([0xff, 0, 90, 0, 'usecret']), 'u')).toBeUndefined()
    for (const value of ['', 'A3', 'nothex', 'A35C']) expect(winscp(value, '')).toBeUndefined()
  })
})

it('has Triple DES in this runtime', () => {
  expect(createCipheriv('des-ede3-cbc', Buffer.alloc(24, 1), Buffer.alloc(8)).update(Buffer.alloc(8)).length).toBe(8)
})
