import fs from 'node:fs'
import path from 'node:path'
import type { Logger } from '../contracts/context.ts'
import { redactData } from './redact.ts'

export { redactData, redactText } from './redact.ts'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export interface LoggerOptions {
  /** Default `info`. */
  level?: LogLevel
  /** Receives finished lines without line break; secrets are already masked. */
  write: (line: string, level: LogLevel) => void
}
export interface LevelLogger extends Logger { level: LogLevel }
export interface FileLoggerOptions {
  directory: string
  /** File name without extension, default `uploadduck`. Every process needs its own. */
  name?: string
  level?: LogLevel
  /** Bytes per file, default 5 MB. */
  maxSize?: number
  /** Number of old files to keep (`<name>.1.log` is the newest), default 4. */
  maxFiles?: number
}
export interface FileLogger extends LevelLogger {
  readonly file: string
  /** Resolves when all lines are on disk. */
  flush(): Promise<void>
  close(): Promise<void>
}

const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error']
/** For the `logging.level` preference. */
export function parseLogLevel(value: string | undefined): LogLevel {
  const level = value?.trim().toLowerCase() as LogLevel
  return LEVELS.includes(level) ? level : 'info'
}

export function createLogger(options: LoggerOptions): LevelLogger {
  const log = (level: LogLevel) => (message: string, data?: Record<string, unknown>): void => {
    if (LEVELS.indexOf(level) < LEVELS.indexOf(logger.level)) return
    const text = String(redactData(message)).replace(/[\r\n]+\s*/g, ' | ')
    const extra = data === undefined ? '' : ' ' + stringify(data)
    // An entry is one line without control characters, whatever a server puts into its messages.
    options.write(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${text}${extra}`.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ''), level)
  }
  const logger: LevelLogger = { level: options.level ?? 'info', debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') }
  return logger
}

function stringify(data: unknown): string {
  try { return JSON.stringify(redactData(data)) } catch (e) { return `[unprintable: ${String(e)}]` }
}

/** Appends to `<name>.log` and rotates by size. Failures to write never reach the caller. */
export function createFileLogger(options: FileLoggerOptions): FileLogger {
  const { directory, name = 'uploadduck', maxSize = 5 * 1024 * 1024, maxFiles = 4 } = options
  const file = path.join(directory, `${name}.log`)
  const old = (n: number) => path.join(directory, `${name}.${n}.log`)
  let pending: string[] = []
  let writing: Promise<void> | undefined
  let size: number | undefined
  let closed = false

  async function rotate(): Promise<void> {
    if (maxFiles < 1) return fs.promises.rm(file, { force: true })
    for (let n = maxFiles - 1; n >= 1; n--) await fs.promises.rename(old(n), old(n + 1)).catch(() => undefined)
    await fs.promises.rename(file, old(1))
  }
  async function write(): Promise<void> {
    while (pending.length) {
      const lines = pending
      pending = []
      const data = Buffer.from(lines.join('\n') + '\n')
      try {
        if (size === undefined) {
          await fs.promises.mkdir(directory, { recursive: true })
          size = (await fs.promises.stat(file).catch(() => undefined))?.size ?? 0
        }
        // A reader may block the rename on Windows; then the file keeps growing until the next attempt.
        if (size > 0 && size + data.length > maxSize) await rotate().then(() => { size = 0 }, () => undefined)
        await fs.promises.appendFile(file, data, { mode: 0o600 })
        size += data.length
      } catch { size = undefined }
    }
  }
  const flush = async (): Promise<void> => { while (writing) await writing }
  // Lines written right before a crash are the interesting ones.
  const onExit = () => { if (pending.length) try { fs.appendFileSync(file, pending.join('\n') + '\n', { mode: 0o600 }) } catch { /* nowhere left to report */ } }
  process.on('exit', onExit)

  const logger = createLogger({
    ...(options.level && { level: options.level }),
    write: line => {
      if (closed) return
      pending.push(line)
      // Deferred, so that a burst of lines becomes one write.
      writing ??= new Promise<void>(resolve => setImmediate(resolve)).then(write).finally(() => { writing = undefined })
    },
  })
  return Object.assign(logger, { file, flush, close: async () => { closed = true; await flush(); process.off('exit', onExit) } })
}
