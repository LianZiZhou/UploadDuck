import type { TransferRequest, TransferSnapshot } from '../core/contracts/index.ts'
import { BackendError } from '../core/errors.ts'
import { createTransferQueue } from '../core/transfer/index.ts'
import { asStored } from '../engine/vaults.ts'
import type { Context } from './context.ts'
import { formatDuration, formatSize, printable } from './format.ts'
import { createTransferPrompter, describeUnresolved } from './prompts.ts'
import type { Server } from './server.ts'

/** Time between two lines of progress when the output is not a terminal. */
const LINE_MS = 10_000
const DONE = { download: 'Downloaded', upload: 'Uploaded', sync: 'Synchronized', copy: 'Copied' }

export type TransferWork = Omit<TransferRequest, 'host' | 'targetHost' | 'bandwidth'> & {
  server: Server
  target?: Server
  /** Show the files of vaults encrypted, even of unlocked ones. */
  asStored?: boolean
}

/** Runs one transfer to its end. Rejects unless every file was transferred or skipped on purpose. */
export async function transfer(context: Context, { server, target, asStored: encrypted = false, ...work }: TransferWork): Promise<void> {
  const { options, terminal, preferences, profiles, paths, log, versioning, prompts, signal } = context
  const servers = target && target !== server ? [server, target] : [server]
  const resumable = new Map<string, boolean>()
  for (const { pool: { host } } of servers) resumable.set(host.protocol, (await profiles.module(host.protocol)).resumeUpload)
  let unresolved = 0
  const queue = createTransferQueue({
    preferences, paths, log, versioning, persistent: false, prompter: createTransferPrompter({ prompts, terminal, log, cancelExisting: options.existing === 'cancel' }),
    unresolved(_, items) {
      unresolved = items.length
      terminal.message(describeUnresolved(items))
    },
    resumeSupported: protocol => resumable.get(protocol) === true,
    // The connection is closed at the end of the program, not of the transfer.
    pool: async host => {
      const { pool, vaults } = servers.find(s => s.pool.host.uuid === host.uuid)!
      return { host: pool.host, descriptor: pool.descriptor, size: pool.size, use: encrypted ? asStored(vaults.service, pool.use) : pool.use, close: async () => undefined }
    },
  })
  const started = Date.now()
  let printed = started
  queue.onChange(snapshot => {
    if (!snapshot || options.quiet || signal.aborted) return
    if (snapshot.state === 'prompt' || snapshot.finishedAt !== undefined) terminal.status(undefined)
    else if (terminal.live) terminal.status(describe(snapshot))
    else if (snapshot.state === 'running' && Date.now() - printed >= LINE_MS) { printed = Date.now(); terminal.message(describe(snapshot)) }
  })
  try {
    const { id } = await queue.add({
      ...work, host: server.pool.host, ...(servers[1] && { targetHost: servers[1].pool.host }), ...(options.throttle !== undefined && { bandwidth: options.throttle }),
    })
    const stop = () => { void queue.stop(id) }
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    const result = await queue.wait(id)
    signal.removeEventListener('abort', stop)
    terminal.status(undefined)
    if (!options.quiet && result.state !== 'stopped') terminal.message(summary(result, Date.now() - started))
    check(result, signal)
    if (unresolved) throw new BackendError('conflict', unresolved === 1 ? 'One file still differs' : `${unresolved} files still differ`, { title: 'Incomplete' })
  } finally { await queue.close() }
}

/** The name comes last, because a long one may be cut off. */
function describe({ state, message = '', transferred, size, speed, remaining, currentFile, name, files }: TransferSnapshot): string {
  const file = printable(currentFile ?? name)
  if (state !== 'running') return message.replace('{0}', file)
  return [
    ...(size ? [`${Math.min(100, Math.floor(transferred / size * 100))}%`.padStart(4)] : []),
    size === undefined ? formatSize(transferred) : `${formatSize(transferred)} of ${formatSize(size)}`,
    ...(speed ? [`${formatSize(speed)}/s`] : []), ...(remaining !== undefined ? [`${formatDuration(remaining)} left`] : []),
    ...(files.total > 1 ? [`${files.done + files.skipped + files.failed} of ${files.total}${size === undefined ? '+' : ''} files`] : []), file,
  ].join('  ')
}

function summary({ kind, files, transferred }: TransferSnapshot, ms: number): string {
  const count = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`
  return `${DONE[kind]} ${count(files.done)}, ${formatSize(transferred)} in ${formatDuration(ms / 1000)}`
    + (files.skipped ? `, skipped ${files.skipped}` : '') + (files.failed ? `, ${files.failed} failed` : '')
}

function check({ state, error, files }: TransferSnapshot, signal: AbortSignal): void {
  if (signal.aborted) throw new BackendError('canceled')
  if (state === 'stopped') throw new BackendError('canceled', 'Nothing was transferred')
  // The reason of every failed file has been printed already.
  if (files.failed && files.total > 1) throw new BackendError('unknown', `${files.failed} of ${files.total} files were not transferred`, { title: 'Incomplete' })
  if (error) throw BackendError.fromJSON(error)
}
