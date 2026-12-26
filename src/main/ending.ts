/** How long an answer to the question of a window or about transfers belongs to the same request to quit. */
const PATIENCE = 60_000

export interface EndingOptions {
  /** `app.quit`: asks the pages, then leads to `willQuit`. */
  quit(): void
  /** Ends the application without asking anybody. */
  exit(): void
  /** Starts the application again when this process has ended. */
  restart(args: string[]): void
  /** Number of running transfers. */
  active(): number
  /** Whether to quit although transfers are running. */
  ask(): Promise<boolean>
  /** Saves everything and ends the engine. */
  stop(): Promise<unknown>
}
interface Preventable { preventDefault(): void }

/** The way out: one question, one orderly stop, and what comes after it. */
export function createEnding(o: EndingOptions) {
  let stage: 'running' | 'stopping' | 'stopped' = 'running'
  let requested = -Infinity
  let agreed = -Infinity
  let asking = false
  let last: { at: number; run: () => boolean } | undefined
  let again: string[] | undefined
  const recent = (time: number) => Date.now() - time < PATIENCE

  function stop(then: () => void): void {
    stage = 'stopping'
    const done = () => { stage = 'stopped'; then() }
    o.stop().then(done, done)
  }

  return {
    /** The user wants to quit; windows may still be asking. */
    get requested() { return recent(requested) },
    beforeQuit(e: Preventable): void {
      requested = Date.now()
      if (stage !== 'running' || !o.active() || recent(agreed)) return
      e.preventDefault()
      if (asking) return
      asking = true
      void o.ask().then(yes => {
        asking = false
        if (yes) { agreed = Date.now(); o.quit() } else { requested = -Infinity; last = undefined }
      })
    },
    willQuit(e: Preventable): void {
      if (stage === 'stopped') return
      e.preventDefault()
      if (stage === 'stopping') return
      const { run } = last && recent(last.at) ? last : {}
      stop(() => {
        if (run?.()) return
        if (again) o.restart(again)
        o.quit()
      })
    },
    /** Quits, then calls `run` in place of the end, for example to start an installer. It returns true when it ends the application itself. */
    endWith(run: () => boolean): void {
      last = { at: Date.now(), run }
      o.quit()
    },
    /** A second start while this one is ending: returns true and starts the application once more afterwards. */
    startAgain(args: string[]): boolean {
      if (stage === 'running') return false
      again = [...again ?? [], ...args]
      return true
    },
    /** The system is shutting down: there is no time for questions. */
    shutdown(): void { if (stage === 'running') stop(o.exit) },
  }
}
