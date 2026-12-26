import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** The report of the main process has about 35 MB. */
const KEPT = 3
const MAX_AGE = 30 * 86_400_000

/** Deletes old crash reports. They lie in sub folders whose names depend on the system, on some with a `.meta` file each. */
export async function pruneDumps(folder: string): Promise<void> {
  const names = (await readdir(folder, { recursive: true }).catch(() => [])).filter(name => name.endsWith('.dmp'))
  const dumps = await Promise.all(names.map(async name => {
    const file = join(folder, name)
    return { file, time: (await stat(file).catch(() => undefined))?.mtimeMs ?? 0 }
  }))
  dumps.sort((a, b) => b.time - a.time)
  for (const [i, { file, time }] of dumps.entries()) {
    if (i < KEPT && Date.now() - time < MAX_AGE) continue
    // One that is in use is tried again the next time.
    for (const f of [file, file.replace(/dmp$/, 'meta')]) await rm(f, { force: true }).catch(() => {})
  }
}
