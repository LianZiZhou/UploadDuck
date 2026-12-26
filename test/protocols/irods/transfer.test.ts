import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { interruptedUploads } from '../../../src/protocols/irods/interrupted.ts'
import { put as putLocal } from '../../core/transfer/support.ts'
import { file, folder } from '../../support/conformance.ts'
import type { MockIrods } from './mock/server.ts'
import { queueFor } from './queue.ts'
import { HOME, put, reconnect, start } from './support.ts'

/** Breaks the connection that carries the seventh block once everything behind it has arrived. */
function breakBlock(server: MockIrods, size: number): () => number {
  let broken = 0, writes = 0
  server.before = async (api, input) => {
    if (api !== 'DATA_OBJ_WRITE' || ++writes !== 7) return
    const peer = [...server.peers].find(p => p.descriptors.get(input.l1descInx)?.position === 600_000)!
    const { replica } = peer.descriptors.get(input.l1descInx)!
    broken++
    await vi.waitFor(() => expect(replica.stored).toBe(size), { timeout: 5000 })
    peer.destroy()
    throw new Error('the connection is gone')
  }
  return () => broken
}

it.each(['new', 'existing'])('repeats what is missing when a parallel upload of a %s file breaks', async kind => {
  const server = await start(), data = randomBytes(4_000_321), path = `${HOME}/large`
  const h = queueFor(server, { 'connection.retry': '3' })
  putLocal(h.local('large'), data)
  if (kind === 'existing') await put(await reconnect(server), path, 'old')
  const broken = breakBlock(server, data.length)
  let received = 0
  const watch = server.before!
  server.before = async (api, input) => { if (api === 'DATA_OBJ_WRITE') received += input.len; await watch(api, input) }
  const done = await h.run({ kind: 'upload', exists: 'overwrite', roots: [{ remote: file(path), local: h.local('large') }] })
  server.violations.splice(0)
  expect([done.state, done.error, broken()]).toEqual(['complete', undefined, 1])
  expect(server.file(path)!.equals(data)).toBe(true)
  expect(server.store.objects.get(path)!.replicas.map(r => r.status)).toEqual([1])
  // The first six blocks were not sent again.
  expect(received).toBeLessThan(2 * data.length - 500_000)
}, 30_000)

it('does not take an incomplete file for the finished one in the next transfer', async () => {
  const server = await start(), data = randomBytes(4_000_321), path = `${HOME}/large`
  const h = queueFor(server, { 'connection.retry': '0' })
  putLocal(h.local('large'), data)
  const broken = breakBlock(server, data.length)
  const roots = [{ remote: file(path), local: h.local('large') }]
  const failed = await h.run({ kind: 'upload', exists: 'resume', roots })
  server.violations.splice(0)
  expect([failed.state, failed.error?.code, broken()]).toEqual(['failed', 'connection-lost', 1])
  await vi.waitFor(() => expect(server.descriptors).toEqual([]))
  expect(server.store.objects.get(path)!.replicas[0]).toMatchObject({ status: 0, size: data.length })
  const again = await h.run({ kind: 'upload', exists: 'resume', roots })
  expect([again.state, again.error, again.files.done]).toEqual(['complete', undefined, 1])
  expect(server.file(path)!.equals(data)).toBe(true)
  const down = await h.run({ kind: 'download', roots: [{ remote: file(path), local: h.local('copy') }] })
  expect(down.state).toBe('complete')
  expect(readFileSync(h.local('copy')).equals(data)).toBe(true)
}, 30_000)

it.each([['4.2.8', false], ['4.2.9', true], ['4.3.2', true], ['5.0.1', true]])('a synchronisation with version %s overwrites the file in place: %s', async (version, inPlace) => {
  const server = await start({ version }), session = await reconnect(server), path = `${HOME}/data`
  await put(session, path, 'old', { metadata: { project: 'duck' }, acl: { entries: [{ kind: 'user', identifier: 'alice', role: 'own' }, { kind: 'user', identifier: 'bob', role: 'read' }] } })
  for (const r of server.store.objects.get(path)!.replicas) r.modified = Date.UTC(2020, 0, 1) / 1000
  const { id } = server.store.objects.get(path)!
  expect(session.features.marksIncomplete).toBe(inPlace)
  const h = queueFor(server, {})
  putLocal(h.local('data'), 'new contents', Date.UTC(2021, 0, 1))
  const done = await h.run({ kind: 'sync', sync: 'mirror', roots: [{ remote: folder(HOME), local: h.local() }] })
  expect([done.state, done.error, done.files.done]).toEqual(['complete', undefined, 1])
  expect(server.file(path)!.toString()).toBe('new contents')
  // Older servers do not mark incomplete files, so that the data has to go to another name first.
  expect(server.calls.includes('DATA_OBJ_RENAME')).toBe(!inPlace)
  if (!inPlace) return
  expect(server.store.objects.get(path)!.id).toBe(id)
  expect([...server.store.objects.keys()]).toEqual([path])
  expect(await session.features.metadata!.get(file(path))).toEqual({ project: 'duck' })
  expect((await session.features.acl!.get(file(path))).entries).toContainEqual({ kind: 'user', identifier: 'bob', role: 'read' })
}, 30_000)

it.each(['same', 'next'])('the next mirror synchronisation repairs what an interrupted one has left, in the %s run of the program', async when => {
  const server = await start(), session = await reconnect(server), path = `${HOME}/large`, data = randomBytes(4_000_321)
  await put(session, path, 'old', { metadata: { project: 'duck' } })
  for (const r of server.store.objects.get(path)!.replicas) r.modified = Date.UTC(2020, 0, 1) / 1000
  const h = queueFor(server, { 'connection.retry': '0' })
  putLocal(h.local('large'), data, Date.UTC(2021, 0, 1))
  const request = { kind: 'sync', sync: 'mirror', roots: [{ remote: folder(HOME), local: h.local() }] } as const
  const broken = breakBlock(server, data.length)
  const failed = await h.run({ ...request, roots: [...request.roots] })
  server.violations.splice(0)
  expect([failed.state, failed.error?.code, broken()]).toEqual(['failed', 'connection-lost', 1])
  server.before = undefined
  await vi.waitFor(() => expect(server.descriptors).toEqual([]))
  expect(server.store.objects.get(path)!.replicas[0]).toMatchObject({ status: 0, size: data.length })
  // Only the record on the disk survives a restart.
  if (when === 'next') interruptedUploads('127.0.0.1', server.port).clear()
  const { attributes } = await (await reconnect(server)).features.stat(file(path))
  expect([attributes.size, attributes.modified]).toEqual([when === 'next' ? undefined : 600_000, undefined])
  const again = await (when === 'next' ? queueFor(server, {}, h.root) : h).run({ ...request, roots: [...request.roots] })
  expect([again.state, again.error, again.files.done]).toEqual(['complete', undefined, 1])
  expect(readFileSync(h.local('large')).equals(data)).toBe(true)
  expect(server.file(path)!.equals(data)).toBe(true)
  expect(await session.features.metadata!.get(file(path))).toEqual({ project: 'duck' })
  const nothing = await h.run({ ...request, roots: [...request.roots] })
  expect([nothing.state, nothing.files.total]).toEqual(['complete', 0])
}, 30_000)
