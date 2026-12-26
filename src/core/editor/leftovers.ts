import { createReadStream } from 'node:fs'
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { uptime } from 'node:os'
import { dirname, join } from 'node:path'
import { hashStream } from '../util/streams.ts'

const KEEP_MS = 30 * 86_400_000
/**
 * Describes a working copy, so that a later run can tell whether it holds changes that never reached the server. Without a
 * hash the download has not been finished.
 */
interface Record { pid: number; file: string; hash: string; /** When the user was told about the changes for the first time. */ reported?: number }

export function writeRecord(folder: string, file: string, hash = ''): Promise<void> { return save(folder, { pid: process.pid, file, hash }) }
async function save(folder: string, record: Record): Promise<void> {
  const next = folder + '.json.tmp'
  await writeFile(next, JSON.stringify(record), { mode: 0o600 })
  await rename(next, folder + '.json')
}

/** Files next to the folder of a working copy. The record goes last, so that an interrupted removal can be continued. */
const COMPANIONS = ['.download', '.snapshot', '.reading', '.json.tmp', '.json']
async function removeCompanions(folder: string): Promise<void> {
  for (const suffix of COMPANIONS) await rm(folder + suffix, { force: true })
}
export async function removeWorkingCopy(folder: string): Promise<void> {
  // Editors may hold the folder open for a moment; whatever stays is removed by the next run.
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).then(() => removeCompanions(folder)).catch(() => undefined)
}

/** Removes working copies of processes that ended without cleaning up. Unsent changes are reported and kept for some time. */
export async function removeLeftovers(temp: string, onRecovered?: (path: string) => void): Promise<void> {
  const entries = await readdir(temp, { withFileTypes: true }).catch(() => [])
  const folders = new Set(entries.flatMap(e => e.isDirectory() ? [e.name] : COMPANIONS.filter(s => e.name.endsWith(s)).slice(0, 1).map(s => e.name.slice(0, -s.length))))
  for (const name of folders) {
    const folder = join(temp, name)
    const record = await readRecord(folder)
    if (record && record.pid !== process.pid && isRunning(record.pid) && !await isFromEarlierBoot(folder)) continue
    const unsent = await findUnsent(folder, record), reported = record?.reported ?? Date.now()
    if (unsent === undefined || Date.now() - reported > KEEP_MS) { await removeWorkingCopy(folder); continue }
    // The time counts from the first report: nothing disappears before the user has heard of it.
    if (!record?.reported) await save(folder, { pid: 0, file: unsent, hash: record?.hash ?? 'unknown', reported }).catch(() => undefined)
    for (const suffix of ['.download', '.snapshot', '.reading']) await rm(folder + suffix, { force: true }).catch(() => undefined)
    onRecovered?.(unsent)
  }
}

/** Undefined when it is missing, damaged or about a file elsewhere. */
async function readRecord(folder: string): Promise<Record | undefined> {
  try {
    const record = JSON.parse(await readFile(folder + '.json', 'utf8')) as Record
    return dirname(record.file) === folder && typeof record.hash === 'string' ? record : undefined
  } catch { return undefined }
}

/** The file with changes that exist nowhere else, as far as that can be told. */
async function findUnsent(folder: string, record: Record | undefined): Promise<string | undefined> {
  if (record && !record.hash) return undefined
  const file = record?.file ?? (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(e => e.isFile()).map(e => join(folder, e.name))[0]
  if (file === undefined) return undefined
  try {
    await stat(file)
    return record && await hashStream(createReadStream(file), 'sha256') === record.hash ? undefined : file
  } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : file }
}

/** The number of the process is worth nothing then. */
async function isFromEarlierBoot(folder: string): Promise<boolean> {
  const written = (await stat(folder + '.json').catch(() => undefined))?.mtimeMs
  return written !== undefined && written < Date.now() - uptime() * 1000 - 60_000
}

export function isRunning(pid: number): boolean {
  if (!(pid > 0)) return false
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}
