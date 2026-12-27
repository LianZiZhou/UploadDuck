import { execFileSync } from 'node:child_process'
import { chmodSync, closeSync, constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Session } from '../../../src/core/contracts/index.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/local/index.ts'
import { fromNativePath } from '../../../src/protocols/local/paths.ts'
import { replaceContents } from '../../../src/protocols/local/replace.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'

const WINDOWS = process.platform === 'win32'
const TMP = resolve('.tmp/local')
const descriptor = protocol.descriptors[0]!

/** Nothing on the disk of the user may get lost, whatever goes wrong. */
describe('safety of local files', () => {
  let s: Session
  let root: string
  let dir: string
  let base: string
  let count = 0
  const at = (name: string) => ({ native: join(dir, name), remote: `${base}/${name}` })
  const make = (name: string, data?: string | Buffer) => { if (data === undefined) mkdirSync(at(name).native); else writeFileSync(at(name).native, data) }
  const text = (name: string) => readFileSync(at(name).native, 'utf8')
  const names = (name = '.') => readdirSync(at(name).native).sort()
  const write = (name: string, data: string | Buffer, options = {}) => s.features.write!(file(at(name).remote), bufferStream(data), { size: Buffer.byteLength(data), ...options })
  /** Sends the chunks and then fails, or falls silent without an end. */
  const source = (chunks: Buffer[], end: 'fail' | 'hang') => {
    if (end === 'fail') return Readable.from((async function* () { yield* chunks; throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })(), { objectMode: false })
    const silent = new Readable({ read() { /* nothing more comes */ } })
    for (const chunk of chunks) silent.push(chunk)
    return silent
  }

  beforeAll(async () => {
    mkdirSync(TMP, { recursive: true })
    root = mkdtempSync(join(TMP, 'safety-'))
    s = protocol.createSession(testHost(descriptor), descriptor, createTestContext())
    await s.connect()
  })
  beforeEach(() => { dir = join(root, String(count++)); mkdirSync(dir); base = fromNativePath(dir) })
  afterAll(async () => { await s.close(); rmSync(root, { recursive: true, force: true }) })

  describe('replacing a file by an upload', () => {
    const OLD = 'old content '.repeat(1000)
    beforeEach(() => { make('f', OLD) })

    it('keeps the old content when the upload fails', async () => {
      await expect(s.features.write!(file(at('f').remote), source([], 'fail'), { size: 9 })).rejects.toMatchObject({ code: 'connection-lost' })
      expect(text('f')).toBe(OLD)
      await expect(s.features.write!(file(at('f').remote), source([Buffer.alloc(3_000_000)], 'fail'), { size: 9_000_000 })).rejects.toMatchObject({ code: 'connection-lost' })
      expect(text('f')).toBe(OLD)
      expect(names()).toEqual(['f'])
    })
    it('keeps the old content when the upload is canceled', async () => {
      const signal = AbortSignal.timeout(200)
      await expect(s.features.write!(file(at('f').remote), source([Buffer.alloc(3_000_000)], 'hang'), { size: 9_000_000, signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(text('f')).toBe(OLD)
      expect(names()).toEqual(['f'])
    })
    it('keeps the old content when the new one is wrong', async () => {
      await expect(write('f', 'short', { size: 10 })).rejects.toMatchObject({ code: 'interoperability' })
      await expect(write('f', 'abc', { checksum: { algorithm: 'md5', hash: '0'.repeat(32) } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      expect(text('f')).toBe(OLD)
      expect(names()).toEqual(['f'])
    })
    it('replaces it with shorter and with longer content', async () => {
      const long = Buffer.alloc(5_000_000, 'long')
      for (const data of ['short', long, '', 'x', long]) {
        expect((await write('f', data, { exists: true })).attributes.size).toBe(Buffer.byteLength(data))
        expect(readFileSync(at('f').native).equals(Buffer.from(data))).toBe(true)
      }
      expect(names()).toEqual(['f'])
    })
    it('can read the file it replaces', async () => {
      const big = Buffer.alloc(3_000_000, 'big')
      writeFileSync(at('f').native, big)
      await s.features.write!(file(at('f').remote), await s.features.read(file(at('f').remote)), { size: big.length, exists: true })
      expect(readFileSync(at('f').native).equals(big)).toBe(true)
    })
    it('keeps hard links and the creation date', async () => {
      linkSync(at('f').native, at('other').native)
      const { birthtimeMs } = statSync(at('f').native)
      await write('f', 'new', { exists: true })
      expect(text('other')).toBe('new')
      expect(statSync(at('f').native).birthtimeMs).toBe(birthtimeMs)
    })
    it('does not leave wrong data behind that a resumed upload would take for complete', async () => {
      await expect(write('new', 'abc', { checksum: { algorithm: 'md5', hash: '0'.repeat(32) } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      expect(existsSync(at('new').native) ? text('new') : '').toBe('')
    })
  })
  describe('when the disk fails while the new contents take the place of the old ones', () => {
    /** Lets writing to the file fail where `broken` says so. */
    const replaceWith = async (data: Buffer, broken: (position: number) => boolean) => {
      const handle = await openFile(at('f').native, 'r+')
      const failing = new Proxy(handle, {
        get(target, key) {
          if (key === 'write') return async (chunk: Buffer, offset: number, length: number, position: number) => { if (broken(position)) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); return target.write(chunk, offset, length, position) }
          const value = Reflect.get(target, key) as unknown
          return typeof value === 'function' ? value.bind(target) as unknown : value
        },
      })
      try { await replaceContents(failing, at('f').native, async file => { await file.write(data) }) } finally { await handle.close() }
    }
    it('leaves the old ones alone when there is no space for more', async () => {
      make('f', 'old')
      await expect(replaceWith(Buffer.alloc(100, 'n'), position => position >= 3)).rejects.toMatchObject({ code: 'ENOSPC' })
      expect(text('f')).toBe('old')
      expect(names()).toEqual(['f'])
    })
    it('keeps the new ones in the temporary file and names it', async () => {
      make('f', 'old')
      const failure = await replaceWith(Buffer.from('new contents'), position => position < 3).catch((e: unknown) => e as Error)
      const kept = names().find(n => n !== 'f')!
      expect(text(kept)).toBe('new contents')
      expect(failure).toMatchObject({ name: 'BackendError', code: 'local-io', message: expect.stringContaining(kept) })
    })
  })
  it('keeps the end of a file until data to append arrives', async () => {
    make('f', '0123456789')
    await expect(s.features.write!(file(at('f').remote), source([], 'fail'), { size: 5, append: true, offset: 5, exists: true })).rejects.toMatchObject({ code: 'connection-lost' })
    expect(text('f')).toBe('0123456789')
    // The rest must not follow the data that arrived, or the next attempt would continue behind it.
    await expect(s.features.write!(file(at('f').remote), source([Buffer.from('ab')], 'fail'), { size: 5, append: true, offset: 5, exists: true })).rejects.toMatchObject({ code: 'connection-lost' })
    expect(text('f')).toBe('01234ab')
  })

  describe('one file with two paths', () => {
    beforeEach(() => { make('real'); make('real/f', 'only copy'); make('real/sub'); make('real/sub/g', 'g'); symlinkSync(at('real').native, at('alias').native, 'junction') })

    it.each(['f', 'sub'])('survives moving %s onto itself', async name => {
      const type = name === 'f' ? 'file' : 'directory'
      await s.features.move!.run({ path: at(`real/${name}`).remote, type }, { path: at(`alias/${name}`).remote, type }, { overwrite: true }).catch(() => undefined)
      expect(names('real')).toEqual(['f', 'sub'])
      expect(text('real/f')).toBe('only copy')
      expect(names('real/sub')).toEqual(['g'])
    })
    it('is renamed when only the case differs', async () => {
      await s.features.move!.run(file(at('real/f').remote), file(at('alias/F').remote), { overwrite: true })
      expect(names('real')).toEqual(['F', 'sub'])
    })
    it('is not copied into itself', async () => {
      for (const target of ['alias/copy', 'alias/sub/copy']) {
        await expect(s.features.copy!.run(folder(at('real').remote), folder(at(target).remote))).rejects.toMatchObject({ code: 'invalid-argument' })
        await expect(s.features.move!.run(folder(at('real').remote), folder(at(target).remote))).rejects.toMatchObject({ code: 'invalid-argument' })
      }
      if (WINDOWS) await expect(s.features.copy!.run(folder(at('real').remote), folder(at('REAL/copy').remote))).rejects.toMatchObject({ code: 'invalid-argument' })
      expect(names('real')).toEqual(['f', 'sub'])
    })
  })

  describe('replacing by a copy', () => {
    it('keeps the target when the source cannot be read', async () => {
      make('src'); make('src/f', 'new'); make('dst'); make('dst/f', 'old')
      const lock = lockFile(at('src/f').native)
      try {
        await expect(s.features.copy!.run(folder(at('src').remote), folder(at('dst').remote), { overwrite: true })).rejects.toMatchObject({ name: 'BackendError' })
      } finally { lock() }
      expect(text('dst/f')).toBe('old')
      expect(names('dst')).toEqual(['f'])
    })
    it('keeps the target when copying a large file is canceled', async () => {
      make('large', 'x'); truncateSync(at('large').native, 300 * 1024 * 1024); make('target', 'old')
      const controller = new AbortController()
      const canceled = s.features.copy!.run(file(at('large').remote), file(at('target').remote), { overwrite: true, signal: controller.signal })
      canceled.catch(() => undefined)
      while (names().length < 3 && statSync(at('target').native).size === 3) await new Promise(r => setImmediate(r))
      controller.abort()
      await expect(canceled).rejects.toMatchObject({ code: 'canceled' })
      expect(text('target')).toBe('old')
      expect(names()).toEqual(['large', 'target'])
    })
    it('replaces links without touching what they lead to', async () => {
      make('keep'); make('keep/f', 'x'); make('src', 'file'); symlinkSync(at('keep').native, at('link').native, 'junction')
      await s.features.copy!.run(file(at('src').remote), file(at('link').remote), { overwrite: true })
      expect(text('link')).toBe('file')
      expect(names('keep')).toEqual(['f'])
      expect(names()).toEqual(['keep', 'link', 'src'])
    })
    it('replaces a folder by a file only when the file is there', async () => {
      make('folder'); make('folder/f', 'x')
      await expect(s.features.copy!.run(file(at('missing').remote), file(at('folder').remote), { overwrite: true })).rejects.toMatchObject({ code: 'not-found' })
      expect(names('folder')).toEqual(['f'])
      make('src', 'file')
      await s.features.copy!.run(file(at('src').remote), file(at('folder').remote), { overwrite: true })
      expect(text('folder')).toBe('file')
    })
    it('keeps the dates of folders', async () => {
      make('src'); make('src/f', 'x'); utimesSync(at('src').native, 1e9, 1e9)
      await s.features.copy!.run(folder(at('src').remote), folder(at('dst').remote))
      expect(statSync(at('dst').native).mtimeMs).toBe(1e12)
    })
  })

  describe('deleting', () => {
    it('does not remove a folder that took the place of the selected file or link', async () => {
      make('was-file'); make('was-file/f', 'x')
      for (const type of ['file', 'symlink'] as const) {
        await expect(s.features.delete!.run([{ path: at('was-file').remote, type }])).rejects.toMatchObject({ code: 'conflict' })
      }
      expect(names('was-file')).toEqual(['f'])
    })
    it('names the file that could not be deleted', async () => {
      make('d'); make('d/open', 'x')
      const lock = lockFile(at('d/open').native)
      try {
        const failure = await s.features.delete!.run([folder(at('d').remote)]).catch((e: unknown) => e)
        if (WINDOWS) expect(failure).toMatchObject({ name: 'BackendError', path: at('d/open').remote })
      } finally { lock() }
    })
  })

  it.runIf(WINDOWS)('does not follow a drive that is mounted in a folder', async () => {
    const drive = dir.slice(0, 3)
    const volume = execFileSync('mountvol', [drive, '/L'], { encoding: 'utf8' }).trim()
    make('precious'); make('precious/data', 'x'); make('d'); make('d/f', 'x')
    // Has the form of a mount point, but leads to a folder of this test only.
    symlinkSync(volume + at('precious').native.slice(3), at('d/mount').native, 'junction')
    expect(lstatSync(at('d/mount').native).isDirectory()).toBe(true)
    await s.features.delete!.run([folder(at('d').remote)])
    expect(names()).toEqual(['precious'])
    expect(names('precious')).toEqual(['data'])
  })

  it.runIf(WINDOWS)('keeps attributes, permissions and alternate data streams of replaced files', async () => {
    make('f', 'old'); writeFileSync(at('f').native + ':notes', 'mine')
    execFileSync('attrib', ['+h', at('f').native])
    execFileSync('icacls', [at('f').native, '/deny', '*S-1-5-32-546:(R)'])
    await write('f', Buffer.alloc(3_000_000), { exists: true })
    expect(statSync(at('f').native).size).toBe(3_000_000)
    expect(readFileSync(at('f').native + ':notes', 'utf8')).toBe('mine')
    expect((await listAll(s, folder(base)))[0]!.attributes.hidden).toBe(true)
    expect(execFileSync('icacls', [at('f').native], { encoding: 'latin1' })).toMatch(/\(DENY\)|\(N\)/)
  })
  it.runIf(WINDOWS)('shows files with invalid names instead of hiding them', async () => {
    const script = '[IO.File]::WriteAllText((Join-Path $env:UD_DIR ("odd" + [char]0xD800)), "x")'
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, UD_DIR: dir } })
    expect(await listAll(s, folder(base))).toMatchObject([{ name: expect.stringMatching(/^odd\ufffd+$/), type: 'file', attributes: { readable: false } }])
    execFileSync('cmd', ['/c', 'del', '/q', join(dir, 'odd*')])
  })
  it.runIf(WINDOWS)('copies alternate data streams of large files', async () => {
    make('large', 'x'); truncateSync(at('large').native, 100 * 1024 * 1024)
    writeFileSync(at('large').native + ':notes', 'mine')
    await s.features.copy!.run(file(at('large').remote), file(at('copy %PATH% & !x!').remote))
    expect(readFileSync(at('copy %PATH% & !x!').native + ':notes', 'utf8')).toBe('mine')
    expect(statSync(at('copy %PATH% & !x!').native).size).toBe(100 * 1024 * 1024)
  })

  describe.skipIf(WINDOWS)('on UNIX', () => {
    it('keeps mode bits of replaced files and copied folders', async () => {
      make('f', 'old'); chmodSync(at('f').native, 0o640)
      await write('f', 'new', { exists: true })
      expect(statSync(at('f').native).mode & 0o777).toBe(0o640)
      make('private'); make('private/f', 'x'); chmodSync(at('private').native, 0o500)
      await s.features.copy!.run(folder(at('private').remote), folder(at('copy').remote))
      expect(statSync(at('copy').native).mode & 0o777).toBe(0o500)
      expect(names('copy')).toEqual(['f'])
      for (const n of ['private', 'copy']) chmodSync(at(n).native, 0o700)
    })
    it('writes files in folders that do not allow new ones', async () => {
      if (process.getuid!() === 0) return
      make('d'); make('d/f', 'old'); chmodSync(at('d').native, 0o500)
      try {
        await expect(s.features.write!(file(at('d/f').remote), source([], 'fail'), { size: 3 })).rejects.toMatchObject({ code: 'connection-lost' })
        expect(text('d/f')).toBe('old')
        await write('d/f', 'new', { exists: true })
        expect(text('d/f')).toBe('new')
      } finally { chmodSync(at('d').native, 0o700) }
    })
  })
})

/** Lets reading and, on Windows, deleting fail until the returned function is called. */
function lockFile(path: string): () => void {
  if (!WINDOWS) { chmodSync(path, 0); return () => { if (existsSync(path)) chmodSync(path, 0o600) } }
  const EXCLUSIVE = 0x10000000 // UV_FS_O_EXLOCK: nobody else may open the file
  const lock = openSync(path, constants.O_RDWR | EXCLUSIVE)
  return () => closeSync(lock)
}
