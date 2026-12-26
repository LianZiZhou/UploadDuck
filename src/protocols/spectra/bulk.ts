import { randomUUID } from 'node:crypto'
import type { BulkFeature, BulkFile, PathRef } from '../../core/contracts/index.ts'
import { toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { keyOf, volumeOf } from '../../core/util/paths.ts'
import { cleanupSignal } from './client.ts'
import type { Ds3Client } from './client.ts'
import type { JobList, ObjectSpec } from './messages.ts'
import { addPlan, jobObjects, objectId, removePlan } from './plans.ts'
import type { Direction, JobObject } from './plans.ts'

/**
 * A job takes up to 500,000 objects, but the server answers with several hundred bytes for each of them, which have to be
 * parsed at once. Smaller jobs still let the gateway fill a tape.
 */
const JOB_OBJECTS = 20_000

interface Entry { file: BulkFile; id: string; spec: ObjectSpec }

/** Files of one job; a job addresses one bucket and every name once. */
function split(files: BulkFile[], direction: Direction, limit: number): { bucket: string; entries: Entry[] }[] {
  const buckets = new Map<string, Map<string, Entry>>()
  for (const file of files) {
    const { path, type, versionId } = file.file
    const bucket = volumeOf(path)
    const name = keyOf(path)
    if (type !== 'file' || !bucket || !name || (direction === 'upload' && file.size === undefined)) continue
    const id = direction === 'upload' ? objectId(path) : objectId(path, versionId)
    const entries = buckets.get(bucket) ?? new Map<string, Entry>()
    entries.set(id, { file, id, spec: { name, ...(direction === 'upload' ? { size: file.size! } : versionId !== undefined && { versionId }) } })
    buckets.set(bucket, entries)
  }
  return [...buckets].flatMap(([bucket, map]) => {
    const entries = [...map.values()]
    return Array.from({ length: Math.ceil(entries.length / limit) }, (_, i) => ({ bucket, entries: entries.slice(i * limit, (i + 1) * limit) }))
  })
}

export function bulkFeature(client: Ds3Client, host: string, warn: (message: string, error: unknown) => void, limit = JOB_OBJECTS): BulkFeature {
  const createPutJob = async (bucket: string, entries: Entry[], signal?: AbortSignal): Promise<{ list: JobList; entries: Entry[] } | undefined> => {
    try { return { list: await client.createPutJob(bucket, entries.map(e => e.spec), signal), entries } } catch (e) {
      // A bucket without versioning refuses the names of existing objects. `write` replaces those one by one, so that
      // a canceled transfer does not lose files it never got to.
      const rest = entries.filter(entry => !entry.file.exists)
      if (toBackendError(e).status !== 409 || rest.length === entries.length) throw e
      return rest.length ? { list: await client.createPutJob(bucket, rest.map(entry => entry.spec), signal), entries: rest } : undefined
    }
  }
  return {
    async prepare(kind, files, options) {
      const signal = options?.signal
      const objects = new Map<string, JobObject>()
      const ordered = new Set<BulkFile>()
      const jobs: string[] = []
      try {
        for (const { bucket, entries } of split(files, kind, limit)) {
          throwIfAborted(signal)
          const job = kind === 'upload' ? await createPutJob(bucket, entries, signal) : { list: await client.createGetJob(bucket, entries.map(e => e.spec), signal), entries }
          if (!job) continue
          jobs.push(job.list.jobId)
          jobObjects(job.list, job.entries.map(e => e.spec)).forEach((object, i) => { if (object.blobs.length) objects.set(job.entries[i]!.id, object) })
          const byName = Map.groupBy(job.entries, e => e.spec.name)
          for (const chunk of job.list.chunks) for (const blob of chunk.blobs) for (const entry of byName.get(blob.name) ?? []) ordered.add(entry.file)
        }
      } catch (e) {
        for (const job of jobs) await client.cancel(job, cleanupSignal()).catch(error => warn('Cannot cancel job', error))
        throw e
      }
      for (const file of files) ordered.add(file)
      const id = randomUUID()
      addPlan(id, host, kind, objects)
      return { id, files: [...ordered] }
    },
    async finish(plan, options) {
      // Objects that were received completely must survive, therefore the jobs are not canceled.
      for (const job of removePlan(plan.id)) await client.truncate(job, options?.signal ?? cleanupSignal()).catch(error => warn('Cannot end job', error))
    },
  }
}

/**
 * Job for a single upload. `remove` deletes an existing object where the data policy refuses to replace it: the gateway has
 * no way to do that after the upload, and none to rename an object. It is called when nothing but the name is in the way.
 */
export async function singlePutJob(client: Ds3Client, file: PathRef, size: number, remove: (() => Promise<void>) | undefined, signal?: AbortSignal): Promise<JobObject> {
  const bucket = volumeOf(file.path)!
  const specs = [{ name: keyOf(file.path), size }]
  let list: JobList
  try { list = await client.createPutJob(bucket, specs, signal) } catch (e) {
    if (toBackendError(e).status !== 409 || !remove) throw e
    await client.checkPut(bucket, size, signal)
    try { await remove() } catch (error) { throw toBackendError(error).status === 404 ? e : error }
    list = await client.createPutJob(bucket, specs, signal)
  }
  return jobObjects(list, specs)[0]!
}
