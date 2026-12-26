import { constants } from 'node:fs'
import { copyFile, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { TransferSnapshot } from '../contracts/index.ts'
import { toBackendError } from '../errors.ts'
import type { Connections } from './connections.ts'
import { isMissing } from './errors.ts'
import { JsonFile } from './files.ts'
import type { TransferDeps } from './model.ts'
import type { UploadState } from './store.ts'
import { readState } from './store.ts'

/** Whether something of an interrupted upload is on the server that nobody but this program knows about. */
const isHidden = (state: UploadState | undefined) => state !== undefined && (!!state.upload || state.path !== state.target)

interface Hidden { path: string; aside: string; state: UploadState; /** The server was asked to delete the file. */ asked: boolean }

/**
 * Removes what the interrupted uploads of a removed transfer have left on the server: parts, for which some providers charge,
 * and files with temporary names. An incomplete file under its final name stays together with its record, from which later
 * transfers learn that it is incomplete. The other records are put aside first: a new transfer must not go on with a file
 * that is being deleted. They come back when the server cannot be reached; `load` deletes old ones.
 */
export async function removeLeftovers(deps: TransferDeps, connections: Connections, transfer: TransferSnapshot, names: string[], signal: AbortSignal): Promise<void> {
  const hidden: Hidden[] = []
  for (const name of names) {
    const path = join(deps.paths.transfers, 'uploads', basename(name)), state = await readState(new JsonFile<UploadState>(path, deps.log)), aside = `${path}.${transfer.id}`
    if (state && isHidden(state) && await rename(path, aside).then(() => true, () => false)) hidden.push({ path, aside, state, asked: false })
  }
  if (!hidden.length) return
  try {
    const connection = await connections.acquire(transfer.targetHost ?? transfer.host, transfer, signal)
    try {
      for (const one of hidden) {
        const { upload, path, target } = one.state
        const remove = () => connection.use(signal, async ({ features }) => {
          const ignoreMissing = (e: unknown) => { if (!isMissing(e)) throw e }
          if (upload) await features.multipart?.abort(upload, { signal }).catch(ignoreMissing)
          if (path === target) return
          one.asked = true
          await features.delete?.run([{ path, type: 'file' }], { signal }).catch(ignoreMissing)
        })
        // Nobody uses the name again, so that asking twice does no harm.
        await remove().catch(e => { if (!one.asked || !toBackendError(e).retriable) throw e; return remove() })
        await rm(one.aside, { force: true })
      }
    } finally { await connection.release() }
  } catch (e) {
    deps.log.info('Cannot remove the unfinished uploads of a transfer', { name: transfer.name, error: String(e) })
    // Without an answer the server may delete the file later, so that nobody can use it any more. A new record has priority.
    for (const { path, aside, asked } of hidden) if (!asked) await copyFile(aside, path, constants.COPYFILE_EXCL).then(() => rm(aside)).catch(() => undefined)
  }
}
