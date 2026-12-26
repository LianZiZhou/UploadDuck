import { execFile, spawn } from 'node:child_process'
import { toBackendError } from '../errors.ts'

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
    const child = spawn(file, args, { detached: true, stdio: 'ignore' })
    child.once('error', e => reject(toBackendError(e, { path: file })))
    child.once('spawn', () => { child.unref(); resolve() })
  })
}
