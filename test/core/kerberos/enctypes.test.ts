import { describe, expect, it } from 'vitest'
import { checksum, decrypt, decryptCts, deriveKey, deriveSha1, encrypt, encryptCts, nfold, SUPPORTED } from '../../../src/core/kerberos/enctypes.ts'

const hex = (text: string) => Buffer.from(text, 'hex')

describe('RFC 3961', () => {
  it.each([
    ['012345', 8, 'be072631276b1955'],
    ['password', 7, '78a07b6caf85fa'],
    ['Rough Consensus, and Running Code', 8, 'bb6ed30870b7f0e0'],
    ['password', 21, '59e4a8ca7c0385c3c37b3f6d2000247cb6e6bd5b3e'],
    ['MASSACHVSETTS INSTITVTE OF TECHNOLOGY', 24, 'db3b0d8f0b061e603282b308a50841229ad798fab9540c1b'],
    ['Q', 21, '518a54a215a8452a518a54a215a8452a518a54a215'],
    ['ba', 21, 'fb25d531ae8974499f52fd92ea9857c4ba24cf297e'],
    ['kerberos', 8, '6b65726265726f73'],
    ['kerberos', 16, '6b65726265726f737b9b5b2b93132b93'],
    ['kerberos', 21, '8372c236344e5f1550cd0747e15d62ca7a5a3bcea4'],
    ['kerberos', 32, '6b65726265726f737b9b5b2b93132b935c9bdcdad95c9899c4cae4dee6d6cae4'],
  ])('folds %s to %i bytes', (text, size, expected) => { expect(nfold(Buffer.from(text), size).toString('hex')).toBe(expected) })
})

describe('RFC 3962', () => {
  // The keys of appendix B are DK(PBKDF2 output, 'kerberos').
  it.each([
    ['cdedb5281bb2f801565a1122b2563515', '42263c6e89f4fc28b8df68ee09799f15'],
    ['cdedb5281bb2f801565a1122b25635150ad1f7a04bb9f3a333ecc0e2e1f70837', 'fe697b52bc0d3ce14432ba036a92e65bbb52280990a2fa27883998d72af30161'],
    ['01dbee7f4a9e243e988b62c73cda935d', 'c651bf29e2300ac27fa469d693bdda13'],
    ['01dbee7f4a9e243e988b62c73cda935da05378b93244ec8f48a99e61ad799d86', 'a2e16d16b36069c135d5e9d2e25f896102685618b95914b467c67622225824ff'],
    ['5c08eb61fdf71e4e4ec3cf6ba1f5512b', '4c01cd46d632d01e6dbe230a01ed642a'],
    ['5c08eb61fdf71e4e4ec3cf6ba1f5512ba7e52ddbc5e5142f708a31e2e62b1e13', '55a6ac740ad17b4846941051e1e8b0a7548d93b0ab30a8bc3ff16280382b8c2a'],
    ['d1daa78615f287e6a1c8b120d7062a49', 'e9b23d52273747dd5c35cb55be619d8e'],
    ['d1daa78615f287e6a1c8b120d7062a493f98d203e6be49a6adf4fa574b6e64ee', '97a4e786be20d81a382d5ebc96d5909cabcdadc87ca48f574504159f16c36e31'],
    ['139c30c0966bc32ba55fdbf212530ac9', '59d1bb789a828b1aa54ef9c2883f69ed'],
    ['139c30c0966bc32ba55fdbf212530ac9c5ec59f1a452f5cc9ad940fea0598ed1', '89adee3608db8bc71f1bfbfe459486b05618b70cbae22092534e56c553ba4b34'],
    ['9ccad6d468770cd51b10e6a68721be61', 'cb8005dc5f90179a7f02104c0018751d'],
    ['9ccad6d468770cd51b10e6a68721be611a8b4d282601db3b36be9246915ec82a', 'd78c5c9cb872a8c9dad4697f0bb5b2d21496c82beb2caeda2112fceea057401b'],
    ['6b9cf26d45455a43a5b8bb276a403b39', 'f149c1f2e154a73452d43e7fe62a56e5'],
    ['6b9cf26d45455a43a5b8bb276a403b39e7fe37a0c41e02c281ff3069e1e94f52', '4b6d9839f84406df1f09cc166db4b83c571848b784a3d6bdc346589a3e393f9e'],
  ])('derives a key from %s', (input, expected) => { expect(deriveSha1(hex(input), Buffer.from('kerberos')).toString('hex')).toBe(expected) })

  it.each([
    ['4920776f756c64206c696b652074686520', 'c6353568f2bf8cb4d8a580362da7ff7f97'],
    ['4920776f756c64206c696b65207468652047656e6572616c20476175277320', 'fc00783e0efdb2c1d445d4c8eff7ed2297687268d6ecccc0c07b25e25ecfe5'],
    ['4920776f756c64206c696b65207468652047656e6572616c2047617527732043', '39312523a78662d5be7fcbcc98ebf5a897687268d6ecccc0c07b25e25ecfe584'],
    ['4920776f756c64206c696b65207468652047656e6572616c20476175277320436869636b656e2c20706c656173652c', '97687268d6ecccc0c07b25e25ecfe584b3fffd940c16a18c1b5549d2f838029e39312523a78662d5be7fcbcc98ebf5'],
    ['4920776f756c64206c696b65207468652047656e6572616c20476175277320436869636b656e2c20706c656173652c20', '97687268d6ecccc0c07b25e25ecfe5849dad8bbb96c4cdc03bc103e1a194bbd839312523a78662d5be7fcbcc98ebf5a8'],
    ['4920776f756c64206c696b65207468652047656e6572616c20476175277320436869636b656e2c20706c656173652c20616e6420776f6e746f6e20736f75702e', '97687268d6ecccc0c07b25e25ecfe58439312523a78662d5be7fcbcc98ebf5a84807efe836ee89a526730dbc2f7bc8409dad8bbb96c4cdc03bc103e1a194bbd8'],
  ])('encrypts %s with ciphertext stealing', (plain, encrypted) => {
    const key = Buffer.from('chicken teriyaki')
    expect(encryptCts(key, hex(plain)).toString('hex')).toBe(encrypted)
    expect(decryptCts(key, hex(encrypted)).toString('hex')).toBe(plain)
  })
})

describe('RFC 8009', () => {
  const aes128 = { type: 19, value: hex('3705d96080c17728a0e800eab6e0d23c') }
  const aes256 = { type: 20, value: hex('6d404d37faf79f9df0d33568d320669800eb4836472ea8a026d16b7182460c52') }

  it('derives keys', () => {
    expect(deriveKey(aes128, 2, 'checksum').toString('hex')).toBe('b31a018a48f54776f403e9a396325dc3')
    expect(deriveKey(aes128, 2, 'encryption').toString('hex')).toBe('9b197dd1e8c5609d6e67c3e37c62c72e')
    expect(deriveKey(aes128, 2, 'integrity').toString('hex')).toBe('9fda0e56ab2d85e1569a688696c26a6c')
    expect(deriveKey(aes256, 2, 'checksum').toString('hex')).toBe('ef5718be86cc84963d8bbb5031e9f5c4ba41f28faf69e73d')
    expect(deriveKey(aes256, 2, 'encryption').toString('hex')).toBe('56ab22bee63d82d7bc5227f6773f8ea7a5eb1c825160c38312980c442e5c7e49')
    expect(deriveKey(aes256, 2, 'integrity').toString('hex')).toBe('69b16514e3cd8e56b82010d5c73012b622c4d00ffc23ed1f')
  })
  it.each([
    [128, '', '7e5895eaf2672435bad817f545a37148', 'ef85fb890bb8472f4dab20394dca781dad877eda39d50c870c0d5a0a8e48c718'],
    [128, '000102030405', '7bca285e2fd4130fb55b1a5c83bc5b24', '84d7f30754ed987bab0bf3506beb09cfb55402cef7e6877ce99e247e52d16ed4421dfdf8976c'],
    [128, '000102030405060708090a0b0c0d0e0f', '56ab21713ff62c0a1457200f6fa9948f', '3517d640f50ddc8ad3628722b3569d2ae07493fa8263254080ea65c1008e8fc295fb4852e7d83e1e7c48c37eebe6b0d3'],
    [128, '000102030405060708090a0b0c0d0e0f1011121314', 'a7a4e29a4728ce10664fb64e49ad3fac', '720f73b18d9859cd6ccb4346115cd336c70f58edc0c4437c5573544c31c813bce1e6d072c186b39a413c2f92ca9b8334a287ffcbfc'],
    [256, '', 'f764e9fa15c276478b2c7d0c4e5f58e4', '41f53fa5bfe7026d91faf9be959195a058707273a96a40f0a01960621ac612748b9bbfbe7eb4ce3c'],
    [256, '000102030405', 'b80d3251c1f6471494256ffe712d0b9a', '4ed7b37c2bcac8f74f23c1cf07e62bc7b75fb3f637b9f559c7f664f69eab7b6092237526ea0d1f61cb20d69d10f2'],
    [256, '000102030405060708090a0b0c0d0e0f', '53bf8a0d105265d4e276428624ce5e63', 'bc47ffec7998eb91e8115cf8d19dac4bbbe2e163e87dd37f49beca92027764f68cf51f14d798c2273f35df574d1f932e40c4ff255b36a266'],
    [256, '000102030405060708090a0b0c0d0e0f1011121314', '763e65367e864f02f55153c7e3b58af1', '40013e2df58e8751957d2878bcd2d6fe101ccfd556cb1eae79db3c3ee86429f2b2a602ac86fef6ecb647d6295fae077a1feb517508d2c16b4192e01f62'],
  ])('encrypts with AES-%i: %s', (bits, plain, confounder, encrypted) => {
    const key = bits === 128 ? aes128 : aes256
    expect(encrypt(key, 2, hex(plain), hex(confounder)).toString('hex')).toBe(encrypted)
    expect(decrypt(key, 2, hex(encrypted)).toString('hex')).toBe(plain)
  })
  it('calculates checksums', () => {
    const data = hex('000102030405060708090a0b0c0d0e0f1011121314')
    expect(checksum(aes128, 2, data).toString('hex')).toBe('d78367186643d67b411cba9139fc1dee')
    expect(checksum(aes256, 2, data).toString('hex')).toBe('45ee791567eefca37f4ac1e0222de80d43c3bfa06699672a')
  })
})

describe('every encryption type', () => {
  it.each(SUPPORTED)('type %i decrypts what it encrypts and nothing else', type => {
    const key = { type, value: Buffer.alloc(type === 18 || type === 20 ? 32 : 16, 7) }
    for (const size of [0, 1, 15, 16, 17, 31, 32, 33, 1000]) {
      const plain = Buffer.alloc(size, size)
      const encrypted = encrypt(key, 11, plain)
      expect(decrypt(key, 11, encrypted)).toEqual(plain)
      expect(() => decrypt(key, 12, encrypted)).toThrow(/checksum/)
      for (const at of [0, encrypted.length - 1]) {
        const modified = Buffer.from(encrypted)
        modified[at]! ^= 1
        expect(() => decrypt(key, 11, modified)).toThrow(/checksum/)
      }
    }
    expect(() => decrypt(key, 11, Buffer.alloc(20))).toThrow(/too short/)
  })
  it('names outdated types', () => {
    expect(() => encrypt({ type: 23, value: Buffer.alloc(16) }, 1, Buffer.alloc(1))).toThrow('The Kerberos encryption type rc4-hmac is not supported')
    expect(() => encrypt({ type: 18, value: Buffer.alloc(16) }, 1, Buffer.alloc(1))).toThrow(/key length/)
  })
})
