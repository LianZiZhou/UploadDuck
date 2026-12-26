import { describe, expect, it } from 'vitest'
import { createCustomVersioning, isCustomVersion, originalName, versionName } from '../../../src/core/versioning/index.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { DEFAULTS } from '../../../src/shared/defaults.ts'
import type { PathRef, SessionFeatures } from '../../../src/core/contracts/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { memoryDescriptor, MemoryServer, MemorySession } from '../../support/memory.ts'

const file = (path: string): PathRef => ({ path, type: 'file' })
const versioning = (o: Record<string, string> = {}) => createCustomVersioning(() => layeredOptions({ 'versioning.enable': 'true', ...o }, DEFAULTS))
async function connect(server = new MemoryServer()) {
  const session = new MemorySession(server, testHost(memoryDescriptor), memoryDescriptor, createTestContext())
  await session.connect()
  return { server, session }
}
const stored = (server: MemoryServer) => [...server.nodes.keys()].filter(p => p.startsWith('/d/.duckversions/')).sort()
/** The same session without some features. */
function without(session: MemorySession, ...names: (keyof SessionFeatures)[]) {
  return new Proxy(session, { get: (t, k) => k === 'features' ? Object.fromEntries(Object.entries(t.features).filter(([n]) => !names.includes(n as keyof SessionFeatures))) : Reflect.get(t, k, t) })
}

describe('version names', () => {
  const date = new Date(Date.UTC(2023, 8, 6, 10, 20, 17, 762))
  it.each([
    ['filename.extension', 'filename-20230906102017.762.extension'],
    ['README', 'README-20230906102017.762'],
    ['.htaccess', '.htaccess-20230906102017.762'],
    ['a.tar.gz', 'a.tar-20230906102017.762.gz'],
    ['年度 报告-1.docx', '年度 报告-1-20230906102017.762.docx'],
  ])('%s <-> %s', (name, version) => {
    expect(versionName(name, date)).toBe(version)
    expect(originalName(version)).toBe(name)
  })
  it('recognises versions only inside the versions folder', () => {
    expect(isCustomVersion('/d/.duckversions/a-20230906102017.762.txt')).toBe(true)
    expect(isCustomVersion('/d/a-20230906102017.762.txt')).toBe(false)
    expect(isCustomVersion('/d/.duckversions/a.txt')).toBe(false)
  })
})

describe('custom versioning', () => {
  it('is limited to configured files on servers without native versions', async () => {
    const { session } = await connect()
    expect(versioning().enabled(session, file('/d/a.txt'))).toBe(true)
    expect(versioning({ 'versioning.enable': 'false' }).enabled(session, file('/d/a.txt'))).toBe(false)
    expect(versioning({ 'versioning.include.regex': '.*\\.html' }).enabled(session, file('/d/a.txt'))).toBe(false)
    expect(versioning({ 'versioning.include.regex': '.*\\.html' }).enabled(session, file('/d/a.html'))).toBe(true)
    expect(versioning().enabled(session, file('/d/.duckversions/a-20230906102017.762.txt'))).toBe(false)
    expect(versioning().enabled(session, { path: '/d', type: 'directory' })).toBe(false)
    expect(versioning().enabled(without(session, 'move', 'copy'), file('/d/a.txt'))).toBe(false)
  })

  it('keeps the newest versions, lists and restores them', async () => {
    const { server, session } = await connect()
    const v = versioning({ 'versioning.limit': '3' })
    server.put('/d/other.txt', 'x')
    for (let i = 1; i <= 5; i++) {
      server.put('/d/a.txt', `v${i}`)
      await v.save(session, file('/d/a.txt'))
      await new Promise(r => setTimeout(r, 3))
    }
    server.put('/d/a.txt', 'v6')
    server.put('/d/.duckversions/a-b-20230906102017.762.txt', 'version of a-b.txt')
    const versions = await v.list(session, file('/d/a.txt'))
    expect(versions.map(i => server.text(i.path))).toEqual(['v5', 'v4', 'v3'])
    expect(versions.every(i => i.attributes.previousVersion)).toBe(true)

    await v.revert(session, versions[2]!)
    expect(server.text('/d/a.txt')).toBe('v3')
    expect((await v.list(session, file('/d/a.txt'))).map(i => server.text(i.path))).toEqual(['v6', 'v5', 'v4'])
    expect(server.text('/d/other.txt')).toBe('x')
  })

  it('restores a deleted file', async () => {
    const { server, session } = await connect()
    server.put('/d/a.txt', 'old')
    await versioning().save(session, file('/d/a.txt'))
    expect(server.nodes.has('/d/a.txt')).toBe(false)
    await versioning().revert(session, (await versioning().list(session, file('/d/a.txt')))[0]!)
    expect(server.text('/d/a.txt')).toBe('old')
    expect(stored(server)).toEqual([])
  })

  it('copies and deletes when the server cannot move', async () => {
    const { server, session } = await connect()
    server.put('/d/a.txt', 'old')
    await versioning().save(without(session, 'move'), file('/d/a.txt'))
    expect(server.nodes.has('/d/a.txt')).toBe(false)
    expect(stored(server).map(p => server.text(p))).toEqual(['old'])
  })

  it('has no versions without a versions folder and reports other failures', async () => {
    const { server, session } = await connect()
    server.put('/d/a.txt', 'x')
    expect(await versioning().list(session, file('/d/a.txt'))).toEqual([])
    server.before = op => { if (op === 'list') throw new BackendError('access-denied') }
    await expect(versioning().list(session, file('/d/a.txt'))).rejects.toMatchObject({ code: 'access-denied' })
    await expect(versioning().revert(session, file('/d/a.txt'))).rejects.toMatchObject({ code: 'invalid-argument' })
  })

  it('leaves the file in place when it cannot be moved away', async () => {
    const { server, session } = await connect()
    server.put('/d/a.txt', 'x')
    server.before = op => { if (op === 'move' || op === 'mkdir') throw new BackendError('access-denied') }
    await expect(versioning().save(session, file('/d/a.txt'))).rejects.toMatchObject({ code: 'access-denied' })
    expect(server.text('/d/a.txt')).toBe('x')
  })
})

describe('failures', () => {
  const failing = (operation: string, code: 'connection-lost' | 'access-denied' | 'not-found', when: (path: string) => boolean = () => true) => (op: string, path: string) => { if (op === operation && when(path)) throw new BackendError(code) }

  it('to delete old versions do not stop a new one from being saved', async () => {
    const { server, session } = await connect()
    const v = versioning({ 'versioning.limit': '1' })
    server.put('/d/.duckversions/a-20230906102017.762.txt', 'v1'); server.put('/d/a.txt', 'v2')
    server.before = failing('delete', 'access-denied')
    await v.save(session, file('/d/a.txt'))
    expect(stored(server).map(p => server.text(p))).toEqual(['v1', 'v2'])
  })

  it('to restore a version leave the current file at its place', async () => {
    const { server, session } = await connect()
    server.put('/d/.duckversions/a-20230906102017.762.txt', 'old'); server.put('/d/a.txt', 'current')
    const [version] = await versioning().list(session, file('/d/a.txt'))
    server.before = failing('move', 'access-denied', p => p === version!.path)
    await expect(versioning().revert(session, version!)).rejects.toMatchObject({ code: 'access-denied' })
    expect(server.text('/d/a.txt')).toBe('current')
  })

  it('to save the current file never let a version overwrite it', async () => {
    const { server, session } = await connect()
    server.put('/d/.duckversions/a-20230906102017.762.txt', 'old'); server.put('/d/a.txt', 'current')
    const [version] = await versioning().list(session, file('/d/a.txt'))
    server.before = failing('move', 'not-found', p => p === '/d/a.txt')
    await expect(versioning().revert(session, version!)).rejects.toBeInstanceOf(BackendError)
    expect(server.text('/d/a.txt')).toBe('current')
  })

  it('do not touch the current file when the version is gone', async () => {
    const { server, session } = await connect()
    server.put('/d/a.txt', 'current'); server.dir('/d/.duckversions')
    await expect(versioning().revert(session, file('/d/.duckversions/a-20230906102017.762.txt'))).rejects.toMatchObject({ code: 'not-found' })
    expect([server.text('/d/a.txt'), stored(server)]).toEqual(['current', []])
  })
})

it('leaves links alone, because the new content is written to the file they lead to', async () => {
  const { server, session } = await connect()
  server.put('/d/target.txt', 'x')
  server.nodes.set('/d/a.txt', { type: 'symlink', data: Buffer.alloc(0), attributes: {}, target: 'target.txt' })
  expect(versioning().enabled(session, { path: '/d/a.txt', type: 'symlink' })).toBe(false)
  await versioning().save(session, file('/d/a.txt'))
  expect(server.nodes.get('/d/a.txt')?.type).toBe('symlink')
  expect(stored(server)).toEqual([])
})
