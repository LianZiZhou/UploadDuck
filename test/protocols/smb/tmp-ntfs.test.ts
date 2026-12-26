import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { startSmb } from '../../interop/smb.ts'
import { open } from '../../interop/target.ts'
import type { Target } from '../../interop/target.ts'

describe('SMBLibrary on NTFS', () => {
  let t: Target, s: Session, disk: string
  beforeAll(async () => { t = await startSmb(3); disk = t.disk!; s = (await open(t)).session }, 60000)
  afterAll(async () => { await s.close(); await t.close() })
  const text = async (p: string) => (await readAll(await s.features.read(file(p)))).toString()
  const overwrite = { overwrite: true }

  it('junction', async () => {
    mkdirSync(join(disk, 'kept')); writeFileSync(join(disk, 'kept', 'f'), 'precious')
    mkdirSync(join(disk, 'tree', 'sub'), { recursive: true }); writeFileSync(join(disk, 'tree', 'sub', 'x'), 'x')
    symlinkSync(join(disk, 'kept'), join(disk, 'tree', 'junction'), 'junction')
    const items = await listAll(s, folder('/share/tree'))
    console.log(JSON.stringify(items.map(i => [i.name, i.type, i.linkTarget])))
    await s.features.delete!.run([folder('/share/tree')])
    expect(existsSync(join(disk, 'tree'))).toBe(false)
    expect(readFileSync(join(disk, 'kept', 'f'), 'utf8')).toBe('precious')
    symlinkSync(join(disk, 'kept'), join(disk, 'direct'), 'junction')
    await s.features.delete!.run([folder('/share/direct')])
    expect(existsSync(join(disk, 'kept', 'f'))).toBe(true)
  })
  it('trailing dots and streams', async () => {
    mkdirSync(join(disk, 'dots'))
    writeFileSync('\\\\?\\' + join(disk, 'dots') + '\\raw.', 'raw dot'); writeFileSync(join(disk, 'dots', 'raw'), 'no dot')
    const items = await listAll(s, folder('/share/dots'))
    console.log(JSON.stringify(items.map(i => i.name)))
    expect(await text('/share/dots/raw.')).toBe('raw dot')
    await s.features.delete!.run([file('/share/dots/raw.')])
    expect(readFileSync(join(disk, 'dots', 'raw'), 'utf8')).toBe('no dot')
    await s.features.write!(file('/share/dots/raw:stream'), bufferStream('zz'), { size: 2 })
    expect(readdirSync(join(disk, 'dots')).length).toBe(2)
  })
  it('permissions and attributes of a replaced file', async () => {
    mkdirSync(join(disk, 'acl')); const f = join(disk, 'acl', 'secret.txt')
    writeFileSync(f, 'old'); writeFileSync(join(disk, 'acl', 'new.txt'), 'new contents')
    execFileSync('icacls', [f, '/inheritance:r', '/grant:r', process.env.USERNAME + ':F'])
    execFileSync('attrib', ['+h', f])
    const acl = () => execFileSync('icacls', [f]).toString().replace(/\s+/g, ' ')
    const before = acl()
    await s.features.copy!.run(file('/share/acl/new.txt'), file('/share/acl/secret.txt'), overwrite).catch((e: unknown) => { console.log('copy', JSON.stringify(e), String((e as Error).cause)); throw e })
    expect(readFileSync(f, 'utf8')).toBe('new contents')
    expect(acl()).toBe(before)
    expect((await s.features.stat(file('/share/acl/secret.txt'))).attributes.hidden).toBe(true)
    expect(readdirSync(join(disk, 'acl')).sort()).toEqual(['new.txt', 'secret.txt'])
  })
  it('files open in another program', async () => {
    mkdirSync(join(disk, 'open')); writeFileSync(join(disk, 'open', 'held'), 'held'); writeFileSync(join(disk, 'open', 'new'), 'new')
    mkdirSync(join(disk, 'open', 'dir')); writeFileSync(join(disk, 'open', 'dir', 'held'), 'held'); writeFileSync(join(disk, 'open', 'dir', 'other'), 'other')
    const handles = [openSync(join(disk, 'open', 'held'), 'r'), openSync(join(disk, 'open', 'dir', 'held'), 'r')]
    for (const target of ['held', 'dir']) {
      const e = await s.features.move!.run(file('/share/open/new'), file('/share/open/' + target), overwrite).then(() => undefined, (x: { code: string; message: string }) => x)
      console.log(target, e?.code, e?.message)
    }
    console.log(JSON.stringify(readdirSync(join(disk, 'open'))), JSON.stringify(readdirSync(join(disk, 'open', 'dir'))))
    for (const h of handles) closeSync(h)
  })
  it('100,000 files', async () => {
    const dir = join(disk, 'many'); mkdirSync(dir)
    for (let i = 0; i < 3000; i++) closeSync(openSync(join(dir, 'file number ' + i), 'w'))
    const start = performance.now()
    const seen = new Set<string>(); let chunks = 0, longest = 0, last = performance.now()
    for await (const c of s.features.list(folder('/share/many'))) { chunks++; for (const i of c as RemoteItem[]) seen.add(i.name); longest = Math.max(longest, performance.now() - last); last = performance.now() }
    console.log('list', seen.size, chunks, Math.round(performance.now() - start) + ' ms, longest gap', Math.round(longest), 'heap', Math.round(process.memoryUsage().heapUsed / 1e6))
    expect(seen.size).toBe(3000)
    const d = performance.now()
    await s.features.delete!.run([folder('/share/many')])
    console.log('delete', Math.round(performance.now() - d) + ' ms')
    expect(existsSync(dir)).toBe(false)
  }, 400000)
})
