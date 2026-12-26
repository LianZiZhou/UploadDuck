import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { BackendError, toBackendError } from '../errors.ts'

/** Runs a helper program and returns its standard output. */
export function run(file: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (e, stdout) => { if (e) reject(e); else resolve(stdout) })
  })
}

/** Starts an application that outlives this process. */
export function launch(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (e: unknown) => reject(toBackendError(e, { path: file }))
    let child: ChildProcess
    try {
      child = process.platform === 'win32' && /\.(cmd|bat)$/i.test(file) ? spawnBatch(file, args) : spawn(file, args, { detached: true, stdio: 'ignore' })
    } catch (e) { return failed(e) }
    child.once('error', failed)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/** Batch files need the command interpreter, which must not find anything to interpret in a file name from a server. */
function spawnBatch(file: string, args: string[]): ChildProcess {
  const quote = (text: string) => {
    if (/["\u0000-\u001f]/.test(text)) throw new BackendError('invalid-filename', 'This name cannot be passed to a batch file', { path: text })
    // Quotes protect everything but variables. An empty piece of one after each percent sign keeps it from starting a name.
    return `"${text.replaceAll('%', '%%cd:~,%')}"`
  }
  const interpreter = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\cmd.exe')
  // Without start scripts and delayed expansion, which would replace `!name!`.
  return spawn(interpreter, ['/e:on', '/v:off', '/d', '/s', '/c', `"${[file, ...args].map(quote).join(' ')}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true })
}
