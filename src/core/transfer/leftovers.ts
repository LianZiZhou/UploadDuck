import { basename, join } from 'node:path'
import type { TransferSnapshot } from '../contracts/index.ts'
import type { Connections } from './connections.ts'
import { isMissing } from './errors.ts'
import { JsonFile } from './files.ts'
import type { TransferDeps } from './model.ts'
import type { UploadState } from './store.ts'
import { readState } from './store.ts'

/** Whether something of an interrupted upload is on the server that nobody but this program knows about. */
const isHidden = (state: UploadState | undefined) => state !== undefined && (!!state.upload || state.path !== state.target)

/**
 * Removes what the interrupted uploads of a removed transfer have left on the server: parts, for which some providers charge,
 * and files with temporary names. An incomplete file under its final name stays together with its record, from which later
 * transfers learn that it is incomplete. So does the record when the server cannot be reached; `load` deletes old ones.
 */
export async function removeLeftovers(deps: TransferDeps, connections: Connections, transfer: TransferSnapshot, names: string[], signal: AbortSignal): Promise<void> {
  const hidden: { record: JsonFile<UploadState>; state: UploadState }[] = []
  for (const name of names) {
    const record = new JsonFile<UploadState>(join(deps.paths.transfers, 'uploads', basename(name)), deps.log), state = await readState(record)
    if (state && isHidden(state)) hidden.push({ record, state })
  }
  if (!hidden.length) return
  try {
    const connection = await connections.acquire(transfer.targetHost ?? transfer.host, transfer, signal)
    try {
      for (const { record, state: { upload, path, target } } of hidden) {
        await connection.use(signal, async ({ features }) => {
          const ignoreMissing = (e: unknown) => { if (!isMissing(e)) throw e }
          if (upload) await features.multipart?.abort(upload, { signal }).catch(ignoreMissing)
          if (path !== target) await features.delete?.run([{ path, type: 'file' }], { signal }).catch(ignoreMissing)
        })
        await record.remove()
      }
    } finally { await connection.release() }
  } catch (e) { deps.log.info('Cannot remove the unfinished uploads of a transfer', { name: transfer.name, error: String(e) }) }
}
