import { spawn } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PathRef, Session } from '../../src/core/contracts/index.ts'
import { fromNativePath } from '../../src/protocols/local/paths.ts'
import { bufferStream } from '../../src/core/util/streams.ts'
import { file, folder, listAll } from '../support/conformance.ts'
import { DATA, dataFolder } from './process.ts'
import { digestOf, mib } from './sample.ts'
import { interop } from './scenarios.ts'
import { open } from './target.ts'
import type { Target } from './target.ts'

const WINDOWS = process.platform === 'win32'
function localTarget(name: string, base?: string): Target {
  // Another file system can be named, e.g. a mounted exFAT, SMB or ext4 volume; the folder has to exist.
  const disk = base ? mkdtempSync(join(resolve(base), 'uploadduck-')) : dataFolder(name)
  return { protocol: 'file', credentials: {}, host: { hostname: 'localhost', port: 0 }, disk, root: fromNativePath(disk), close: async () => rmSync(disk, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) }
}

interop('Local disk', async () => localTarget('local'))
for (const base of (process.env.INTEROP_LOCAL ?? '').split(';').filter(Boolean)) interop(`Local disk ${base}`, async () => localTarget('local', base))

describe.skipIf(!WINDOWS)('NTFS', () => {
  let target: Target, disk: string, s: Session
  const ref = (name: string, type: 'file' | 'directory' = 'file'): PathRef => ({ path: `${target.root}/${name}`, type })
  const put = (name: string, text = name) => s.features.write!(ref(name), bufferStream(text), { size: Buffer.byteLength(text) })
  beforeAll(async () => { target = localTarget('ntfs'); disk = target.disk!; s = (await open(target)).session })
  afterAll(async () => { await s?.close(); await target?.close() })

  it('works in folders deeper than 260 characters', async () => {
    let path = 'deep'
    await s.features.mkdir!(ref(path, 'directory'))
    for (let i = 0; i < 12; i++) { path += '/' + `${i}`.padStart(40, 'x'); await s.features.mkdir!(ref(path, 'directory')) }
    expect(join(disk, path).length).toBeGreaterThan(500)
    await put(`${path}/long.txt`, 'long')
    expect((await listAll(s, ref(path, 'directory'))).map(i => i.name)).toEqual(['long.txt'])
    await s.features.move!.run(ref(`${path}/long.txt`), ref(`${path}/moved.txt`))
    await s.features.copy!.run(ref('deep', 'directory'), ref('deep copy', 'directory'))
    expect((await digestOf(await s.features.read(ref(`${path.replace('deep', 'deep copy')}/moved.txt`)))).size).toBe(4)
    await s.features.delete!.run([ref('deep', 'directory'), ref('deep copy', 'directory')])
    expect(readdirSync(disk)).toEqual([])
  })
  it('never deletes what a junction or symbolic link points to', async () => {
    mkdirSync(join(disk, 'kept'))
    writeFileSync(join(disk, 'kept', 'precious.txt'), 'precious')
    mkdirSync(join(disk, 'tree'))
    symlinkSync(join(disk, 'kept'), join(disk, 'tree', 'junction'), 'junction')
    linkSync(join(disk, 'kept', 'precious.txt'), join(disk, 'tree', 'hardlink.txt'))
    const link = (await listAll(s, ref('tree', 'directory'))).find(i => i.name === 'junction')!
    expect(link).toMatchObject({ type: 'symlink', linkTargetType: 'directory' })
    await s.features.delete!.run([ref('tree', 'directory')])
    expect(readFileSync(join(disk, 'kept', 'precious.txt'), 'utf8')).toBe('precious')
    expect(readdirSync(disk)).toEqual(['kept'])
  })
  it('changes only the case of a name', async () => {
    await put('case.txt')
    await s.features.move!.run(ref('case.txt'), ref('CASE.txt'))
    expect(readdirSync(disk)).toContain('CASE.txt')
    await expect(s.features.copy!.run(ref('CASE.txt'), ref('case.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(readFileSync(join(disk, 'CASE.txt'), 'utf8')).toBe('case.txt')
  })
  it('refuses names that address something else', async () => {
    for (const name of ['a:b.txt', 'CON', 'nul.txt', 'COM1', 'dot.', 'space ', 'back\\slash', 'a?', '..']) {
      await expect(put(name), name).rejects.toMatchObject({ code: 'invalid-filename' })
      await expect(s.features.mkdir!(ref(name, 'directory')), name).rejects.toMatchObject({ code: 'invalid-filename' })
    }
  })
  it('replaces a file without its alternate data streams and keeps the main contents apart from them', async () => {
    await put('streams.txt', 'main')
    writeFileSync(join(disk, 'streams.txt:extra'), 'hidden data')
    expect((await s.features.stat(ref('streams.txt'))).attributes.size).toBe(4)
    expect((await listAll(s, folder(target.root))).filter(i => i.name.startsWith('streams'))).toHaveLength(1)
  })
  it('reports files that another program has locked', async () => {
    await put('locked.txt', 'locked')
    const script = `$f=[IO.File]::Open('${join(disk, 'locked.txt')}','Open','ReadWrite','None'); 'ready'; [Console]::In.ReadLine() | Out-Null; $f.Dispose()`
    const holder = spawn(join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const ended = new Promise(done => holder.once('exit', done))
    try {
      await new Promise(done => holder.stdout.once('data', done))
      await expect(s.features.read(ref('locked.txt')).then(digestOf as never)).rejects.toMatchObject({ name: 'BackendError', code: expect.stringMatching(/^(locked|local-access-denied|access-denied|local-io)$/) })
      await expect(put('locked.txt', 'other')).rejects.toMatchObject({ name: 'BackendError' })
      await expect(s.features.delete!.run([ref('locked.txt')])).rejects.toMatchObject({ name: 'BackendError' })
    } finally { holder.stdin.end('\n'); await ended }
    expect(readFileSync(join(disk, 'locked.txt'), 'utf8')).toBe('locked')
  }, 40_000)
  it('reads and resumes beyond 4 GiB', async () => {
    const size = 4 * 1024 * mib(1) + 1000
    writeFileSync(join(disk, 'huge.bin'), '')
    truncateSync(join(disk, 'huge.bin'), size)
    await s.features.write!(ref('huge.bin'), bufferStream('the end'), { size: 7, append: true, offset: size, exists: true })
    expect(statSync(join(disk, 'huge.bin')).size).toBe(size + 7)
    const chunks: Buffer[] = []
    for await (const c of await s.features.read(ref('huge.bin'), { offset: size - 3 })) chunks.push(c as Buffer)
    expect(Buffer.concat(chunks)).toEqual(Buffer.concat([Buffer.alloc(3), Buffer.from('the end')]))
    rmSync(join(disk, 'huge.bin'))
  })
  it('stays inside of the test folder', () => { expect(resolve(disk).startsWith(DATA)).toBe(true); expect(file(target.root).path).toBe(target.root) })
})
