import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Acl, CdnDistribution, PathRef } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { commonAcl, mergeAcl, mergeMetadata, recursiveMode } from '../../src/engine/info.ts'
import { file, folder, startEngine } from './support.ts'
import type { Harness, TestServer, Window } from './support.ts'

let h: Harness, s: TestServer, w: Window
beforeEach(async () => { h = await startEngine(); s = h.server() })
afterEach(() => h.dispose())
const mode = (path: string) => s.nodes.get(path)!.attributes.mode!.toString(8)
const user = (identifier: string, role = 'READ'): Acl['entries'][number] => ({ kind: 'user', identifier, role })

describe('merging', () => {
  it('keeps metadata that was not shown', () => {
    expect(mergeMetadata({ a: '1', b: '2', own: 'x' }, { a: '1', b: '2' }, { a: '1', c: '3' })).toEqual({ a: '1', own: 'x', c: '3' })
    expect(mergeMetadata({ a: 'differs' }, {}, {})).toEqual({ a: 'differs' })
    expect(mergeMetadata({ a: 'differs' }, {}, { a: 'now equal' })).toEqual({ a: 'now equal' })
  })
  it('keeps grants that were not shown', () => {
    const shown = commonAcl([{ entries: [user('x'), user('y')] }, { entries: [user('y'), user('z')] }])
    expect(shown).toEqual({ entries: [user('y')] })
    expect(mergeAcl({ entries: [user('x'), user('y')] }, shown, { entries: [user('new')] })).toEqual({ entries: [user('x'), user('new')] })
    expect(mergeAcl({ entries: [user('x'), user('y')] }, shown, { entries: [user('y', 'WRITE')] })).toEqual({ entries: [user('x'), user('y', 'WRITE')] })
  })
  it('does not make files executable', () => {
    expect(recursiveMode(0o644, 0o755).toString(8)).toBe('644')
    expect(recursiveMode(0o700, 0o755).toString(8)).toBe('755')
    expect(recursiveMode(0o755, 0o644).toString(8)).toBe('644')
    expect(recursiveMode(undefined, 0o755).toString(8)).toBe('644')
  })
})

describe('reading', () => {
  it('has fresh attributes, links and the checksum of a file', async () => {
    s.put('/a.txt', 'abc')
    s.adapt = f => ({ ...f, checksum: async () => ({ algorithm: 'md5', hash: '00' }) })
    w = await h.connect()
    expect(await w.call('info.read', w.id, [file('/a.txt')], 'general')).toMatchObject({ items: [{ path: '/a.txt', attributes: { size: 3 } }], checksum: { hash: '00' }, urls: [{ kind: 'provider' }] })
    expect(await w.call('info.read', w.id, [file('/a.txt')], 'acl')).toEqual({ items: [expect.objectContaining({ path: '/a.txt' })] })
  })

  it('tolerates parts that fail, but not a missing file', async () => {
    s.put('/b/a.txt')
    s.adapt = f => ({
      ...f, location: { options: () => [], get: async () => 'eu' },
      storageClass: { options: () => [{ id: 'S', label: 'S' }], get: async () => 'S', set: async () => {} },
      encryption: { options: async () => { throw new BackendError('access-denied') }, get: async () => undefined, set: async () => {} },
      versioning: { deletable: true, versions: async () => [], config: { get: async () => { throw new BackendError('access-denied') }, set: async () => {} } },
      logging: { get: async () => ({ enabled: false }), set: async () => {}, targets: async () => ['logs'] },
      transferAcceleration: { get: async () => { throw new BackendError('unsupported') }, set: async () => {} },
    })
    w = await h.connect()
    const { items: _, urls: _u, ...info } = await w.call('info.read', w.id, [file('/b/a.txt')], 's3')
    expect(info).toEqual({ location: 'eu', storageClass: { value: 'S', options: [{ id: 'S', label: 'S' }] }, logging: { value: { enabled: false }, targets: ['logs'] } })
    await expect(w.call('info.read', w.id, [file('/b/gone')], 's3')).rejects.toMatchObject({ code: 'not-found' })
  })

  it('tells when logging is a setting of the whole account', async () => {
    s.put('/b/a.txt')
    s.adapt = f => ({ ...f, logging: { account: true, get: async () => ({ enabled: true, target: '$logs' }), set: async () => {}, targets: async () => ['$logs'] } })
    w = await h.connect()
    expect((await w.call('info.read', w.id, [file('/b/a.txt')], 's3')).logging).toEqual({ value: { enabled: true, target: '$logs' }, targets: ['$logs'], account: true })
  })

  it('shows what several files have in common', async () => {
    s.put('/a'); s.put('/b')
    const sets: Record<string, Record<string, string>> = { '/a': { x: '1', y: '2' }, '/b': { x: '1', y: '3' } }
    s.adapt = f => ({
      ...f, metadata: { suggestions: ['Cache-Control'], get: async i => sets[i.path]!, set: async (i, m) => { sets[i.path] = m } },
      storageClass: { options: () => [{ id: 'S', label: 'S' }], get: async i => i.path, set: async () => {} },
    })
    w = await h.connect()
    const both = [file('/a'), file('/b')]
    expect((await w.call('info.read', w.id, both, 'metadata')).metadata).toEqual({ value: { x: '1' }, suggestions: ['Cache-Control'] })
    expect((await w.call('info.read', w.id, both, 's3')).storageClass).toEqual({ options: [{ id: 'S', label: 'S' }] })
    await w.call('info.setMetadata', w.id, both, { z: '9' })
    expect(sets).toEqual({ '/a': { y: '2', z: '9' }, '/b': { y: '3', z: '9' } })
    await w.call('info.setMetadata', w.id, [file('/a')], { only: 'this' })
    expect(sets['/a']).toEqual({ only: 'this' })
  })

  it('changes the metadata of the files in a bucket, which has none itself', async () => {
    s.put('/b/x'); s.put('/b/d/y')
    const sets: Record<string, Record<string, string>> = {}
    s.descriptor = { ...s.descriptor, volumesAtRoot: true }
    s.adapt = f => ({ ...f, stat: async (i, o) => ({ ...await f.stat(i, o), ...(i.path === '/b' && { type: 'volume' as const }) }), metadata: { get: async i => { if (i.type === 'volume') throw new BackendError('unsupported'); return sets[i.path] ?? {} }, set: async (i, m) => { if (i.type === 'volume') throw new BackendError('unsupported'); sets[i.path] = m } }, storageClass: { options: () => [], get: async () => undefined, set: async () => {} } })
    w = await h.connect()
    await w.call('info.setMetadata', w.id, [{ path: '/b', type: 'volume' }], { k: 'v' }, true)
    expect(sets).toMatchObject({ '/b/x': { k: 'v' }, '/b/d/y': { k: 'v' } })
    expect(await w.call('info.read', w.id, [{ path: '/b', type: 'volume' }], 's3')).not.toHaveProperty('storageClass')
  })

  it('lists and restores versions kept in .duckversions', async () => {
    await h.preferences.set('versioning.enable', 'true')
    s.put('/d/a.txt', 'now'); s.put('/d/.duckversions/a-20230906102017.762.txt', 'before')
    w = await h.connect()
    expect((await w.call('browser.state', w.id))!.capabilities).toMatchObject({ versions: true, revert: true })
    const { versions } = await w.call('info.read', w.id, [file('/d/a.txt')], 'versions')
    expect(versions).toMatchObject({ revert: true, delete: true, items: [{ name: 'a-20230906102017.762.txt' }] })
    await w.call('files.revert', w.id, versions!.items[0]!)
    expect(s.text('/d/a.txt')).toBe('before')
    expect(w.of('browser.reload').at(-1)!.directories).toEqual(['/d/.duckversions', '/d'])
  })

  it('announces versions as soon as they are switched on', async () => {
    w = await h.connect()
    await w.call('prefs.set', 'versioning.enable', 'true')
    await expect.poll(() => w.of('browser.state').at(-1)!.capabilities.versions).toBe(true)
  })
})

describe('changing permissions', () => {
  beforeEach(async () => {
    s.put('/d/a.txt'); s.put('/d/run.sh', '', { mode: 0o700 }); s.put('/d/sub/b.txt'); w = await h.connect()
  })
  it('applies to a folder and its contents without making files executable', async () => {
    await w.call('info.setPermissions', w.id, [folder('/d')], 0o775, { recursive: true })
    expect(['/d', '/d/sub', '/d/a.txt', '/d/run.sh', '/d/sub/b.txt'].map(mode)).toEqual(['775', '775', '664', '775', '664'])
  })
  it('changes only the bits that were touched', async () => {
    await w.call('info.setPermissions', w.id, [file('/d/a.txt'), file('/d/run.sh')], 0o020, { recursive: false, mask: 0o022 })
    expect(['/d/a.txt', '/d/run.sh', '/d/sub/b.txt'].map(mode)).toEqual(['664', '720', '644'])
  })
  it('locks a folder only after its contents', async () => {
    const order: string[] = []
    s.before = (op, path) => { if (op === 'chmod') order.push(path); if (op === 'list' && !(s.nodes.get(path)!.attributes.mode! & 0o400)) throw new BackendError('access-denied') }
    await w.call('info.setPermissions', w.id, [folder('/d')], 0o000, { recursive: true })
    expect(order.at(-1)).toBe('/d')
    expect(['/d', '/d/sub', '/d/sub/b.txt'].map(mode)).toEqual(['0', '0', '0'])
  })
  it('does not follow links', async () => {
    s.put('/outside.txt')
    s.nodes.set('/d/link', { type: 'symlink', data: Buffer.alloc(0), attributes: {}, target: '../outside.txt' })
    const changed: string[] = []
    s.before = (op, path) => { if (op === 'chmod') changed.push(path) }
    await w.call('info.setPermissions', w.id, [folder('/d')], 0o700, { recursive: true })
    expect(changed).not.toContain('/d/link')
    expect(changed).toHaveLength(4)
  })
  it('sets owner, group and time where possible', async () => {
    const calls: string[] = []
    s.adapt = f => ({ ...f, permissions: { ...f.permissions!, setOwner: async (i, o) => { calls.push(`${i.path} ${o}`) }, setGroup: async (i, g) => { calls.push(`${i.path} :${g}`) } } })
    await w.call('info.setOwner', w.id, [folder('/d/sub')], 'bob', undefined, true)
    await w.call('info.setOwner', w.id, [file('/d/a.txt')], undefined, 'staff')
    expect(calls).toEqual(['/d/sub bob', '/d/sub/b.txt bob', '/d/a.txt :staff'])
    await w.call('info.setTimestamp', w.id, [file('/d/a.txt')], 5000)
    expect(s.nodes.get('/d/a.txt')!.attributes.modified).toBe(5000)
    s.adapt = f => f
    await expect(w.call('info.setOwner', w.id, [file('/d/a.txt')], 'bob')).rejects.toMatchObject({ code: 'unsupported' })
  })
})

describe('object stores', () => {
  const volume: PathRef = { path: '/b', type: 'volume' }
  it('sets storage class, encryption and access lists for the files of a folder', async () => {
    s.put('/b/x'); s.put('/b/d/y')
    const calls: string[] = []
    const acls = new Map<string, Acl>([['/b/d', { entries: [user('a')] }], ['/b/d/y', { entries: [user('a'), user('own')] }]])
    s.adapt = f => ({
      ...f, storageClass: { options: () => [], get: async () => undefined, set: async (i, c) => { calls.push(`${i.path} ${c}`) } },
      encryption: { options: async () => [], get: async () => undefined, set: async (i, e) => { calls.push(`${i.path} ${e.algorithm}`) } },
      acl: { get: async i => acls.get(i.path)!, set: async (i, a) => { acls.set(i.path, a) }, roles: () => ['READ'], grantees: () => [{ kind: 'user', label: 'User' }] },
    })
    w = await h.connect()
    await w.call('info.setStorageClass', w.id, [folder('/b/d'), file('/b/x')], 'IA')
    await w.call('info.setEncryption', w.id, [file('/b/x')], { algorithm: 'AES256' })
    expect(calls.sort()).toEqual(['/b/d/y IA', '/b/x AES256', '/b/x IA'])
    expect((await w.call('info.read', w.id, [file('/b/d/y')], 'acl')).acl).toEqual({ value: { entries: [user('a'), user('own')] }, roles: ['READ'], grantees: [{ kind: 'user', label: 'User' }] })
    await w.call('info.setAcl', w.id, [folder('/b/d')], { entries: [user('new')] }, true)
    expect(Object.fromEntries(acls)).toEqual({ '/b/d': { entries: [user('new')] }, '/b/d/y': { entries: [user('own'), user('new')] } })
  })

  it('passes settings of volumes on', async () => {
    const calls: unknown[] = []
    const set = (name: string) => async (v: PathRef, value: unknown) => { calls.push([name, v.path, value]) }
    s.adapt = f => ({
      ...f, versioning: { deletable: true, versions: async () => [], config: { get: async () => ({ enabled: false }), set: set('versioning') } },
      lifecycle: { transitionClasses: [], get: async () => ({}), set: set('lifecycle') }, logging: { get: async () => ({ enabled: false }), set: set('logging') },
      transferAcceleration: { get: async () => false, set: set('acceleration') },
    })
    w = await h.connect()
    await w.call('info.setVersioning', w.id, volume, { enabled: true })
    await w.call('info.setLifecycle', w.id, volume, { expirationDays: 5 })
    await w.call('info.setLogging', w.id, volume, { enabled: true, target: 'logs' })
    await w.call('info.setTransferAcceleration', w.id, volume, true)
    expect(calls).toEqual([['versioning', '/b', { enabled: true }], ['lifecycle', '/b', { expirationDays: 5 }], ['logging', '/b', { enabled: true, target: 'logs' }], ['acceleration', '/b', true]])
    s.adapt = f => f
    await expect(w.call('info.setLogging', w.id, volume, { enabled: true })).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('reads and writes distributions of the volume', async () => {
    s.put('/b/d/x')
    const calls: string[] = []
    const d = (method: CdnDistribution['method']): CdnDistribution => ({ method, enabled: true, status: 'Deployed', cnames: [] })
    s.adapt = f => ({ ...f, cdn: {
      name: 'CDN', methods: () => ['download', 'streaming'], supports: { index: true, cname: true, logging: false, analytics: false },
      read: async (v, m) => { calls.push(`read ${v.path} ${m}`); return d(m) }, write: async (v, x) => { calls.push(`write ${v.path}`); return x }, purge: async (v, m, files) => { calls.push(`purge ${v.path} ${m} ${files[0]!.path}`) },
    } })
    w = await h.connect()
    expect((await w.call('info.read', w.id, [file('/b/d/x')], 'cdn')).cdn).toMatchObject({ name: 'CDN', methods: ['download', 'streaming'], distribution: d('download'), supports: { purge: true } })
    await w.call('info.readCdn', w.id, file('/b/d/x'), 'streaming')
    await w.call('info.setCdn', w.id, file('/b/d/x'), d('streaming'))
    await w.call('info.purgeCdn', w.id, [file('/b/d/x')], 'download')
    expect(calls).toEqual(['read /b download', 'read /b streaming', 'write /b', 'purge /b download /b/d/x'])
  })
})

describe('CloudFront for a web server', () => {
  it('asks for the AWS keys in the window and reports a dismissed question', async () => {
    s.put('/www/index.html'); s.descriptor = { ...s.descriptor, webUrlConfigurable: true }
    w = await h.connect({ defaultPath: '/www' })
    expect((await w.call('browser.state', w.id))!.capabilities.cdn).toBe(true)
    w.answer(() => null)
    await expect(w.call('info.read', w.id, [file('/www/index.html')], 'cdn')).rejects.toMatchObject({ code: 'login-canceled' })
    expect(w.prompts).toMatchObject([{ kind: 'login', browserId: w.id, host: { protocol: 's3' } }])
    expect(await w.call('browser.state', w.id)).toBeDefined()
  })
})
