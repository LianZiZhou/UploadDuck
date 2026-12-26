import { BackendError } from '../../core/errors.ts'

/** Detects data connections without progress. */
export function createWatchdog(timeout: number, onStalled: (e: BackendError) => void) {
  let timer: NodeJS.Timeout | undefined
  return {
    /** Starts or restarts the clock. */
    start(): void {
      if (timer) timer.refresh()
      else timer = setTimeout(() => onStalled(new BackendError('connection-timeout', 'The data transfer has stalled')), timeout)
    },
    stop(): void {
      clearTimeout(timer)
      timer = undefined
    },
  }
}
