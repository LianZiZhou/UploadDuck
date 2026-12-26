export interface Saver<T> {
  /** Saves the value unless a newer one follows shortly. */
  schedule(value: T): void
  /** Saves now and resolves when everything is stored. */
  flush(): Promise<void>
  /** The window is closing: sends what is left at once, since nothing that waits for an answer would be sent anymore. */
  leave(): void
  readonly busy: boolean
}

/** Writes the latest value after a pause in typing; writes only overlap when the window closes. */
export function createSaver<T>(save: (value: T) => Promise<unknown>, onError: (error: unknown) => void, delay = 400): Saver<T> {
  /** Not sent yet. */
  let pending: { value: T } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let chain = Promise.resolve()
  let running = 0
  function send(): Promise<void> {
    clearTimeout(timer)
    if (!pending) return Promise.resolve()
    const { value } = pending
    pending = undefined
    running++
    return save(value).then(() => {}, onError).finally(() => { running-- })
  }
  function flush(): Promise<void> {
    clearTimeout(timer)
    if (pending) chain = running ? chain.then(send) : send()
    return chain
  }
  return {
    schedule(value) {
      clearTimeout(timer)
      pending = { value }
      timer = setTimeout(() => { void flush() }, delay)
    },
    flush,
    leave() { void send() },
    get busy() { return pending !== undefined || running > 0 },
  }
}
