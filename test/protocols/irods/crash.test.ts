import { fork } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { put as putLocal } from '../../core/transfer/support.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { contents } from './crash.ts'
import type { MockIrods } from './mock/server.ts'
import { Status } from './mock/store.ts'
import { LARGE, queueFor } from './queue.ts'
import { cleanup, HOME, put, reconnect, start, text } from './support.ts'

const SIZE = 2_000_000, path = `${HOME}/large`
const replica = (server: MockIrods) => server.store.objects.get(path)!.replicas[0]!

/**
 * Another process uploads a file. Its second block hangs while everything behind it is stored and confirmed. Then `check`
 * runs, the process is killed, and the server cleans up.
 */
async function crash(server: MockIrods, check: () => Promise<void> = async () => undefined): Promise<void> {
  let writes = 0, drop = (): void => undefined
  const hanging = new Promise<void>((_, reject) => { drop = () => { reject(new Status(-1)) } })
  server.before = api => api === 'DATA_OBJ_WRITE' && ++writes === 2 ? hanging : undefined
  const child = fork('test/protocols/irods/crash.ts', [String(server.port), path, String(SIZE), JSON.stringify(LARGE)], { stdio: 'inherit' })
  const exit = once(child, 'exit')
  cleanup.push(async () => { child.kill('SIGKILL') })
  child.on('message', () => { throw new Error('the upload has finished') })
  await vi.waitFor(() => expect(replica(server).stored).toBe(SIZE), { timeout: 15_000 })
  await check()
  child.kill('SIGKILL')
  await exit
  server.before = undefined
  drop()
  await vi.waitFor(() => expect(server.descriptors).toEqual([]))
}
const sizes = async (server: MockIrods) => {
  const session = await reconnect(server)
  const listed = (await listAll(session, folder(HOME))).find(i => i.path === path)!
  return [(await session.features.stat(file(path))).attributes.size, listed.attributes.size]
}

describe('iRODS uploads of a process that has crashed', () => {
  it.each(['4.2.9', '4.3.2', '5.0.1'].flatMap(v => [[v, 'new'], [v, 'existing']]))('have no size on version %s (%s file)', async (version, kind) => {
    const server = await start({ version })
    if (kind === 'existing') await put(await reconnect(server), path, 'old')
    await crash(server, async () => {
      // The server believes that the upload goes on.
      expect(replica(server).status).toBe(2)
      expect(await sizes(server)).toEqual([undefined, undefined])
    })
    // The catalog has the size of the complete file, although the second block was never stored.
    expect(replica(server)).toMatchObject({ status: 0, size: SIZE })
    expect(server.file(path)!.equals(contents(SIZE))).toBe(false)
    expect(await sizes(server)).toEqual([undefined, undefined])
  }, 30_000)
  it('show the size of a replica that still has the previous contents', async () => {
    const server = await start(), session = await reconnect(server)
    await put(session, path, 'old')
    const { replicas } = server.store.objects.get(path)!
    replicas.push({ ...replicas[0]!, number: 1, resource: 'replResc', content: Buffer.from('old') })
    await crash(server, async () => { expect(await sizes(server)).toEqual([3, 3]) })
    expect(replicas.map(r => r.status)).toEqual([0, 1])
    expect(await sizes(server)).toEqual([3, 3])
    expect(await text(await reconnect(server), path)).toBe('old')
  }, 30_000)
  it.each(['overwrite', 'resume', 'compare', 'skip'] as const)('are repaired from the beginning with the action %s, or left alone', async exists => {
    const server = await start(), h = queueFor(server, {}), data = contents(SIZE)
    // The file here is older than what the crash has left.
    putLocal(h.local('large'), data, Date.UTC(2020, 0, 1))
    await crash(server)
    const offsets: number[] = []
    server.before = (api, input) => { if (api === 'DATA_OBJ_WRITE') offsets.push([...server.peers].map(p => p.descriptors.get(input.l1descInx)?.position ?? 0).reduce((a, b) => Math.max(a, b))) }
    const done = await h.run({ kind: 'upload', exists, roots: [{ remote: file(path), local: h.local('large') }] })
    expect([done.state, done.error]).toEqual(['complete', undefined])
    if (exists === 'skip') return void expect(offsets).toEqual([])
    expect(offsets).toHaveLength(SIZE / 100_000)
    expect(server.file(path)!.equals(data)).toBe(true)
    expect(await sizes(server)).toEqual([SIZE, SIZE])
  }, 30_000)
  it.each(['mirror', 'upload'] as const)('never replace the original when the folders are synchronised (%s)', async sync => {
    const server = await start(), h = queueFor(server, {}), data = contents(SIZE)
    putLocal(h.local('large'), data, Date.UTC(2020, 0, 1))
    await crash(server)
    const done = await h.run({ kind: 'sync', sync, roots: [{ remote: folder(HOME), local: h.local() }] })
    expect([done.state, done.error]).toEqual(['complete', undefined])
    expect(readFileSync(h.local('large')).equals(data)).toBe(true)
    // Without a date nothing tells which side is the right one, so that only a chosen direction repairs the file.
    expect(server.file(path)!.equals(data)).toBe(sync === 'upload')
  }, 30_000)
})
