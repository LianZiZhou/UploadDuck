import { describe, expect, it } from 'vitest'
import { clearSize, sealedSize } from '../../../src/core/cryptomator/content.ts'
import { kdf, openMetadata, seedDigests, uvfCipher, uvfLayout } from '../../../src/core/cryptomator/uvf.ts'
import { readAll } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { byPath, dump, exclusive, fixtureFile, get, openFixture, pattern, sha256 } from './support.ts'

describe('vaults written by Cryptomator (cryptofs)', () => {
  describe.each(['v6', 'v7', 'v8-ctrmac', 'v8-gcm'] as const)('%s', name => {
    it('has the same names, types, sizes and contents', async () => {
      const { session, service, nodes } = await openFixture(name)
      expect(service.list()).toEqual([{ directory: { path: '/vault', type: 'directory' }, format: Number(name[1]), unlocked: true }])
      expect(nodes.length).toBe(22)
      expect(byPath(await dump(session, '/vault'))).toEqual(byPath(nodes))
    })
    it('can be read with one operation at a time', async () => {
      const { session, nodes } = await openFixture(name, exclusive)
      expect(byPath(await dump(session, '/vault'))).toEqual(byPath(nodes))
    })
    it('reads ranges around the chunk limits', async () => {
      const { session } = await openFixture(name)
      const clear = pattern(70000)
      for (const [offset, length] of [[0, 1], [32767, 1], [32767, 2], [32768, 1], [32768, 32768], [1, 65535], [65535, 4465], [69999, 1], [69999, 100], [70000, 5], [80000, 5], [5, undefined], [32768, undefined], [65537, undefined]] as const) {
        const read = await get(session, '/vault/70000.bin', { offset, ...(length !== undefined && { length }) })
        expect(read.equals(clear.subarray(offset, length === undefined ? undefined : offset + length)), `${offset}+${length}`).toBe(true)
      }
      expect((await get(session, '/vault/32768.bin', { offset: 32768 })).length).toBe(0)
    })
    it('follows links', async () => {
      const { session } = await openFixture(name)
      const link = await session.features.stat({ path: '/vault/link-to-file', type: 'symlink' })
      expect(link).toMatchObject({ type: 'symlink', linkTarget: 'hello.txt', linkTargetType: 'file' })
      expect((await readAll(await session.features.read(link))).toString()).toBe('Hello, vault!\n')
      expect(await session.features.stat({ path: '/vault/link-to-folder', type: 'symlink' })).toMatchObject({ linkTargetType: 'directory' })
      expect((await get(session, '/vault/link-to-folder/deepest/file.txt')).toString()).toBe('three levels down')
      expect((await get(session, '/vault/link-to-file')).toString()).toBe('Hello, vault!\n')
    })
  })
})

interface Vectors {
  vaultMetadata: { password: string }
  kdf: { kdfSalt: string; seeds: Record<string, string>[] }
  directories: { cleartextPath: string; seedId: string; dirId: string; dirPath: string }[]
  names: { parent: string; input: string; ciphertextName: string }[]
  objects: { cleartextPath: string; description: string; file: string; cleartextLength: number; cleartextSha256: string; ciphertextLength: number }[]
}
describe('Unified Vault Format, official test vectors', () => {
  const vectors = JSON.parse(fixtureFile('uvf-vectors.json').toString()) as Vectors
  const metadata = async () => {
    const { server } = await openFixture('uvf')
    return openMetadata(server.nodes.get('/vault/vault.uvf')!.data, vectors.vaultMetadata.password)
  }
  it('derives keys', async () => {
    const salt = Buffer.from(vectors.kdf.kdfSalt, 'hex')
    for (const { seed, seedId, index: _, seedIdBase64url: __, ...derived } of vectors.kdf.seeds) {
      for (const [context, key] of Object.entries(derived)) expect(kdf(Buffer.from(seed!, 'hex'), salt, key.length / 2, context).toString('hex'), context).toBe(key)
      expect(derived.seedDigest!.startsWith(seedId!)).toBe(true)
    }
    expect(seedDigests(await metadata()).map(d => Buffer.from(d, 'base64url').toString('hex')).sort()).toEqual(vectors.kdf.seeds.map(s => s.seedDigest).sort())
  })
  it('maps folders and names', async () => {
    const m = await metadata()
    const layout = uvfLayout('/vault', m)
    const folders = new Map(vectors.directories.map(d => [d.cleartextPath, { id: Buffer.from(d.dirId, 'hex'), seed: Buffer.from(d.seedId, 'hex').toString('base64url'), path: '/vault/' + d.dirPath }]))
    expect(layout.root).toEqual(folders.get('/'))
    for (const { parent, input, ciphertextName } of vectors.names) {
      expect(layout.slot(folders.get(parent)!, input, 'file').path).toBe(`${folders.get(parent)!.path}/${ciphertextName}`)
      expect(layout.decode(folders.get(parent)!, ciphertextName).name).toBe(input.normalize('NFC'))
    }
  })
  it('reads the vault', async () => {
    const { session, service } = await openFixture('uvf')
    expect(service.find('/vault/File.txt')?.format).toBe(1)
    const files = vectors.objects.filter(o => o.description.startsWith('regular file'))
    const expected = files.map(o => ({ path: o.cleartextPath.normalize('NFC'), type: 'file', size: o.cleartextLength, sha256: o.cleartextSha256 }))
    const found = await dump(session, '/vault')
    expect(byPath(found.filter(n => n.type === 'file'))).toEqual(byPath(expected as typeof found))
    expect(found.filter(n => n.type !== 'file')).toEqual([{ path: '/Rotated', type: 'directory' }, { path: '/Subdirectory', type: 'directory' }, { path: '/Symlink', type: 'symlink', target: 'File.txt' }])
    expect(sha256(await get(session, '/vault/Symlink'))).toBe(files.find(o => o.cleartextPath === '/File.txt')!.cleartextSha256)
  })
  it('converts sizes', async () => {
    const cipher = uvfCipher(await metadata())
    for (const o of vectors.objects) {
      expect(sealedSize(cipher, o.cleartextLength)).toBe(o.ciphertextLength)
      expect(clearSize(cipher, o.ciphertextLength)).toBe(o.cleartextLength)
    }
    // The final chunk is missing.
    expect(clearSize(cipher, 68 + 32768)).toBeUndefined()
  })
  it('notices the missing end of a truncated file', async () => {
    const { session, server } = await openFixture('uvf')
    const stored = vectors.objects.find(o => o.cleartextPath === '/Subdirectory/32740.bin')!.file
    const node = server.nodes.get('/' + stored)!
    node.data = node.data.subarray(0, 68 + 32768)
    await expect(get(session, '/vault/Subdirectory/32740.bin')).rejects.toMatchObject({ code: 'vault-failure', path: '/vault/Subdirectory/32740.bin' })
  })
  it('is not opened with a wrong passphrase', async () => {
    const { service, raw } = await openFixture('uvf')
    await expect(service.unlock(raw, { path: '/vault', type: 'directory' }, 'wrong')).rejects.toMatchObject({ code: 'vault-failure', status: 'passphrase' })
    expect((await raw.features.stat(file('/vault/vault.uvf'))).type).toBe('file')
  })
})
