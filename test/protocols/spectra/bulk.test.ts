import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BulkFile } from '../../../src/core/contracts/index.ts'
import { mapLimit } from '../../../src/core/util/async.ts'
import { bulkFeature } from '../../../src/protocols/spectra/bulk.ts'
import { Ds3Client } from '../../../src/protocols/spectra/client.ts'
import { addPlan, findPlanned, IDLE_LIMIT, removePlan } from '../../../src/protocols/spectra/plans.ts'
import type { SpectraSession } from '../../../src/protocols/spectra/session.ts'
import { BlackPearl } from './blackpearl.ts'
import type { Bucket } from './blackpearl.ts'
import { connect, file, get, put, sample } from './setup.ts'

let server: BlackPearl
let bucket: Bucket
beforeEach(async () => { server = await new BlackPearl().start(); bucket = server.bucket('b') })
afterEach(async () => { vi.useRealTimers(); await server.stop() })

const upload = (name: string, size: number, exists = false): BulkFile => ({ file: file(`/b/${name}`), size, ...(exists && { exists }) })

it('uploads a folder with one job on several sessions', async () => {
  Object.assign(server, { blobSize: 1000, blobsPerChunk: 3, cacheChunks: 1 })
  const sessions = [(await connect(server)).session, (await connect(server)).session]
  const bulk = sessions[0]!.features.bulk!
  const sizes = [2500, 0, 700, 1300, 10, 4000, 999]
  const plan = await bulk.prepare('upload', sizes.map((size, i) => upload(`dir/${i}`, size)))
  expect(plan.files.map(f => f.file.path)).toEqual(sizes.map((_, i) => `/b/dir/${i}`))
  await mapLimit(plan.files, 3, async (f, i) => put(sessions[i % 2]!, f.file.path, sample(f.size!)))
  await bulk.finish(plan)
  expect(server.jobs.size).toBe(1)
  expect([...server.jobs.values()][0]!.status).toBe('COMPLETED')
  sizes.forEach((size, i) => expect(server.data(bucket, `dir/${i}`)!.equals(sample(size))).toBe(true))
})
it('completes with a single worker although every file continues in later chunks', async () => {
  Object.assign(server, { blobSize: 1000, blobsPerChunk: 3, interleave: true, tapePolls: 0 })
  for (const n of ['a', 'b', 'c']) server.put(bucket, n, sample(2500), { tape: 'T' })
  const { session } = await connect(server)
  const plan = await session.features.bulk!.prepare('download', ['a', 'b', 'c'].map(n => ({ file: file(`/b/${n}`) })))
  for (const f of plan.files) expect((await get(session, f.file.path)).equals(sample(2500))).toBe(true)
  await session.features.bulk!.finish(plan)
  expect(server.jobs.size).toBe(1)
  expect(server.activeJobs()).toEqual([])
})
it('keeps received files and drops the rest when a transfer ends early', async () => {
  const { session } = await connect(server)
  const bulk = session.features.bulk!
  const plan = await bulk.prepare('upload', [upload('a', 1), upload('b', 1)])
  await put(session, '/b/a', 'x')
  await bulk.finish(plan)
  expect([...bucket.objects.keys()]).toEqual(['a'])
  expect([...server.jobs.values()].map(j => j.ended)).toEqual(['truncate'])
  await put(session, '/b/b', 'y')
  expect(server.jobs.size).toBe(2)
  const download = await bulk.prepare('download', [{ file: file('/b/a') }, { file: file('/b/b') }])
  await get(session, '/b/a')
  await bulk.finish(download)
  expect(server.activeJobs()).toEqual([])
})
it('continues a failed file within the job, sending only what is missing', async () => {
  server.blobSize = 1000
  const { session } = await connect(server)
  const plan = await session.features.bulk!.prepare('upload', [upload('a', 2500)])
  server.before = call => call.query.offset === '1000' ? { status: 503, body: '' } : undefined
  await expect(put(session, '/b/a', sample(2500))).rejects.toMatchObject({ code: 'retriable' })
  server.before = undefined
  await expect(put(session, '/b/a', Buffer.alloc(2500))).rejects.toMatchObject({ code: 'local-io', message: expect.stringContaining('changed') })
  server.log.length = 0
  await put(session, '/b/a', sample(2500))
  expect(server.requests(r => r.method === 'PUT').map(r => r.query.offset)).toEqual(['1000', '2000'])
  expect(server.data(bucket, 'a')!.equals(sample(2500))).toBe(true)
  await session.features.bulk!.finish(plan)
  expect(server.jobs.size).toBe(1)
})
it('falls back to a job of its own when the planned one is gone', async () => {
  const { session } = await connect(server)
  const plan = await session.features.bulk!.prepare('upload', [upload('a', 1), upload('b', 1)])
  for (const j of server.jobs.values()) j.status = 'CANCELED'
  bucket.objects.clear()
  await expect(put(session, '/b/a', 'x')).rejects.toMatchObject({ code: 'retriable' })
  await put(session, '/b/a', 'x')
  expect(server.data(bucket, 'a')!.toString()).toBe('x')
  await session.features.bulk!.finish(plan)
})
it('leaves existing files to write where the policy keeps one version', async () => {
  server.put(bucket, 'old', 'x')
  const { session } = await connect(server)
  const bulk = session.features.bulk!
  const plan = await bulk.prepare('upload', [upload('old', 1, true), upload('new', 1)])
  expect(plan.files.map(f => f.file.path)).toEqual(['/b/new', '/b/old'])
  expect(server.data(bucket, 'old')!.toString()).toBe('x')
  for (const f of plan.files) await put(session, f.file.path, 'y', { exists: f.exists })
  await bulk.finish(plan)
  expect(['old', 'new'].map(n => server.data(bucket, n)!.toString())).toEqual(['y', 'y'])
  await expect(bulk.prepare('upload', [upload('new', 1)])).rejects.toMatchObject({ code: 'conflict' })
})
it('splits by bucket and size of the job and cleans up when one of them fails', async () => {
  server.bucket('c')
  const { session } = await connect(server)
  const bulk = bulkFeature(new Ds3Client(r => (session as SpectraSession).request(r)), session.host.uuid, () => undefined, 2)
  const files = [...['1', '2', '3', '4', '5'].map(n => upload(n, 1)), { file: file('/c/1'), size: 1 }]
  const plan = await bulk.prepare('upload', files)
  expect([...server.jobs.values()].map(j => [j.bucket.name, j.chunks[0]!.blobs.length])).toEqual([['b', 2], ['b', 2], ['b', 1], ['c', 1]])
  await bulk.finish(plan)
  expect(server.activeJobs()).toEqual([])
  server.jobs.clear()
  await expect(bulk.prepare('upload', [upload('1', 1), { file: file('/missing/1'), size: 1 }])).rejects.toMatchObject({ code: 'not-found' })
  expect([...server.jobs.values()].map(j => j.status)).toEqual(['CANCELED'])
})
it('lets overlapping plans coexist, newest first, and forgets abandoned ones', () => {
  vi.useFakeTimers()
  const object = (job: string) => ({ job, blobs: [], received: new Map<number, string>(), ready: new Set<string>() })
  addPlan('p1', 'host', 'upload', new Map([['/a', object('1')], ['/b', object('1')]]))
  addPlan('p2', 'host', 'upload', new Map([['/a', object('2')]]))
  addPlan('p3', 'other', 'upload', new Map([['/a', object('3')]]))
  addPlan('p4', 'host', 'download', new Map([['/a', object('4')]]))
  expect(findPlanned('host', 'upload', '/a')?.job).toBe('2')
  expect(removePlan('p2')).toEqual(['2'])
  expect(findPlanned('host', 'upload', '/a')?.job).toBe('1')
  expect(findPlanned('host', 'download', '/a', true)?.job).toBe('4')
  expect(findPlanned('host', 'download', '/a')).toBeUndefined()
  vi.advanceTimersByTime(IDLE_LIMIT - 1000)
  expect(findPlanned('host', 'upload', '/b')?.job).toBe('1')
  vi.advanceTimersByTime(2000)
  expect(findPlanned('other', 'upload', '/a')).toBeUndefined()
  expect(findPlanned('host', 'upload', '/b')?.job).toBe('1')
  vi.advanceTimersByTime(IDLE_LIMIT)
  expect(findPlanned('host', 'upload', '/b')).toBeUndefined()
  expect(removePlan('p1')).toEqual([])
})
