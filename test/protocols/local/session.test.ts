import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Host, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/local/index.ts'
import { fromNativePath, toNativePath } from '../../../src/protocols/local/paths.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'

const WINDOWS = process.platform === 'win32'
const TMP = resolve('.tmp/local')
const descriptor = protocol.descriptors[0]!

async function connect(host: Partial<Host> = {}): Promise<Session> {
  const session = protocol.createSession(testHost(descriptor, host), descriptor, createTestContext())
  await session.connect()
  return session
}
function temporary(): string { mkdirSync(TMP, { recursive: true }); return mkdtempSync(join(TMP, 'run-')) }
/** Creating links needs developer mode or administrator rights on Windows. */
const links = (() => {
  const dir = temporary()
  try { symlinkSync('x', join(dir, 'l'), 'file'); return true } catch { return false } finally { rmSync(dir, { recursive: true, force: true }) }
})()

const conformanceRoot = temporary()
conformance('local disk', { connect, root: fromNativePath(conformanceRoot), timePrecision: 1, async teardown() { rmSync(conformanceRoot, { recursive: true, force: true }) } })

describe('local disk', () => {
  let s: Session
  let root: string
  let dir: string
  let base: string
  let count = 0
  /** Native and remote path of a file in the folder of the test. */
  const at = (name: string) => ({ native: join(dir, name), remote: `${base}/${name}` })
  const write = (path: string, data: string | Buffer, options = {}) => s.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data), ...options })
  const names = async (path = base) => (await listAll(s, folder(path))).map(i => i.name).sort()

  beforeAll(async () => { root = temporary(); s = await connect() })
  beforeEach(() => { dir = join(root, String(count++)); mkdirSync(dir); base = fromNativePath(dir) })
  afterAll(async () => { await s.close(); rmSync(root, { recursive: true, force: true }) })

  it('describes this computer', () => {
    expect(descriptor).toMatchObject({ id: 'file', name: hostname(), schemes: ['file'], category: 'local', hostnameConfigurable: false, portConfigurable: false, usernameConfigurable: false, passwordConfigurable: false })
    expect(s.concurrent).toBe(true)
  })
  it('starts in the home folder', async () => {
    expect(toNativePath((await s.features.home()).path)).toBe(homedir())
  })
  it('has no modifying features on a read-only connection', async () => {
    const { features } = await connect({ readOnly: true })
    expect(Object.keys(features).sort()).toEqual(['checksum', 'home', 'list', 'quota', 'read', 'stat'])
  })
  it('lists large folders in chunks with their dates', async () => {
    for (let i = 0; i < 600; i++) writeFileSync(at(`f${i}`).native, 'x')
    let chunks = 0, items = 0
    for await (const chunk of s.features.list(folder(base))) { chunks++; items += chunk.length }
    expect(items).toBe(600)
    expect(chunks).toBeGreaterThan(1)
    const { attributes } = await s.features.stat(file(at('f1').remote))
    for (const time of [attributes.modified, attributes.created, attributes.accessed]) expect(Math.abs(time! - Date.now())).toBeLessThan(60_000)
  })
  it('stops listing when canceled', async () => {
    for (let i = 0; i < 600; i++) writeFileSync(at(`f${i}`).native, 'x')
    const controller = new AbortController()
    await expect((async () => { for await (const _ of s.features.list(folder(base), { signal: controller.signal })) controller.abort() })()).rejects.toMatchObject({ code: 'canceled' })
  })
  it('does not list a file', async () => {
    writeFileSync(at('f').native, 'x')
    await expect(listAll(s, folder(at('f').remote))).rejects.toMatchObject({ name: 'BackendError', code: 'not-found' })
  })
  it('works with paths beyond 260 characters', async () => {
    let path = base
    for (let i = 0; i < 6; i++) { path += '/' + 'long'.repeat(15); await s.features.mkdir!(folder(path)) }
    await write(path + '/file.txt', 'deep')
    expect(await names(path)).toEqual(['file.txt'])
    await s.features.move!.run(file(path + '/file.txt'), file(path + '/moved.txt'))
    await s.features.copy!.run(folder(`${base}/${'long'.repeat(15)}`), folder(base + '/copy'))
    expect(await names(path.replace('long'.repeat(15), 'copy'))).toEqual(['moved.txt'])
    await s.features.delete!.run([folder(`${base}/${'long'.repeat(15)}`)])
    expect(await names()).toEqual(['copy'])
  })

  describe('writing', () => {
    it('appends at the offset', async () => {
      const { remote, native } = at('resume.txt')
      expect(protocol.resumeUpload).toBe(true)
      await write(remote, 'hello world')
      await write(remote, 'WORLD', { append: true, offset: 6, exists: true })
      expect(readFileSync(native, 'utf8')).toBe('hello WORLD')
      await write(remote, '!', { append: true, offset: 5, exists: true })
      expect(readFileSync(native, 'utf8')).toBe('hello!')
      await expect(write(remote, 'x', { append: true, offset: 99 })).rejects.toMatchObject({ code: 'conflict' })
      expect(readFileSync(native, 'utf8')).toBe('hello!')
    })
    it('keeps what arrived when the source fails or is canceled', async () => {
      const { remote, native } = at('partial.bin')
      const broken = Readable.from((async function* () { yield Buffer.alloc(1000); throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })())
      await expect(s.features.write!(file(remote), broken, { size: 2000 })).rejects.toMatchObject({ name: 'BackendError', code: 'connection-lost' })
      expect(statSync(native).size).toBe(1000)
      const controller = new AbortController()
      const endless = Readable.from((async function* () { for (let i = 0; ; i++) { if (i === 5) controller.abort(); yield Buffer.alloc(1000); await new Promise(r => setImmediate(r)) } })())
      await expect(s.features.write!(file(remote), endless, { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(endless.destroyed).toBe(true)
      rmSync(native) // would fail with an open handle
    })
    it('notices missing data and wrong checksums', async () => {
      await expect(write(at('short').remote, 'abc', { size: 10 })).rejects.toMatchObject({ code: 'interoperability' })
      const checksum = { algorithm: 'md5', hash: createHash('md5').update('abc').digest('hex') }
      await write(at('sum').remote, 'abc', { checksum })
      await expect(write(at('sum').remote, 'abd', { checksum })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    })
    it('sets the modification date', async () => {
      const modified = Date.UTC(2001, 2, 3, 4, 5, 6)
      const result = await write(at('dated').remote, 'x', { modified })
      expect(result.attributes.modified).toBe(modified)
      expect(Math.trunc(statSync(at('dated').native).mtimeMs)).toBe(modified)
      expect((await s.features.touch!(file(at('touched').remote), { modified })).attributes).toMatchObject({ size: 0, modified })
      await expect(s.features.touch!(file(at('touched').remote))).rejects.toMatchObject({ code: 'conflict' })
      await expect(s.features.timestamps!.set(file(at('dated').remote), { created: modified })).rejects.toMatchObject({ code: 'unsupported' })
    })
    it('reports missing parents and existing folders', async () => {
      await expect(write(at('no/file').remote, 'x')).rejects.toMatchObject({ code: 'not-found' })
      await s.features.mkdir!(folder(at('d').remote))
      await expect(s.features.mkdir!(folder(at('d').remote))).rejects.toMatchObject({ code: 'conflict' })
      await expect(write(at('d').remote, 'x')).rejects.toMatchObject({ name: 'BackendError', code: 'unsupported' })
    })
  })

  it('cancels reading and closes the file', async () => {
    writeFileSync(at('big').native, randomBytes(3_000_000))
    const controller = new AbortController()
    const stream = await s.features.read(file(at('big').remote), { signal: controller.signal })
    await expect((async () => { for await (const _ of stream) controller.abort() })()).rejects.toMatchObject({ code: 'canceled' })
    rmSync(at('big').native)
    writeFileSync(at('r').native, '0123456789')
    expect((await readAll(await s.features.read(file(at('r').remote), { offset: 3, length: 0 }))).length).toBe(0)
    expect((await readAll(await s.features.read(file(at('r').remote), { offset: 8, length: 100 }))).toString()).toBe('89')
    expect((await readAll(await s.features.read(file(at('r').remote), { offset: 50 }))).length).toBe(0)
  })
  it('calculates checksums', async () => {
    writeFileSync(at('sum').native, '123456789')
    const sum = async (a?: Parameters<NonNullable<typeof s.features.checksum>>[1]) => (await s.features.checksum!(file(at('sum').remote), a))?.hash
    expect(await sum('crc32')).toBe('cbf43926')
    expect(await sum('md5')).toBe('25f9e794323b453885f5181f1b624d0b')
    expect(await sum()).toBe('15e2b0d3c33891ebb0f1ef609ec419420c20e320ce94c65fbc8c3312448eb225')
    expect(await sum('crc32c')).toBe('e3069283')
  })
  it('reports the space of the disk', async () => {
    for (const path of [undefined, folder(base), folder('/')]) {
      const { used, available } = await s.features.quota!(path && { path })
      expect(used).toBeGreaterThan(0)
      expect(available).toBeGreaterThan(0)
    }
  })

  describe('moving', () => {
    it('does not overwrite without being asked', async () => {
      await write(at('a').remote, 'a'); await write(at('b').remote, 'b')
      await expect(s.features.move!.run(file(at('a').remote), file(at('b').remote))).rejects.toMatchObject({ code: 'conflict' })
      expect(readFileSync(at('b').native, 'utf8')).toBe('b')
      await expect(s.features.move!.run(file(at('missing').remote), file(at('c').remote))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('changes only the case of a name', async () => {
      await write(at('name.txt').remote, 'x')
      await s.features.move!.run(file(at('name.txt').remote), file(at('NAME.txt').remote))
      expect(await names()).toEqual(['NAME.txt'])
    })
    it('replaces folders as a whole', async () => {
      for (const [d, f] of [['new', 'n'], ['old', 'o']] as const) { await s.features.mkdir!(folder(at(d).remote)); await write(at(`${d}/${f}`).remote, f) }
      await s.features.move!.run(folder(at('new').remote), folder(at('old').remote), { overwrite: true })
      expect(await names()).toEqual(['old'])
      expect(await names(at('old').remote)).toEqual(['n'])
    })
    it('refuses to move a folder into itself', async () => {
      await s.features.mkdir!(folder(at('d').remote))
      for (const feature of [s.features.move!, s.features.copy!]) await expect(feature.run(folder(at('d').remote), folder(at('d/e').remote))).rejects.toMatchObject({ code: 'invalid-argument' })
    })
    it('removes the old name of a hard link', async () => {
      await write(at('a').remote, 'x')
      linkSync(at('a').native, at('b').native)
      await expect(s.features.move!.run(file(at('a').remote), file(at('b').remote))).rejects.toMatchObject({ code: 'conflict' })
      await s.features.move!.run(file(at('a').remote), file(at('b').remote), { overwrite: true })
      expect(await names()).toEqual(['b'])
      expect(readFileSync(at('b').native, 'utf8')).toBe('x')
    })
    it('is not supported between drives', () => {
      const { move, copy } = s.features
      const other = WINDOWS ? ['C:', 'D:', 'E:', 'F:'].find(d => !base.startsWith('/' + d) && existsSync(d + '\\')) : undefined
      expect(move!.supported(file(at('a').remote), file(at('b').remote))).toBe(true)
      if (other) expect(move!.supported(folder(base), folder(`/${other}/x`))).toBe(false)
      expect(move!.supported(folder('/'), folder(at('b').remote))).toBe(false)
      expect(copy!.supported(folder('/'), folder(at('b').remote))).toBe(false)
    })
  })

  describe('copying', () => {
    it('copies folders with dates and merges them', async () => {
      await s.features.mkdir!(folder(at('src').remote)); await s.features.mkdir!(folder(at('src/sub').remote))
      const modified = Date.UTC(2010, 0, 1)
      await write(at('src/a').remote, 'a', { modified }); await write(at('src/sub/b').remote, 'b')
      await s.features.copy!.run(folder(at('src').remote), folder(at('dst').remote))
      expect(Math.trunc(statSync(at('dst/a').native).mtimeMs)).toBe(modified)
      expect(await names(at('dst/sub').remote)).toEqual(['b'])
      await write(at('dst/extra').remote, 'e'); await write(at('src/a').remote, 'changed')
      await expect(s.features.copy!.run(folder(at('src').remote), folder(at('dst').remote))).rejects.toMatchObject({ code: 'conflict' })
      await s.features.copy!.run(folder(at('src').remote), folder(at('dst').remote), { overwrite: true })
      expect(await names(at('dst').remote)).toEqual(['a', 'extra', 'sub'])
      expect(readFileSync(at('dst/a').native, 'utf8')).toBe('changed')
      await expect(s.features.copy!.run(file(at('src/a').remote), file(at('src/a').remote), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
      expect(readFileSync(at('src/a').native, 'utf8')).toBe('changed')
    })
    it('copies large files and leaves nothing behind when canceled', async () => {
      writeFileSync(at('large').native, randomBytes(1_000_000))
      truncateSync(at('large').native, 200 * 1024 * 1024)
      utimesSync(at('large').native, 1e9, 1e9)
      await s.features.copy!.run(file(at('large').remote), file(at('copy').remote))
      expect(statSync(at('copy').native)).toMatchObject({ size: 200 * 1024 * 1024, mtimeMs: 1e12 })
      expect(await s.features.checksum!(file(at('copy').remote), 'md5')).toEqual(await s.features.checksum!(file(at('large').remote), 'md5'))
      const controller = new AbortController()
      const canceled = s.features.copy!.run(file(at('large').remote), file(at('canceled').remote), { signal: controller.signal })
      canceled.catch(() => undefined)
      while (!existsSync(at('canceled').native)) await new Promise(r => setImmediate(r))
      controller.abort()
      await expect(canceled).rejects.toMatchObject({ code: 'canceled' })
      expect(await names()).toEqual(['copy', 'large'])
    }, 60_000)
  })

  it('deletes folders and reports each requested item', async () => {
    await s.features.mkdir!(folder(at('d').remote)); await write(at('d/f').remote, 'x'); await write(at('g').remote, 'x')
    const deleted: string[] = []
    await s.features.delete!.run([folder(at('d').remote), file(at('g').remote)], { onDeleted: i => deleted.push(i.path) })
    expect(deleted).toEqual([at('d').remote, at('g').remote])
    await expect(s.features.delete!.run([file(at('g').remote)])).rejects.toMatchObject({ code: 'not-found' })
  })
  it('never deletes, moves or replaces a whole drive', async () => {
    const drives = WINDOWS ? ['/', '/Z:', '/server/share'] : ['/']
    for (const path of drives) {
      await expect(s.features.delete!.run([folder(path)])).rejects.toMatchObject({ code: 'unsupported' })
      await expect(s.features.move!.run(folder(path), folder(at('x').remote))).rejects.toMatchObject({ code: 'unsupported' })
      await expect(s.features.copy!.run(folder(base), folder(path), { overwrite: true })).rejects.toMatchObject({ code: 'unsupported' })
    }
  })

  describe('links', () => {
    it.skipIf(!links)('creates, resolves and copies them', async () => {
      await s.features.mkdir!(folder(at('d').remote)); await write(at('d/f').remote, 'four')
      expect(await s.features.symlink!(file(at('to-file').remote), 'd/f')).toMatchObject({ type: 'symlink', linkTarget: 'd/f', linkTargetType: 'file', attributes: { size: 4 } })
      expect(await s.features.symlink!(file(at('to-folder').remote), at('d').remote)).toMatchObject({ type: 'symlink', linkTarget: at('d').remote, linkTargetType: 'directory' })
      const broken = await s.features.symlink!(file(at('broken').remote), 'nowhere')
      expect(broken).toMatchObject({ type: 'symlink', linkTarget: 'nowhere' })
      expect(broken.linkTargetType).toBeUndefined()
      expect((await readAll(await s.features.read(file(at('to-file').remote)))).toString()).toBe('four')
      expect(await names(at('to-folder').remote)).toEqual(['f'])
      await s.features.copy!.run({ path: at('to-file').remote, type: 'symlink' }, file(at('copied').remote))
      expect(readlinkSync(at('copied').native)).toBe(join('d', 'f'))
    })
    it('are deleted without touching the target', async () => {
      await s.features.mkdir!(folder(at('keep').remote)); await write(at('keep/f').remote, 'x')
      await s.features.mkdir!(folder(at('d').remote))
      symlinkSync(at('keep').native, at('d/junction').native, 'junction')
      expect((await listAll(s, folder(at('d').remote)))[0]).toMatchObject({ name: 'junction', type: 'symlink', linkTarget: at('keep').remote, linkTargetType: 'directory' })
      await s.features.delete!.run([folder(at('d').remote)])
      expect(await names()).toEqual(['keep'])
      expect(await names(at('keep').remote)).toEqual(['f'])
    })
  })

  describe.runIf(WINDOWS)('on Windows', () => {
    const attrib = (...args: string[]) => execFileSync('attrib', args)
    it('has the drives at the root', async () => {
      expect(await s.features.stat(folder('/'))).toMatchObject({ path: '/', name: '/', type: 'directory' })
      const drives = await listAll(s, folder('/'))
      expect(drives.find(d => d.name === 'C:')).toMatchObject({ path: '/C:', type: 'volume' })
      expect((await s.features.stat({ path: '/C:', type: 'volume' })).type).toBe('volume')
      expect(await names('/C:')).toContain('Windows')
      await expect(s.features.stat(folder('/server'))).rejects.toMatchObject({ code: 'unsupported' })
    })
    it('lists the system drive although some of its files are locked', async () => {
      const items = await listAll(s, folder('/C:'))
      if (existsSync('C:\\pagefile.sys')) expect(items.find(i => i.name === 'pagefile.sys')).toMatchObject({ type: 'file', attributes: { hidden: true } })
      expect(items.find(i => i.name === 'Documents and Settings')).toMatchObject({ type: 'symlink', linkTarget: '/C:/Users', attributes: { hidden: true } })
    })
    it('knows hidden and read-only files', async () => {
      const odd = at('100% & (x) ^!PATH! 中文')
      mkdirSync(odd.native)
      for (const n of ['ü hidden', 'visible', 'locked']) writeFileSync(join(odd.native, n), 'old')
      attrib('+h', join(odd.native, 'ü hidden')); attrib('+r', join(odd.native, 'locked'))
      const items = Object.fromEntries((await listAll(s, folder(odd.remote))).map(i => [i.name, i.attributes]))
      expect(items['ü hidden']!.hidden).toBe(true)
      expect(items.visible!.hidden).toBeUndefined()
      expect(items.visible!.writable).toBeUndefined()
      expect(items.locked!.writable).toBe(false)
      expect(items.visible!.mode).toBeUndefined()
      await write(odd.remote + '/ü hidden', 'new')
      expect(readFileSync(join(odd.native, 'ü hidden'), 'utf8')).toBe('new')
      await expect(write(odd.remote + '/locked', 'new')).rejects.toMatchObject({ code: 'access-denied' })
      await s.features.delete!.run([folder(odd.remote)])
      expect(existsSync(odd.native)).toBe(false)
    })
    it('rejects names that Windows cannot store', async () => {
      for (const name of ['a:b', 'a?', 'nul', 'com1.txt', 'dot.', 'space ']) {
        await expect(write(at(name).remote, 'x')).rejects.toMatchObject({ code: 'invalid-filename' })
        await expect(s.features.mkdir!(folder(at(name).remote))).rejects.toMatchObject({ code: 'invalid-filename' })
      }
      expect(await names()).toEqual([])
    })
    it('keeps the mark of the web', async () => {
      await write(at('setup.exe').remote, 'x')
      writeFileSync(at('setup.exe').native + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3')
      await s.features.copy!.run(file(at('setup.exe').remote), file(at('copy.exe').remote))
      expect(readFileSync(at('copy.exe').native + ':Zone.Identifier', 'utf8')).toContain('ZoneId=3')
    })
    const share = `\\\\localhost\\${TMP[0]}$${TMP.slice(2)}`
    it.skipIf(!existsSync(share))('works on network shares', async () => {
      const path = `/localhost/${base[1]}$${base.slice(3)}`
      await write(path + '/f.txt', 'unc')
      expect(await names(path)).toEqual(['f.txt'])
      expect(readFileSync(at('f.txt').native, 'utf8')).toBe('unc')
      expect((await s.features.stat(folder(`/localhost/${base[1]}$`))).type).toBe('volume')
      expect(s.features.move!.supported(file(path + '/f.txt'), file(path + '/g.txt'))).toBe(true)
      await s.features.move!.run(file(path + '/f.txt'), file(path + '/g.txt'))
      expect(await names()).toEqual(['g.txt'])
    })
  })

  describe.skipIf(WINDOWS)('on UNIX', () => {
    it('has modes, owners and groups', async () => {
      const { attributes } = await write(at('f').remote, 'x', { mode: 0o640 })
      expect(attributes.mode).toBe(0o640)
      const { permissions } = s.features
      await permissions!.setOwner!(file(at('f').remote), attributes.owner!)
      await permissions!.setGroup!(file(at('f').remote), attributes.group!)
      expect(lstatSync(at('f').native)).toMatchObject({ uid: process.getuid!(), mode: 0o100640 })
      await expect(permissions!.setOwner!(file(at('f').remote), 'no such user')).rejects.toMatchObject({ code: 'invalid-argument' })
      expect((await s.features.mkdir!(folder(at('d').remote), { mode: 0o700 })).attributes.mode).toBe(0o700)
    })
    it('has a single root', async () => {
      expect(await s.features.stat(folder('/'))).toMatchObject({ path: '/', name: '/', type: 'directory' })
    })
  })
})
