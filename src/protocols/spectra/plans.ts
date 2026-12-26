import { BackendError } from '../../core/errors.ts'
import type { Blob, JobList, ObjectSpec } from './messages.ts'

/** One object within a job. */
export interface JobObject {
  job: string
  /** In the order of their offsets. */
  blobs: Blob[]
  /** Uploads: checksums by offset of the blobs that the server has received. */
  received: Map<number, string>
  /** Chunks known to be allocated or cached; shared by all objects of the job. */
  ready: Set<string>
}

/** Assigns the blobs of a job to the objects it was requested for. */
export function jobObjects(list: JobList, specs: ObjectSpec[]): JobObject[] {
  const byName = new Map<string, Blob[]>()
  for (const chunk of list.chunks) for (const blob of chunk.blobs) {
    const blobs = byName.get(blob.name)
    if (blobs) blobs.push(blob); else byName.set(blob.name, [blob])
  }
  const ready = new Set<string>()
  return specs.map(({ name, size, versionId }) => {
    const blobs = (byName.get(name) ?? []).filter(b => versionId === undefined || b.versionId === undefined || b.versionId === versionId).sort((a, b) => a.offset - b.offset)
    let end = 0
    if (size !== undefined) for (const blob of blobs) end = blob.offset === end ? end + blob.length : NaN
    if (size !== undefined && (!blobs.length || end !== size)) throw new BackendError('interoperability', `The job of the server does not cover ${name}`)
    return { job: list.jobId, blobs, received: new Map<number, string>(), ready }
  })
}

export type Direction = 'download' | 'upload'
interface Plan { key: string; jobs: Set<string>; objects: Map<string, JobObject>; expiry: NodeJS.Timeout }

/** The gateway drops idle PUT jobs after 24 hours; a plan that was never finished is useless from then on. */
export const IDLE_LIMIT = 24 * 3_600_000

/**
 * Jobs announced with `BulkFeature.prepare`. The connection pool may run `read` and `write` on any session of a host, so
 * they are shared by all sessions of this process.
 */
const plans = new Map<string, Plan>()

const planKey = (host: string, direction: Direction) => `${host} ${direction}`
/** Versions of one file are different objects. */
export const objectId = (path: string, versionId?: string): string => versionId === undefined ? path : `${path}\n${versionId}`

export function addPlan(id: string, host: string, direction: Direction, objects: Map<string, JobObject>): void {
  const expiry = setTimeout(() => plans.delete(id), IDLE_LIMIT)
  expiry.unref()
  plans.set(id, { key: planKey(host, direction), jobs: new Set([...objects.values()].map(o => o.job)), objects, expiry })
}

/** Newest plan first. `take` hands the object out only once. */
export function findPlanned(host: string, direction: Direction, object: string, take = false): JobObject | undefined {
  const key = planKey(host, direction)
  const plan = [...plans.values()].findLast(p => p.key === key && p.objects.has(object))
  const found = plan?.objects.get(object)
  plan?.expiry.refresh()
  if (take) plan?.objects.delete(object)
  return found
}

/** The object was transferred, or its job is gone and it needs one of its own. */
export function dropPlanned(id: string, object: JobObject): void {
  for (const plan of plans.values()) if (plan.objects.get(id) === object) plan.objects.delete(id)
}

/** Returns the jobs that may still be active: all downloads, and uploads with objects that were not received. */
export function removePlan(id: string): string[] {
  const plan = plans.get(id)
  if (!plan) return []
  clearTimeout(plan.expiry)
  plans.delete(id)
  return plan.key.endsWith(' download') ? [...plan.jobs] : [...new Set([...plan.objects.values()].map(o => o.job))]
}
