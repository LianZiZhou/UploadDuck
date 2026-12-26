import { createHmac } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { Session, SessionFeatures } from '../../../src/core/contracts/index.ts'
import { createVaultService } from '../../../src/core/cryptomator/index.ts'
import { layout7 } from '../../../src/core/cryptomator/layout.ts'
import { openMasterkey } from '../../../src/core/cryptomator/masterkey.ts'
import { Vault } from '../../../src/core/cryptomator/vault.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { makeItem } from '../../../src/core/util/paths.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { MemoryServer } from '../../support/memory.ts'
import { altered, dump, get, loadFixture, memorySession, newVault, objectStore, openFixture, PASSPHRASE, pattern, put } from './support.ts'
import type { Opened } from './support.ts'

const LONG = 'a very long name '.repeat(12) + '.txt'
const names = async (o: Opened, path = '/vault') => (await listAll(o.session, folder(path))).map(i => i.name).sort()
/** The same for a folder with entries that cannot be read. */
async function readable(session: Session): Promise<{ names: string[]; unreadable: number }> {
  const found: string[] = []
  let unreadable = 0
  for await (const items of session.features.list(folder('/vault'), { onUnreadable: () => { unreadable++ } })) found.push(...items.map(i => i.name))
  return { names: found.sort(), unreadable }
}
/** Remote files below the vault that hold contents. */
const stored = (o: Opened) => [...o.server.nodes].filter(([p, n]) => p.startsWith('/vault/d/') && n.type === 'file')
const failure = (path?: string) => ({ name: 'BackendError', code: 'vault-failure', ...(path && { path }) })

describe('creating and unlocking', () => {
  it.each([7, 8] as const)('creates a vault of format %i that can be unlocked again', async format => {
    const o = await newVault({ format })
    await put(o.session, '/vault/a.txt', 'secret')
    expect(o.server.nodes.has('/vault/vault.cryptomator')).toBe(format === 8)
    const again = createVaultService()
    expect(await again.unlock(o.raw, folder('/vault'), PASSPHRASE)).toEqual({ directory: folder('/vault'), format, unlocked: true })
    expect((await get(again.wrap(o.raw), '/vault/a.txt')).toString()).toBe('secret')
  })
  it.each(['HS384', 'HS512'] as const)('accepts configurations signed with %s and other thresholds', async alg => {
    const o = await newVault()
    const { keys } = await openMasterkey(o.server.nodes.get('/vault/masterkey.cryptomator')!.data, PASSPHRASE)
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const content = encode({ kid: 'masterkeyfile:masterkey.cryptomator', alg }) + '.' + encode({ format: 8, cipherCombo: 'SIV_CTRMAC', shorteningThreshold: 30 })
    const signature = createHmac(alg.replace('HS', 'sha'), Buffer.concat([keys.encryption, keys.mac])).update(content).digest('base64url')
    o.server.put('/vault/vault.cryptomator', `${content}.${signature}`)
    await o.service.unlock(o.raw, folder('/vault'), PASSPHRASE)
    await put(o.session, '/vault/a name', 'x')
    expect([...o.server.nodes.keys()].some(p => p.endsWith('.c9s/contents.c9r'))).toBe(true)
    expect(await names(o)).toEqual(['a name'])
  })
  it('uses the preferred format', async () => {
    const service = createVaultService({ preferences: layeredOptions({ 'cryptomator.vault.version': '7' }) })
    expect((await service.create(await memorySession(new MemoryServer()), folder('/v'), 'x')).format).toBe(7)
  })
  it('accepts other forms of the same passphrase', async () => {
    const session = await memorySession(new MemoryServer())
    await createVaultService().create(session, folder('/v'), 'p\u00e4ss')
    await createVaultService().unlock(session, folder('/v'), 'pa\u0308ss')
  })
  it('tells a wrong passphrase from a damaged vault', async () => {
    const { raw, server, service } = await newVault()
    const unlock = (passphrase = PASSPHRASE) => createVaultService().unlock(raw, folder('/vault'), passphrase)
    await expect(unlock('wrong')).rejects.toMatchObject({ ...failure('/vault'), status: 'passphrase' })
    const change = async (name: string, edit: (text: string) => string) => {
      const node = server.nodes.get('/vault/' + name)!
      const before = node.data
      node.data = Buffer.from(edit(before.toString()))
      const error = await unlock().then(() => undefined, (e: BackendError) => e)
      node.data = before
      return error
    }
    const jwt = (part: number, edit: (value: Record<string, unknown>) => void) => (text: string) => {
      const parts = text.split('.')
      const value = JSON.parse(Buffer.from(parts[part]!, 'base64url').toString())
      edit(value)
      parts[part] = Buffer.from(JSON.stringify(value)).toString('base64url')
      return parts.join('.')
    }
    for (const error of [
      await change('vault.cryptomator', jwt(1, v => { v.shorteningThreshold = 100 })),
      await change('vault.cryptomator', jwt(0, v => { v.kid = 'masterkeyfile:../other' })),
      await change('vault.cryptomator', () => 'nonsense'),
      await change('masterkey.cryptomator', t => t.replace('999', '998')),
      await change('masterkey.cryptomator', () => '{}'),
    ]) {
      expect(error).toMatchObject(failure('/vault'))
      expect(error?.status).toBeUndefined()
    }
    expect(await change('vault.cryptomator', jwt(0, v => { v.kid = 'hub+https://hub.example.com/api/vaults/1' }))).toMatchObject({ code: 'unsupported' })
    expect(await change('vault.cryptomator', jwt(0, v => { v.alg = 'none' }))).toMatchObject({ code: 'unsupported' })
    server.nodes.delete('/vault/vault.cryptomator')
    // Without the configuration, the vault must not pass for one of an older format.
    await expect(unlock()).rejects.toMatchObject(failure('/vault'))
    expect(service.find('/vault/x')).toBeDefined()
  })
  it('rejects folders that are no vaults, contain one, or are inside of one', async () => {
    const { raw, service, session } = await newVault()
    await raw.features.mkdir!(folder('/plain'))
    await expect(service.unlock(raw, folder('/plain'), 'x')).rejects.toMatchObject({ code: 'not-found' })
    await expect(service.create(raw, folder('/vault'), 'x')).rejects.toMatchObject({ code: 'conflict' })
    await expect(service.create(session, folder('/vault/inner'), 'x')).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('detects vaults in listings', async () => {
    const { raw, service } = await newVault()
    const items = await listAll(raw, folder('/vault'))
    expect(service.detect(folder('/vault'), items)).toBe(false)
    service.lock(folder('/vault'))
    expect(service.detect(folder('/vault'), items)).toBe(true)
    expect(service.detect(folder('/'), [makeItem('/masterkey.cryptomator', 'directory'), makeItem('/other', 'file')])).toBe(false)
  })
  it('remembers the seeds of UVF vaults to notice older metadata', async () => {
    const server = new MemoryServer()
    loadFixture(server, 'uvf', '/vault')
    const raw = await memorySession(server)
    const values: Record<string, string> = {}
    const preferences = { ...layeredOptions(key => values[key]), set: async (key: string, value: string) => { values[key] = value } }
    await createVaultService({ preferences }).unlock(raw, folder('/vault'), 'password')
    const [key, digests] = Object.entries(values)[0]!
    expect(digests.split(' ').length).toBe(3)
    await createVaultService({ preferences }).unlock(raw, folder('/vault'), 'password')
    // A seed that this client has seen is missing.
    values[key] = digests + ' ' + Buffer.alloc(32, 7).toString('base64url')
    await expect(createVaultService({ preferences }).unlock(raw, folder('/vault'), 'password')).rejects.toMatchObject(failure('/vault'))
  })
})

describe('secrecy', () => {
  it('stores neither names nor contents nor attributes that tell about them', async () => {
    const written: unknown[] = []
    const spy = (f: SessionFeatures): SessionFeatures => ({ ...f, write: (ref, source, options) => { const { signal: _, ...rest } = options; written.push({ ref, rest }); return f.write!(ref, source, options) } })
    const o = await newVault({ raw: s => altered(s, spy) })
    await o.session.features.mkdir!(folder('/vault/Confidential'))
    await o.session.features.write!(file('/vault/Confidential/report.html'), bufferStream('TopSecretText'), { size: 13, contentType: 'text/html', metadata: { author: 'Somebody' }, checksum: { algorithm: 'md5', hash: 'c1ea8' }, modified: 5 })
    await o.session.features.symlink!(file('/vault/shortcut'), 'Confidential/report.html')
    const all = JSON.stringify([...o.server.nodes].map(([p, n]) => [p, n.attributes, n.data.toString('latin1')])) + JSON.stringify(written)
    for (const secret of ['Confidential', 'report', 'TopSecret', 'text/html', 'Somebody', 'c1ea8', 'shortcut']) expect(all).not.toContain(secret)
    expect(all).toContain('"modified":5')
  })
  it('does not present attributes of the encrypted file as those of the clear text', async () => {
    const o = await newVault()
    await put(o.session, '/vault/a', 'x')
    const [path, node] = stored(o).find(([p]) => !p.includes('dirid'))!
    node.attributes = { ...node.attributes, checksum: { algorithm: 'md5', hash: '00' }, contentType: 'a/b', metadata: { a: 'b' }, etag: 'tag', link: 'https://example.com', displayName: path }
    expect((await o.session.features.stat(file('/vault/a'))).attributes).toEqual({ size: 1, modified: node.attributes.modified, mode: 0o644, etag: 'tag' })
  })
  it('leaves out what cannot work or would leak while a vault is open', async () => {
    const calls: string[] = []
    const url = { kind: 'web' as const, url: 'u', label: 'l' }
    const full = (f: SessionFeatures): SessionFeatures => ({
      ...f,
      checksum: async () => { calls.push('checksum'); return { algorithm: 'md5', hash: '00' } }, checksumAlgorithm: 'sha256',
      urls: async () => [url], bulk: {} as never,
      share: { password: true, download: { supported: () => true, create: async () => url }, upload: { supported: () => true, create: async () => url } },
      archive: { formats: ['zip'], canExpand: () => true, create: async () => { calls.push('archive') }, expand: async () => { calls.push('expand') } },
      metadata: { get: async () => ({ a: 'b' }), set: async () => { calls.push('metadata') } },
    })
    const o = await newVault({ raw: s => altered(s, full) })
    await put(o.session, '/vault/a', 'x')
    const f = o.session.features, inside = await f.stat(file('/vault/a')), outside = makeItem('/b', 'file')
    const unsupported = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: 'unsupported' })
    expect([f.bulk, f.checksumAlgorithm]).toEqual([undefined, undefined])
    expect(await f.checksum!(inside)).toBeUndefined()
    expect(await f.urls!(inside)).toEqual([])
    expect(await f.urls!(outside)).toEqual([url])
    expect([f.share!.download!.supported(inside), f.share!.download!.supported(outside), f.share!.upload!.supported(folder('/vault'))]).toEqual([false, true, false])
    await unsupported(f.share!.download!.create(inside))
    await unsupported(f.archive!.create([inside], outside, 'zip'))
    await unsupported(f.archive!.create([outside], file('/vault/x.zip'), 'zip'))
    expect(f.archive!.canExpand(inside)).toBe(false)
    expect(await f.metadata!.get(inside)).toEqual({})
    await unsupported(f.metadata!.set(inside, { a: 'b' }))
    expect(calls).toEqual([])
    o.service.lock(folder('/vault'))
    expect(o.session.features.checksumAlgorithm).toBe('sha256')
    expect(o.session.features.bulk).toBeDefined()
  })
  it('refuses clear text in a vault that was locked in the meantime', async () => {
    const o = await newVault()
    await o.session.features.mkdir!(folder('/vault/Documents'))
    const before = [...o.server.nodes.keys()]
    o.service.lockAll()
    expect(o.service.list()).toEqual([{ directory: folder('/vault'), format: 8, unlocked: false }])
    expect(o.service.find('/vault/Documents')).toBeUndefined()
    const f = o.session.features
    await expect(put(o.session, '/vault/Documents', 'secret')).rejects.toMatchObject(failure('/vault/Documents'))
    await expect(f.mkdir!(folder('/vault/New'))).rejects.toMatchObject(failure())
    await expect(f.symlink!(file('/vault/New'), 'x')).rejects.toMatchObject(failure())
    await put(o.session, '/plain.txt', 'x')
    await expect(f.move!.run(file('/plain.txt'), file('/vault/plain.txt'))).rejects.toMatchObject(failure())
    expect([...o.server.nodes.keys()]).toEqual([...before, '/plain.txt'])
    // Repairs of the encrypted files stay possible, and so does a new folder after the vault was removed.
    await put(o.session, '/vault/masterkey.cryptomator', 'x')
    await f.delete!.run([folder('/vault')])
    await f.mkdir!(folder('/vault'))
    await put(o.session, '/vault/clear.txt', 'x')
  })
})

describe('damage', () => {
  it('reports changed, reordered and shortened contents', async () => {
    for (const format of [7, 8] as const) {
      const o = await newVault({ format })
      await put(o.session, '/vault/f', pattern(100_000))
      const node = stored(o).find(([, n]) => n.data.length > 100_000)![1]
      const good = node.data
      const header = format === 8 ? 68 : 88, chunk = 32768 + (format === 8 ? 28 : 48)
      const flipped = (at: number) => { const b = Buffer.from(good); b[at]! ^= 1; return b }
      const swapped = Buffer.concat([good.subarray(0, header), good.subarray(header + chunk, header + 2 * chunk), good.subarray(header, header + chunk), good.subarray(header + 2 * chunk)])
      for (const bad of [flipped(0), flipped(30), flipped(header - 1), flipped(header), flipped(header + 100), flipped(good.length - 1), swapped, good.subarray(0, -1), good.subarray(0, 40), Buffer.alloc(0)]) {
        node.data = bad
        await expect(get(o.session, '/vault/f')).rejects.toMatchObject(failure('/vault/f'))
      }
      node.data = flipped(header + 2 * chunk + 50)
      // Undamaged ranges stay readable.
      expect((await get(o.session, '/vault/f', { offset: 10, length: 40_000 })).equals(pattern(100_000).subarray(10, 40_010))).toBe(true)
    }
  })
  it('does not accept files of another folder or entries with changed names', async () => {
    const o = await newVault()
    await o.session.features.mkdir!(folder('/vault/sub'))
    await put(o.session, '/vault/sub/moved', 'x')
    await put(o.session, '/vault/ok', 'x')
    const [path, node] = stored(o).find(([p, n]) => n.data.length === 68 + 29 && !p.includes('dirid') && dirOf(p) !== root(o))!
    o.server.nodes.set(`${root(o)}/${path.split('/').pop()}`, node)
    o.server.put(`${root(o)}/AAAAAAAAAAAAAAAAAAAAAAAAAAAA.c9r`, 'x')
    o.server.put(`${root(o)}/desktop.ini`, 'x')
    o.server.dir(`${root(o)}/AAAAAAAAAAAAAAAAAAAAAAAAAAAA.c9s`)
    expect(await readable(o.session)).toEqual({ names: ['ok', 'sub'], unreadable: 3 })
  })
  it('does not accept a changed long name', async () => {
    const o = await newVault()
    await put(o.session, '/vault/' + LONG, 'x')
    const again = createVaultService()
    await again.unlock(o.raw, folder('/vault'), PASSPHRASE)
    const mapping = [...o.server.nodes].find(([p]) => p.endsWith('/name.c9s'))![1]
    mapping.data = Buffer.from('AAAA.c9r')
    expect(await readable(again.wrap(o.raw))).toEqual({ names: [], unreadable: 1 })
  })
  it('reports a missing folder with the contents of the vault', async () => {
    const o = await newVault()
    o.server.nodes.delete(root(o))
    await expect(names(o)).rejects.toMatchObject(failure('/vault'))
  })
  const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'))
  const root = (o: Opened) => dirOf([...o.server.nodes].find(([p, n]) => p.endsWith('dirid.c9r') && n.data.length === 96)![0])
})

describe('writing', () => {
  const at = (o: Opened, append: number, data: Buffer) => o.session.features.write!(file('/vault/f'), bufferStream(data), { size: data.length, append: true, offset: append })
  it('continues an upload after the last complete chunk only', async () => {
    const o = await newVault()
    const data = pattern(150_000)
    await put(o.session, '/vault/f', data)
    // Never behind the position that was asked for: the caller may know that the data from there on has gaps.
    await expect(at(o, 40_000, data.subarray(40_000))).rejects.toMatchObject({ code: 'conflict', status: 'resume:32768' })
    const cut = (size: number) => { const [, node] = stored(o).find(([p, n]) => n.data.length > 500 || !p.includes('dirid'))!; node.data = node.data.subarray(0, size) }
    cut(68 + 2 * 32796 + 1000)
    const { size } = (await o.session.features.stat(file('/vault/f'))).attributes
    const source = bufferStream(data.subarray(size))
    await expect(o.session.features.write!(file('/vault/f'), source, { append: true, offset: size! })).rejects.toMatchObject({ code: 'conflict', status: 'resume:65536' })
    expect(source.readableDidRead).toBe(false)
    expect((await at(o, 65536, data.subarray(65536))).attributes.size).toBe(data.length)
    expect((await get(o.session, '/vault/f')).equals(data)).toBe(true)
    cut(10)
    await expect(at(o, 32768, data.subarray(32768))).rejects.toMatchObject({ status: 'resume:0' })
  })
  it('encrypts the same contents differently every time', async () => {
    const o = await newVault()
    await put(o.session, '/vault/a', 'same')
    await put(o.session, '/vault/b', 'same')
    const [a, b] = stored(o).filter(([, n]) => n.data.length === 68 + 28 + 4).map(([, n]) => n.data)
    for (const [from, to] of [[0, 12], [12, 52], [68, 80], [80, 84]] as const) expect(a!.subarray(from, to).equals(b!.subarray(from, to))).toBe(false)
  })
  it('fails when the source is shorter than announced, or fails itself', async () => {
    const o = await newVault()
    await expect(o.session.features.write!(file('/vault/f'), bufferStream('abc'), { size: 4 })).rejects.toMatchObject({ code: 'interoperability', path: '/vault/f' })
    const broken = new PassThrough()
    broken.write('x')
    setTimeout(() => broken.destroy(new BackendError('local-io', 'disk error')), 5)
    await expect(o.session.features.write!(file('/vault/f'), broken, { size: 4 })).rejects.toMatchObject({ code: 'local-io' })
  })
  it('stops with the signal and closes the source', async () => {
    const o = await newVault()
    const source = new PassThrough()
    source.write(pattern(50_000))
    const abort = new AbortController()
    const writing = o.session.features.write!(file('/vault/f'), source, { signal: abort.signal })
    setTimeout(() => abort.abort(), 5)
    await expect(writing).rejects.toMatchObject({ code: 'canceled' })
    expect(source.destroyed).toBe(true)
  })
  it('closes the connection when the reader goes away', async () => {
    let inner: NodeJS.ReadableStream & { destroyed: boolean } | undefined
    const o = await newVault({ raw: s => altered(s, f => ({ ...f, read: async (...a) => { const r = await f.read(...a); inner = r; return r } })) })
    await put(o.session, '/vault/f', pattern(500_000))
    o.server.latency = 20
    const stream = await o.session.features.read(file('/vault/f'))
    stream.destroy()
    await new Promise(r => setTimeout(r, 40))
    expect(inner!.destroyed).toBe(true)
  })
})

describe('uploads in parts', () => {
  const MB = 1024 * 1024
  const withParts = async (limits: NonNullable<MemoryServer['multipart']>, format: 7 | 8 = 8) => {
    const server = new MemoryServer()
    server.multipart = limits
    return newVault({ server, format })
  }
  it.each([7, 8] as const)('writes the stable header once and accepts parts in any order (format %i)', async format => {
    const o = await withParts({ minPartSize: 100_000, threshold: 1 }, format)
    const mp = o.session.features.multipart!
    const data = pattern(700_001)
    const size = mp.partSize(data.length, file('/vault/f'))
    expect(size % 32768).toBe(0)
    // The upload survives a restart of the application.
    const upload = JSON.parse(JSON.stringify(await mp.create(file('/vault/f'), { size: data.length })))
    const numbers = Array.from({ length: Math.ceil(data.length / size) }, (_, i) => i + 1).reverse()
    await Promise.all(numbers.map(n => { const part = data.subarray((n - 1) * size, n * size); return mp.uploadPart(upload, n, bufferStream(part), { offset: (n - 1) * size, size: part.length }) }))
    const parts = await mp.listParts!(upload)
    expect(parts.reduce((n, p) => n + p.size, 0)).toBe(data.length)
    expect((await mp.complete(upload, parts)).attributes.size).toBe(data.length)
    expect((await get(o.session, '/vault/f')).equals(data)).toBe(true)
  })
  it('stays within the limits of the server', async () => {
    const o = await withParts({ minPartSize: 5 * MB, threshold: 1 })
    const mp = o.session.features.multipart!
    for (const size of [1, 5 * MB, 100 * MB, 48_828 * MB, 5_000_000 * MB]) {
      const part = mp.partSize(size, file('/vault/f'))
      expect(part % 32768).toBe(0)
      expect(part / 32768 * 32796).toBeGreaterThanOrEqual(5 * MB)
      expect(Math.ceil(size / part)).toBeLessThanOrEqual(mp.maxParts)
    }
  })
  it.each([256 * 1024, 'equal'] as const)('is not offered inside a vault when parts need special sizes (%s)', async partMultiple => {
    const o = await withParts({ minPartSize: 262144, threshold: 1, partMultiple })
    const mp = o.session.features.multipart!
    expect([mp.supported!(file('/vault/f')), mp.supported!(file('/f'))]).toEqual([false, true])
    await expect(mp.create(file('/vault/f'), { size: 1 })).rejects.toMatchObject({ code: 'unsupported' })
    expect(mp.partMultiple).toBe(partMultiple)
  })
  it('never continues an encrypted upload in the clear, or the other way round', async () => {
    const o = await withParts({ minPartSize: 1, threshold: 1 })
    const send = (u: Awaited<ReturnType<typeof start>>) => o.session.features.multipart!.uploadPart(u, 1, bufferStream('secret'), { offset: 0, size: 6 })
    const start = (path: string) => o.session.features.multipart!.create(file(path), { size: 6 })
    const encrypted = await start('/vault/f')
    await expect(send({ ...await start('/f'), file: file('/vault/f') })).rejects.toMatchObject(failure())
    o.service.lockAll()
    await expect(send(encrypted)).rejects.toMatchObject(failure('/vault/f'))
    await o.session.features.multipart!.abort(encrypted)
    expect([...o.server.uploads.values()].map(u => u.upload.file.path)).toEqual(['/f'])
  })
  it('gives up when the server dictates the part size', async () => {
    const aborted: string[] = []
    const server = new MemoryServer()
    server.multipart = { minPartSize: 1, threshold: 1 }
    const o = await newVault({ server, raw: s => altered(s, f => ({ ...f, multipart: { ...f.multipart!, create: async (...a) => ({ ...await f.multipart!.create(...a), partSize: 1000 }), abort: async (u, x) => { aborted.push(u.id); await f.multipart!.abort(u, x) } } })) })
    await expect(o.session.features.multipart!.create(file('/vault/f'), { size: 5000 })).rejects.toMatchObject({ code: 'unsupported' })
    expect(aborted.length).toBe(1)
  })
})

describe('names and folders', () => {
  it('shortens long names of files, folders and links, and renames them in every direction', async () => {
    for (const open of [() => newVault(), () => openFixture('v6'), () => newVault({ raw: (s, server) => altered(s, f => ({ ...objectStore(server)(f), move: { ...f.move!, recursive: false } })) })]) {
      const o = await open()
      const f = o.session.features
      await f.mkdir!(folder('/vault/t'))
      await f.mkdir!(folder(`/vault/t/${LONG}d`))
      await put(o.session, `/vault/t/${LONG}d/${LONG}`, 'deep')
      await f.symlink!(file(`/vault/t/${LONG}l`), 'short')
      expect(await names(o, '/vault/t')).toEqual([`${LONG}d`, `${LONG}l`])
      const rename = async (type: 'file' | 'directory' | 'symlink', from: string, to: string) => expect(await f.move!.run({ path: '/vault/t/' + from, type }, { path: '/vault/t/' + to, type })).toMatchObject({ path: '/vault/t/' + to, type })
      await rename('directory', `${LONG}d`, 'short folder')
      await rename('symlink', `${LONG}l`, 'short link')
      await rename('file', `short folder/${LONG}`, 'short file')
      expect((await get(o.session, '/vault/t/short file')).toString()).toBe('deep')
      await rename('file', 'short file', LONG)
      await rename('file', LONG, LONG + '2')
      await rename('directory', 'short folder', LONG + 'd2')
      expect(await names(o, '/vault/t')).toEqual([LONG + '2', LONG + 'd2', 'short link'])
      expect((await get(o.session, `/vault/t/${LONG}2`)).toString()).toBe('deep')
      await expect(f.move!.run(file(`/vault/t/${LONG}2`), { path: '/vault/t/short link', type: 'file' })).rejects.toMatchObject({ code: 'conflict' })
      await f.move!.run(file(`/vault/t/${LONG}2`), { path: '/vault/t/short link', type: 'file' }, { overwrite: true })
      expect(await dump(o.session, '/vault/t')).toMatchObject([{ path: `/t/${LONG}d2`, type: 'directory' }, { path: '/t/short link', type: 'file', size: 4 }])
    }
  })
  it('does not store a file in the place of a folder with the same long name', async () => {
    const o = await newVault()
    await o.session.features.mkdir!(folder('/vault/' + LONG))
    await expect(put(o.session, '/vault/' + LONG, 'x')).rejects.toMatchObject({ code: 'conflict' })
  })
  it('keeps the id of a folder that exists already', async () => {
    const o = await newVault({ raw: (s, server) => altered(s, objectStore(server)) })
    await o.session.features.mkdir!(folder('/vault/a'))
    await put(o.session, '/vault/a/kept', 'x')
    await expect(o.session.features.mkdir!(folder('/vault/a'))).rejects.toMatchObject({ code: 'conflict' })
    expect(await names(o, '/vault/a')).toEqual(['kept'])
  })
  it('removes folders completely, but not what links in them lead to', async () => {
    for (const raw of [undefined, (s: Parameters<typeof altered>[0], server: MemoryServer) => altered(s, objectStore(server))]) {
      const o = await newVault({ ...(raw && { raw }) })
      const f = o.session.features
      await f.mkdir!(folder('/vault/kept')); await put(o.session, '/vault/kept/precious', 'x')
      const before = [...o.server.nodes.keys()].sort()
      await f.mkdir!(folder('/vault/gone')); await f.mkdir!(folder('/vault/gone/inner')); await f.mkdir!(folder('/vault/gone/inner/' + LONG))
      await put(o.session, `/vault/gone/inner/${LONG}/x`, 'x')
      await f.symlink!(file('/vault/gone/link'), '../kept')
      await f.symlink!(file('/vault/link'), 'kept')
      const deleted: string[] = []
      // The caller may take the link for the folder it leads to.
      await f.delete!.run([folder('/vault/gone'), folder('/vault/link')], { onDeleted: i => deleted.push(i.path) })
      expect(deleted).toEqual(['/vault/gone', '/vault/link'])
      expect((await get(o.session, '/vault/kept/precious')).toString()).toBe('x')
      // Only empty folders with the first two characters of ids may stay.
      expect([...o.server.nodes.keys()].filter(p => !before.includes(p) && !/^\/vault\/d\/..$/.test(p))).toEqual([])
    }
  })
  it('copies folders with everything below them', async () => {
    const o = await openFixture('v8-gcm')
    const { copy } = o.session.features
    await copy!.run(folder('/vault/nested'), folder('/vault/copy'))
    await put(o.session, '/vault/nested/deeper/deepest/file.txt', 'changed')
    expect((await get(o.session, '/vault/copy/deeper/deepest/file.txt')).toString()).toBe('three levels down')
  })
  it('notices folders that another client has replaced', async () => {
    const o = await newVault()
    const other = createVaultService()
    await other.unlock(o.raw, folder('/vault'), PASSPHRASE)
    const theirs = other.wrap(o.raw)
    await o.session.features.mkdir!(folder('/vault/a'))
    expect(await names(o, '/vault/a')).toEqual([])
    await theirs.features.delete!.run([folder('/vault/a')])
    await theirs.features.mkdir!(folder('/vault/a'))
    await put(theirs, '/vault/a/new', 'x')
    expect(await names(o, '/vault/a')).toEqual(['new'])
  })
  it('creates folders after another client has removed empty ones', async () => {
    const { server, raw } = await newVault()
    const { keys } = await openMasterkey(server.nodes.get('/vault/masterkey.cryptomator')!.data, PASSPHRASE)
    const vault = new Vault(folder('/vault'), 8, layout7('/vault', keys, { cipherCombo: 'SIV_GCM', shorteningThreshold: 220 }, 8))
    const added = vault.layout.newFolder()
    await vault.createStorage(raw, added)
    const above = added.path.slice(0, '/vault/d/AA'.length)
    await raw.features.delete!.run([folder(above)])
    await vault.createStorage(raw, added)
    expect(server.nodes.has(added.path + '/dirid.c9r')).toBe(true)
  })
  it('does not follow links in circles or out of the vault', async () => {
    const o = await newVault()
    await put(o.session, '/outside.txt', 'x')
    for (const [name, target] of [['a', 'b'], ['b', 'a'], ['out', '../outside.txt']] as const) await o.session.features.symlink!(file('/vault/' + name), target)
    expect((await listAll(o.session, folder('/vault'))).map(i => [i.name, i.linkTarget, i.linkTargetType])).toEqual([['a', 'b', undefined], ['b', 'a', undefined], ['out', '../outside.txt', undefined]])
    await expect(names(o, '/vault/a')).rejects.toMatchObject({ code: 'not-found' })
    for (const n of ['a', 'out']) await expect(o.session.features.read({ path: '/vault/' + n, type: 'symlink' })).rejects.toMatchObject({ code: 'not-found' })
  })
  it('searches decrypted names', async () => {
    const found: string[] = []
    const o = await newVault({ raw: s => altered(s, f => ({ ...f, async *search(d) { yield [makeItem(d.path + 'plain.txt', 'file'), makeItem('/vault/d/AA/x.txt', 'file')] } })) })
    await o.session.features.mkdir!(folder('/vault/sub'))
    await put(o.session, '/vault/sub/Note.TXT', 'x'); await put(o.session, '/vault/other', 'x')
    for await (const items of o.session.features.search!(folder('/'), '*.txt')) found.push(...items.map(i => i.path))
    expect(found).toEqual(['/plain.txt', '/vault/sub/Note.TXT'])
  })
  it('sets permissions and dates on folders', async () => {
    const o = await newVault()
    await o.session.features.mkdir!(folder('/vault/a'))
    await o.session.features.permissions!.set(folder('/vault/a'), 0o700)
    expect((await o.session.features.stat(folder('/vault/a'))).attributes.mode).toBe(0o700)
    expect((await listAll(o.session, folder('/vault')))[0]!.attributes.mode).toBe(0o700)
  })
})

describe('borders of the vault', () => {
  it('leaves moves and copies across them to the caller', async () => {
    const o = await newVault()
    await put(o.session, '/plain.txt', 'x')
    const { move, copy } = o.session.features
    for (const [a, b] of [['/plain.txt', '/vault/x'], ['/vault/x', '/plain.txt']] as const) {
      expect([move!.supported(file(a), file(b)), copy!.supported(file(a), file(b))]).toEqual([false, false])
      await expect(move!.run(file(a), file(b))).rejects.toMatchObject({ code: 'unsupported' })
    }
    expect(move!.supported(file('/plain.txt'), file('/other.txt'))).toBe(true)
    // Reading here and writing there encrypts.
    await o.session.features.write!(file('/vault/x'), await o.session.features.read(file('/plain.txt')), { size: 1 })
    expect((await get(o.session, '/vault/x')).toString()).toBe('x')
  })
  it('keeps several vaults on one server apart', async () => {
    const o = await newVault()
    await o.service.create(o.raw, folder('/second'), 'other', { format: 7 })
    await put(o.session, '/vault/x', 'first'); await put(o.session, '/second/x', 'second')
    expect([(await get(o.session, '/vault/x')).toString(), (await get(o.session, '/second/x')).toString()]).toEqual(['first', 'second'])
    expect(o.session.features.move!.supported(file('/vault/x'), file('/second/y'))).toBe(false)
    o.service.lock(folder('/second'))
    expect(await names(o)).toEqual(['x'])
    expect((await listAll(o.session, folder('/second'))).map(i => i.name).filter(n => !n.endsWith('.bkup')).sort()).toEqual(['d', 'masterkey.cryptomator'])
  })
  it.each([true, false])('moves and removes whole vaults encrypted (recursive: %s)', async recursive => {
    const o = await newVault({ ...(!recursive && { raw: (s, server) => altered(s, f => ({ ...objectStore(server)(f), move: f.move! })) }) })
    await put(o.session, '/vault/x', 'secret')
    await o.session.features.move!.run(folder('/vault'), folder('/moved'))
    expect(o.service.find('/moved')).toBeUndefined()
    await o.service.unlock(o.raw, folder('/moved'), PASSPHRASE)
    expect((await get(o.session, '/moved/x')).toString()).toBe('secret')
    await o.session.features.delete!.run([folder('/moved')])
    expect([...o.server.nodes.keys()]).toEqual(['/'])
    expect(o.service.list()).toEqual([])
  })
  it('works with vaults in the root folder', async () => {
    const session = await memorySession(new MemoryServer())
    const service = createVaultService()
    await service.create(session, folder('/'), 'x')
    const wrapped = service.wrap(session)
    await wrapped.features.mkdir!(folder('/a')); await put(wrapped, '/a/b', 'x')
    expect((await listAll(wrapped, folder('/'))).map(i => i.path)).toEqual(['/a'])
    expect((await listAll(wrapped, folder('/a'))).map(i => i.path)).toEqual(['/a/b'])
    service.lock(folder('/'))
    await expect(put(wrapped, '/c', 'x')).rejects.toMatchObject(failure())
  })
  it('wraps a session once', async () => {
    const o = await newVault()
    expect(o.service.wrap(o.raw)).toBe(o.session)
    expect(o.service.wrap(o.session)).toBe(o.session)
    expect([o.session.host, o.session.descriptor, o.session.connected, o.session.concurrent]).toEqual([o.raw.host, o.raw.descriptor, true, true])
    await o.session.close()
    expect(o.raw.connected).toBe(false)
  })
  it('passes on everything that a session tells about itself', async () => {
    const url = { kind: 'web' as const, url: 'u', label: 'l' }
    const share = { password: false, recipientSearch: true, download: { supported: () => true, create: async () => url } }
    for (const encrypted of [false, true, undefined]) {
      const raw = { ...altered(await memorySession(new MemoryServer()), f => ({ ...f, share, writeWindow: 5, marksIncomplete: true })), ...(encrypted !== undefined && { encrypted }) }
      const session = createVaultService().wrap(raw)
      expect(session.encrypted).toBe(encrypted)
      expect(session.features.writeWindow).toBe(5 + 65_536)
      expect(session.features.marksIncomplete).toBe(true)
      expect(session.features.share).toMatchObject({ password: false, recipientSearch: true })
      expect([session.features.share!.upload, session.features.share!.recipients, session.ping]).toEqual([undefined, undefined, undefined])
    }
  })
  it('does not make up the size and date of a file when the server reports none', async () => {
    const LONG_FILE = 'long '.repeat(40)
    const hide = <T extends { type: string; attributes: object }>(i: T): T => i.type === 'file' ? { ...i, attributes: { etag: 'e' } } : i
    const o = await newVault({ raw: s => altered(s, f => ({ ...f, stat: async (r, x) => hide(await f.stat(r, x)), async *list(d, x) { for await (const c of f.list(d, x)) yield c.map(hide) } })) })
    for (const name of ['short', LONG_FILE]) {
      await put(o.session, '/vault/' + name, 'x')
      const listed = (await listAll(o.session, folder('/vault'))).find(i => i.name === name)!
      for (const { attributes } of [listed, await o.session.features.stat(file('/vault/' + name))]) expect([attributes.size, attributes.modified, 'size' in attributes]).toEqual([undefined, undefined, false])
    }
  })
  it('reads and restores previous versions', async () => {
    const o = await newVault({ raw: s => altered(s, f => ({
      ...f,
      versioning: { deletable: true, versions: async ref => [{ ...await f.stat(ref), versionId: 'v1' }], revert: async ref => { reverted.push(`${ref.path}@${ref.versionId}`) } },
    })) })
    const reverted: string[] = []
    await put(o.session, '/vault/x', 'secret')
    const { versioning } = o.session.features
    const [version] = await versioning!.versions(file('/vault/x'))
    expect(version).toMatchObject({ path: '/vault/x', name: 'x', versionId: 'v1', attributes: { size: 6 } })
    expect((await readAll(await o.session.features.read(version!))).toString()).toBe('secret')
    await versioning!.revert!(version!)
    expect(reverted).toEqual([stored(o).find(([p]) => !p.includes('dirid'))![0] + '@v1'])
  })
})
