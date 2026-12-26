import { BackendError } from '../errors.ts'
import { Spool } from './spool.ts'
import type { Unit } from './model.ts'

export interface WorkerTasks<F> {
  /** Connections that may be busy at the same time. */
  size: number
  /** How many of them prefer listing while there are folders left; 0 lists when there is nothing to transfer. */
  listers: number
  signal: AbortSignal
  list(folder: F): Promise<void>
  transfer(unit: Unit): Promise<void>
  /** All folders are listed. */
  listed?(): void
  /** Called once, for the first task that rejects; has to abort `signal`. */
  fail(error: unknown): void
}

interface PartJob { parts: number[]; run(part: number): Promise<void> }

/** Fixed number of workers that list folders, transfer files, and help each other with the parts of large files. */
export class Workers<F> {
  readonly folders: Spool<F>
  readonly units: Spool<Unit>
  readonly size: number
  readonly #tasks: WorkerTasks<F>
  #parts: PartJob[] = []
  #listing = 0
  #transferring = 0
  #idle: (() => void)[] = []
  #failed = false

  constructor(path: string, tasks: WorkerTasks<F>) {
    this.folders = new Spool(path + '-folders')
    this.units = new Spool(path + '-files')
    this.size = tasks.size
    this.#tasks = tasks
  }

  get listed(): boolean { return !this.folders.length && !this.#listing }

  addFolder(folder: F): void { this.folders.push(folder); this.#wake() }
  addUnit(unit: Unit): void { this.units.push(unit); this.#wake() }

  /** Lists all folders, and with `transfer` works until all files are done. Rejects with the first failure after all workers have stopped. */
  async run(transfer: boolean): Promise<void> {
    const wake = () => this.#wake()
    this.#tasks.signal.addEventListener('abort', wake)
    let failure: unknown
    if (this.listed) this.#tasks.listed?.()
    const work = async (lister: boolean) => {
      try {
        while (!this.#tasks.signal.aborted) {
          const task = this.#next(lister, transfer)
          if (task) await task()
          else if (this.listed && !(transfer && (this.units.length || this.#transferring))) return
          else await new Promise<void>(resolve => this.#idle.push(resolve))
        }
      } catch (e) {
        if (!this.#failed) { this.#failed = true; failure = e; this.#tasks.fail(e) }
      } finally { this.#wake() }
    }
    await Promise.all(Array.from({ length: this.size }, (_, i) => work(i < this.#tasks.listers)))
    this.#tasks.signal.removeEventListener('abort', wake)
    if (this.#failed) throw failure
    if (this.#tasks.signal.aborted) throw new BackendError('canceled')
  }

  /** Runs `fn` for every part. Idle workers join in unless `parallel` is false. The first failure cancels the other parts. */
  async split(parts: number[], fn: (part: number, signal: AbortSignal) => Promise<void>, parallel = true): Promise<void> {
    const controller = new AbortController()
    const signal = AbortSignal.any([this.#tasks.signal, controller.signal])
    let active = 0, failed = false, failure: unknown, settled: (() => void) | undefined
    const job: PartJob = {
      parts: [...parts],
      run: async part => {
        active++
        try { await fn(part, signal) } catch (e) {
          if (!failed) { failed = true; failure = e }
          job.parts = []
          controller.abort()
        } finally { if (!--active) settled?.() }
      },
    }
    if (parallel && parts.length > 1) { this.#parts.push(job); this.#wake() }
    for (let part; (part = job.parts.shift()) !== undefined;) await job.run(part)
    if (active) await new Promise<void>(resolve => { settled = resolve })
    this.#parts = this.#parts.filter(j => j !== job)
    if (failed) throw failure
  }

  close(): void { this.folders.close(); this.units.close() }

  #next(lister: boolean, transfer: boolean): (() => Promise<void>) | undefined {
    const job = this.#parts.find(j => j.parts.length)
    if (job) { const part = job.parts.shift()!; return () => job.run(part) }
    const folderFirst = !transfer || (lister && !this.listed)
    if (!folderFirst && this.units.length) {
      const unit = this.units.shift()!
      this.#transferring++
      return () => this.#tasks.transfer(unit).finally(() => { this.#transferring--; this.#wake() })
    }
    if (this.folders.length) {
      const folder = this.folders.shift()!
      this.#listing++
      return () => this.#tasks.list(folder).finally(() => { this.#listing--; if (this.listed) this.#tasks.listed?.(); this.#wake() })
    }
    return undefined
  }

  #wake(): void { const idle = this.#idle; this.#idle = []; for (const resume of idle) resume() }
}
