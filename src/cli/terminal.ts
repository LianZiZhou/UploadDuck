import { openSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { ReadStream } from 'node:tty'
import { BackendError } from '../core/errors.ts'
import { Mutex } from '../core/util/async.ts'
import { fit, oneLine, printable, printableLines } from './format.ts'

/** Results go to standard output, everything else to standard error. */
export interface Terminal {
  /** Somebody can answer questions. */
  readonly interactive: boolean
  /** Progress can be shown in a line that changes. */
  readonly live: boolean
  /** One result. Resolves when more can be written. */
  print(line: string): Promise<void>
  /** A remote name for `print`: without control characters for people, unchanged for other programs except for line breaks. */
  name(text: string): string
  message(text: string): void
  /** Replaces the changing line; undefined removes it. */
  status(text: string | undefined): void
  /** Undefined when the user ends the input. */
  ask(question: string, options?: { secret?: boolean; signal?: AbortSignal | undefined }): Promise<string | undefined>
  flush(): Promise<void>
}

/** `signal` withdraws all questions. `onInterrupt` is called for Ctrl+C during one, when the terminal does not turn it into a signal. */
export function createTerminal(o: { signal: AbortSignal; onInterrupt: () => void }): Terminal {
  const { stdout, stderr } = process
  const mutex = new Mutex()
  let shown = ''
  let asking = false
  const input = openInput()
  const clear = () => { if (shown) { stderr.write('\r\x1b[K'); shown = '' } }
  const drained = (stream: NodeJS.WriteStream) => new Promise<void>(resolve => {
    if (!stream.writableNeedDrain) return resolve()
    const done = () => { stream.off('drain', done); stream.off('close', done); stream.off('error', done); resolve() }
    stream.on('drain', done).on('close', done).on('error', done)
  })

  const terminal: Terminal = {
    interactive: input !== undefined && stderr.isTTY === true,
    live: stderr.isTTY === true && process.env.TERM !== 'dumb',
    async print(line) {
      if (stdout.isTTY) clear()
      if (!stdout.write(line + '\n')) await drained(stdout)
    },
    name: text => stdout.isTTY ? printable(text) : oneLine(text),
    message(text) {
      const status = shown
      clear()
      stderr.write(printableLines(text) + '\n')
      if (status && !asking) terminal.status(status)
    },
    status(text) {
      if (!terminal.live || asking) return
      const line = text === undefined ? '' : fit(printable(text), (stderr.columns || 80) - 1)
      if (line === shown) return
      stderr.write(line ? `\r${line}\x1b[K` : '\r\x1b[K')
      shown = line
    },
    ask: (question, { secret = false, signal: withdrawn } = {}) => mutex.run(async () => {
      const signal = withdrawn ? AbortSignal.any([withdrawn, o.signal]) : o.signal
      if (signal.aborted) throw new BackendError('canceled')
      if (!input) return undefined
      clear()
      asking = true
      try { return await readLine(input, printableLines(question), secret, signal, o.onInterrupt) } finally { asking = false }
    }),
    // Pipes are asynchronous on Windows: ending the process would cut the output off.
    async flush() { await Promise.all([stdout, stderr].map(stream => new Promise<void>(resolve => { stream.write('', () => resolve()) }))) },
  }
  return terminal
}

interface Input { open(): ReadStream; close(stream: ReadStream): void }

function openInput(): Input | undefined {
  const { stdin } = process
  if (stdin.isTTY) return { open: () => stdin, close: () => { stdin.pause() } }
  // The packaged application is a program for windows: it gets the console for output only, but can open it for input.
  if (process.platform !== 'win32' || !process.versions.electron || !process.stderr.isTTY) return undefined
  const open = () => new ReadStream(openSync('\\\\.\\CONIN$', 'r+'))
  try { open().destroy() } catch { return undefined }
  return { open, close: stream => { stream.destroy() } }
}

function readLine(input: Input, question: string, secret: boolean, signal: AbortSignal, onInterrupt: () => void): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const stream = input.open()
    const last = question.lastIndexOf('\n') + 1
    // The line editor echoes what is typed to its output.
    const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() })
    process.stderr.write(secret ? question : question.slice(0, last))
    const editor = createInterface({ input: stream, output: secret ? nowhere : process.stderr, terminal: true, historySize: 0, prompt: secret ? '' : question.slice(last) })
    editor.prompt()
    let settled = false
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      editor.close()
      input.close(stream)
      settle()
    }
    const onAbort = () => finish(() => { process.stderr.write('\n'); reject(new BackendError('canceled')) })
    signal.addEventListener('abort', onAbort, { once: true })
    editor.on('line', line => { if (secret) process.stderr.write('\n'); finish(() => resolve(line)) })
    editor.on('SIGINT', () => { onInterrupt(); onAbort() })
    editor.on('close', () => finish(() => { process.stderr.write('\n'); resolve(undefined) }))
  })
}
