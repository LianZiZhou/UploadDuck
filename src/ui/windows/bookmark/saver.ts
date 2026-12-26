export interface Saver<T> {
  /** Saves the value unless a newer one follows shortly. */
  schedule(value: T): void
  /** Saves now and resolves when everything is stored. */
  flush(): Promise<void>
  readonly busy: boolean
}

/** Writes the latest value after a pause in typing; writes never overlap. */
export function createSaver<T>(save: (value: T) => Promise<unknown>, onError: (error: unknown) => void, delay = 400): Saver<T> {
  let pending: { value: T; timer: ReturnType<typeof setTimeout> } | undefined
  let chain = Promise.resolve()
  let running = 0
  const start = () => {
    if (!pending) return
    const { value, timer } = pending
    clearTimeout(timer)
    pending = undefined
    running++
    chain = chain.then(() => save(value)).then(() => {}, onError).finally(() => { running-- })
  }
  return {
    schedule(value) {
      if (pending) clearTimeout(pending.timer)
      pending = { value, timer: setTimeout(start, delay) }
    },
    flush() { start(); return chain },
    get busy() { return pending !== undefined || running > 0 },
  }
}
