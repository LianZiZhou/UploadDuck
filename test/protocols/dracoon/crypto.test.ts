import { describe, expect, it } from 'vitest'
import { createCipheriv, createPrivateKey, createPublicKey, randomBytes, randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Transform } from 'node:stream'
import { combineTags, decryptFileKey, decryptPrivateKey, decryptRange, decryptStream, encryptFileKey, encryptPart, generateFileKey, generateUserKeyPair, keyPairOf } from '../../../src/protocols/dracoon/crypto.ts'
import type { EncryptedKey, FileKey, KeyPairContainer } from '../../../src/protocols/dracoon/crypto.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'

interface Vectors {
  keyPairs: (KeyPairContainer & { name: string; password: string })[]
  fileKeys: { name: string; keyPair: string; encrypted: EncryptedKey; plain: EncryptedKey; plainFile?: string; encryptedFile?: string }[]
}
/** Test data of the vendor's SDKs, created by five independent implementations. */
const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')) as Vectors
const b64 = (s: string) => Buffer.from(s, 'base64')
const through = (data: Buffer, stream: Transform) => readAll(bufferStream(data).pipe(stream))
const pair = (name: string) => vectors.keyPairs.find(k => k.name === name)!
const modulus = (key: Parameters<typeof createPublicKey>[0]) => createPublicKey(key).export({ format: 'jwk' }).n
const native = (key: FileKey, data: Buffer) => { const c = createCipheriv('aes-256-gcm', key.key, key.iv); return { data: Buffer.concat([c.update(data), c.final()]), tag: c.getAuthTag() } }

/** Encrypts `data` in parts that end at `ends`. */
async function inParts(key: FileKey, data: Buffer, ends: number[]) {
  const parts: { number: number; size: number; tag: Buffer }[] = []
  const out: Buffer[] = []
  let offset = 0
  for (const [i, end] of ends.entries()) {
    const stream = encryptPart(key, i + 1, offset)
    out.push(await through(data.subarray(offset, end), stream))
    parts.push({ number: i + 1, size: end - offset, tag: stream.tag! })
    offset = end
  }
  return { data: Buffer.concat(out), tag: combineTags(key, parts) }
}

describe('Triple-Crypt vectors of the vendor SDKs', () => {
  it.each(vectors.keyPairs.map(k => [k.name, k] as const))('opens the private key %s', async (_name, k) => {
    const key = await decryptPrivateKey(k.privateKeyContainer, k.password)
    expect(modulus(createPublicKey(key).export({ type: 'spki', format: 'pem' }))).toBe(modulus(k.publicKeyContainer.publicKey))
    await expect(decryptPrivateKey(k.privateKeyContainer, k.password + 'x')).rejects.toMatchObject({ name: 'BackendError', code: 'login-failure' })
  })
  it.each(vectors.fileKeys.map(k => [k.name, k] as const))('decrypts and encrypts the file key of %s', async (_name, k) => {
    const owner = pair(k.keyPair)
    expect(keyPairOf(k.encrypted.version)).toBe(owner.publicKeyContainer.version)
    const privateKey = await decryptPrivateKey(owner.privateKeyContainer, owner.password)
    const key = decryptFileKey(k.encrypted, privateKey)
    expect(key).toEqual({ key: b64(k.plain.key), iv: b64(k.plain.iv), tag: b64(k.plain.tag!) })
    const again = encryptFileKey(key, owner.publicKeyContainer)
    expect(again).toMatchObject({ version: k.encrypted.version, iv: k.encrypted.iv, tag: k.encrypted.tag })
    expect(again.key).not.toBe(k.encrypted.key)
    expect(decryptFileKey(again, privateKey)).toEqual(key)
  })
  it.each(vectors.fileKeys.filter(k => k.encryptedFile).map(k => [k.name, k] as const))('decrypts and encrypts the file of %s', async (_name, k) => {
    const key: FileKey = { key: b64(k.plain.key), iv: b64(k.plain.iv), tag: b64(k.plain.tag!) }
    const plain = b64(k.plainFile!), encrypted = b64(k.encryptedFile!)
    expect(await through(encrypted, decryptStream(key))).toEqual(plain)
    expect(await inParts(key, plain, [5, 21, plain.length])).toEqual({ data: encrypted, tag: key.tag })
    for (const offset of [0, 1, 16, 17]) expect(await through(encrypted.subarray(offset), decryptRange(key, offset))).toEqual(plain.subarray(offset))
  })
})

describe('Triple-Crypt', () => {
  it.each(['A', 'RSA-4096'] as const)('creates key pairs %s that OpenSSL can read', async version => {
    const password = 'Pässwörd 🔑'
    const created = await generateUserKeyPair(version, password)
    expect(created.privateKeyContainer.version).toBe(version)
    const key = createPrivateKey({ key: created.privateKeyContainer.privateKey, passphrase: password })
    expect(key.asymmetricKeyDetails).toMatchObject({ modulusLength: version === 'A' ? 2048 : 4096, publicExponent: 65537n })
    const fileKey: FileKey = { ...generateFileKey(), tag: randomBytes(16) }
    const encrypted = encryptFileKey(fileKey, created.publicKeyContainer)
    expect(decryptFileKey(encrypted, await decryptPrivateKey(created.privateKeyContainer, password))).toEqual(fileKey)
  })
  it('combines the tags of parts of any size like a single AES-GCM operation', async () => {
    for (let round = 0; round < 60; round++) {
      const key = generateFileKey()
      const data = randomBytes(round < 40 ? randomInt(0, 200) : randomInt(0, 200_000))
      const ends = Array.from({ length: randomInt(0, 6) }, () => randomInt(0, data.length + 1)).sort((a, b) => a - b).concat(data.length)
      expect(await inParts(key, data, ends), `${data.length} bytes in parts ending at ${ends}`).toEqual(native(key, data))
    }
  })
  it('detects modified files at the end', async () => {
    const key = generateFileKey()
    const { data, tag } = native(key, randomBytes(100_000))
    key.tag = tag
    data[data.length - 1]! ^= 1
    await expect(through(data, decryptStream(key))).rejects.toMatchObject({ name: 'BackendError', code: 'checksum-mismatch' })
  })
  it('rejects file keys of other users and unknown algorithms', async () => {
    const [mine, other] = [pair('java kp_rsa2048'), pair('js kp_rsa2048')]
    const privateKey = await decryptPrivateKey(mine.privateKeyContainer, mine.password)
    const encrypted = encryptFileKey(generateFileKey(), other.publicKeyContainer)
    expect(() => decryptFileKey(encrypted, privateKey)).toThrow(expect.objectContaining({ code: 'interoperability' }))
    expect(() => decryptFileKey({ ...encrypted, version: 'Z' }, privateKey)).toThrow(expect.objectContaining({ code: 'unsupported' }))
    expect(() => encryptFileKey(generateFileKey(), { version: 'Z', publicKey: '' })).toThrow(expect.objectContaining({ code: 'unsupported' }))
  })
})
