import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { hashStream } from '../util/streams.ts'

const KEEP_MS = 30 * 86_400_000
/** Describes a working copy, so that a later run can tell whether it holds changes that never reached the server. */
interface Record { pid: number; file: string; hash: string }

export async function writeRecord(folder: string, file: string, hash: string): Promise<void> {
  await writeFile(folder + '.json', JSON.stringify({ pid: process.pid, file, hash } satisfies Record))
}

export async function removeWorkingCopy(folder: string): Promise<void> {
  // Editors may hold the folder open for a moment; whatever stays is removed by the next run.
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).then(() => rm(folder + '.json', { force: true })).catch(() => undefined)
}

/** Removes working copies of processes that ended without cleaning up. Unsent changes are reported and kept for some time. */
export async function removeLeftovers(temp: string, onRecovered?: (path: string) => void): Promise<void> {
  for (const name of await readdir(temp).catch(() => [])) {
    if (!name.endsWith('.json')) continue
    const folder = join(temp, name.slice(0, -5))
    const record = await readFile(join(temp, name), 'utf8').then(t => JSON.parse(t) as Record, () => undefined)
    if (record && record.pid !== process.pid && isRunning(record.pid)) continue
    const info = record && await stat(record.file).catch(() => undefined)
    const changed = info && await hashStream(createReadStream(record.file), 'sha256').catch(() => '') !== record.hash
    if (!changed || Date.now() - info.mtimeMs > KEEP_MS) await removeWorkingCopy(folder)
    else onRecovered?.(record.file)
  }
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}
