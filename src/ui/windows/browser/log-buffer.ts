import type { TranscriptKind } from '../../../core/contracts/index.ts'

export interface LogLine { id: number; kind: TranscriptKind; text: string; time: number }
export interface LogBuffer { add(kind: TranscriptKind, text: string): void; clear(): void; lines(): LogLine[]; subscribe(listener: () => void): () => void }

/** Transcript of one window. Busy connections log hundreds of lines per second, so listeners run at most once per `interval`. */
export function createLogBuffer(limit = 5000, interval = 100): LogBuffer {
  let lines: LogLine[] = []
  let snapshot = lines
  let next = 1
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()
  const flush = () => { timer = undefined; snapshot = lines = lines.slice(-limit); for (const l of [...listeners]) l() }
  return {
    add(kind, text) {
      for (const line of text.split(/\r\n|\r|\n/)) lines.push({ id: next++, kind, text: line, time: Date.now() })
      if (lines.length > limit * 2) lines = lines.slice(-limit)
      timer ??= setTimeout(flush, interval)
    },
    clear() { lines = []; clearTimeout(timer); flush() },
    lines: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
