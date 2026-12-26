import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { BackendError } from '../../../core/errors.ts'
import type { AwsCredentials } from './types.ts'

/** Processes may open a browser themselves, so give the user time. */
const TIMEOUT = 5 * 60_000
const OUTPUT_LIMIT = 1024 * 1024

/** Ends the shell together with the program it runs. */
function stop(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill())
  else try { process.kill(-child.pid, 'SIGKILL') } catch { /* it has ended meanwhile */ }
}

/** Output of a command line of the user's own configuration file. */
function run(command: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BackendError('canceled'))
    // A process group of its own can be ended as a whole on POSIX systems.
    const child = spawn(command, { shell: true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    let [output, errors] = ['', '']
    const finish = (error?: BackendError) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (!error) return resolve(output)
      stop(child)
      reject(error)
    }
    const onAbort = () => finish(new BackendError('canceled'))
    const timer = setTimeout(() => finish(new BackendError('login-failure', 'The credential process did not end in time.')), TIMEOUT)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8').on('data', (text: string) => { if ((output += text).length > OUTPUT_LIMIT) finish(new BackendError('login-failure', 'The credential process returned invalid JSON.')) })
    child.stderr.setEncoding('utf8').on('data', (text: string) => { errors = (errors + text).slice(-4096) })
    child.once('error', e => finish(new BackendError('login-failure', `The credential process failed: ${e.message}`)))
    child.once('close', code => {
      if (code === 0) return finish()
      const reason = errors.trim().split(/\r?\n/).pop()?.slice(0, 200)
      finish(new BackendError('login-failure', reason ? `The credential process failed: ${reason}` : 'The credential process failed.'))
    })
  })
}

/** Runs the `credential_process` of a profile. */
export async function processCredentials(command: string, signal?: AbortSignal): Promise<AwsCredentials> {
  const output = await run(command, signal)
  let c: { Version?: number; AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: string }
  // The output is not repeated in messages, it may contain keys.
  try { c = JSON.parse(output) as typeof c } catch { throw new BackendError('login-failure', 'The credential process returned invalid JSON.') }
  if (c?.Version !== 1 || !c.AccessKeyId || !c.SecretAccessKey) throw new BackendError('login-failure', 'The credential process returned no credentials in version 1 format.')
  const expiresAt = Date.parse(c.Expiration ?? '')
  if (expiresAt <= Date.now()) throw new BackendError('login-failure', 'The credential process returned expired credentials.')
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, ...(c.SessionToken && { sessionToken: c.SessionToken }), ...(Number.isFinite(expiresAt) && { expiresAt }) }
}
