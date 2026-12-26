import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ExistsAction, OptionReader, TransferPromptItem, TransferRequest } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { Mutex, sleep, throwIfAborted } from '../util/async.ts'
import type { Connection } from './connections.ts'
import { isFatal } from './errors.ts'
import type { Journal } from './journal.ts'
import type { DownloadMarks } from './marks.ts'
import type { TransferDeps, Unit } from './model.ts'
import type { Progress } from './progress.ts'
import type { Settings } from './settings.ts'
import type { Targets } from './targets.ts'
import type { Bandwidth } from './throttle.ts'
import type { Workers } from './workers.ts'

/** Files below this size are transferred again after an interruption instead of being resumed. */
export const RESUMABLE = 1024 * 1024

/** Everything the steps of one run share. */
export interface Run {
  readonly id: string
  readonly request: TransferRequest
  readonly deps: TransferDeps
  readonly signal: AbortSignal
  readonly source: Connection
  /** Second server of copies; the same as `source` when both are the same server. */
  readonly target: Connection
  /** Options of the server that is written to, or read from by downloads. */
  readonly options: OptionReader
  readonly down: Settings
  readonly up: Settings
  readonly throttle: Bandwidth
  readonly progress: Progress
  readonly journal: Journal
  readonly marks: DownloadMarks
  readonly workers: Workers<Unit>
  /** Ignore partial files and unfinished uploads. */
  fresh: boolean
  /** `ask` while there has been nothing to ask about. */
  action: ExistsAction
  excluded: ReadonlySet<string>
  /** Date in the names of renamed files. */
  readonly stamp: number
  /** Targets that this transfer has begun to write, by unit. Survives restarts. */
  readonly pending: Map<string, string>
  /** Names of the files with the state of unfinished uploads. */
  readonly uploads: Set<string>
  /** The server schedules files by their final path, which rules out temporary names. */
  bulk: boolean
  /** The server does not let the user rename files. */
  direct: boolean
  readonly targets: Targets
  message(text: string): void
  /** Remembers why files are missing in the result although nobody was asked. */
  report(error: BackendError): void
  /** Asks how to go on after a failure. */
  ask(file: string, error: BackendError): Promise<'continue' | 'retry' | 'cancel'>
  /** Asks what to do with files that already exist. */
  askExisting(items: TransferPromptItem[]): Promise<{ action: ExistsAction; excluded: string[] }>
  readonly questions: Mutex
}

export interface AttemptOptions { signal?: AbortSignal; /** Bytes that a repetition does not have to transfer again; moving on resets the count of failures. */ position?: () => number }

/** Repeats `fn` after temporary failures with increasing delay. */
export async function attempt<T>(run: Pick<Run, 'signal' | 'options' | 'deps'>, fn: (attempt: number) => Promise<T>, o: AttemptOptions = {}): Promise<T> {
  const signal = o.signal ?? run.signal
  const retries = run.options.getNumber('connection.retry', 1)
  const delay = run.options.getNumber('connection.retry.delay', 0) * 1000 || 250
  const longest = Math.max(delay, run.options.getNumber('connection.retry.max', 20) * 1000)
  let failures = 0, best = o.position?.() ?? 0
  for (let n = 0; ; n++) {
    throwIfAborted(signal)
    try { return await fn(n) } catch (e) {
      if (signal.aborted) throw new BackendError('canceled', undefined, { cause: e })
      const error = toBackendError(e)
      const position = o.position?.() ?? 0
      if (position > best) { best = position; failures = 0 }
      if (!error.retriable || failures >= retries) throw error
      run.deps.log.info('Repeating after a temporary failure', { code: error.code, error: error.message, ...(error.path !== undefined && { path: error.path }) })
      await sleep(error.retryAfter ?? Math.min(delay * 2 ** failures, longest), signal)
      failures++
    }
  }
}

/** Runs one step for a file or folder. False when it failed and the user wants to go on with the others. */
export async function guard(run: Run, path: string, step: () => Promise<void>): Promise<boolean> {
  for (;;) {
    try { await step(); return true } catch (e) {
      if (run.signal.aborted) throw new BackendError('canceled', undefined, { cause: e })
      const error = toBackendError(e, { path })
      run.deps.log.warn('Transfer failed', { path, code: error.code, error: error.message })
      if (isFatal(error) || error.code === 'canceled') throw error
      const answer = await run.questions.run(async () => {
        // Another worker may have ended the transfer while this one waited for its turn.
        throwIfAborted(run.signal)
        return run.ask(path, error)
      })
      if (answer === 'cancel') throw error
      if (answer === 'continue') return false
    }
  }
}

const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 40)

/** State of an unfinished upload. The name depends only on the target, so that every later transfer to it finds the state. */
export function uploadRecordPath(run: Run, target: string): string { return join(run.deps.paths.transfers, 'uploads', digest(run.target.key, target) + '.json') }

/** Identifies the file that an upload reads. */
export function sourceKey(run: Run, unit: Unit): string { return unit.way === 'copy' ? digest(run.source.key, unit.remote.path) : digest(unit.local) }
