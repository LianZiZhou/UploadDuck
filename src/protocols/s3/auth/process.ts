import { exec } from 'node:child_process'
import { BackendError } from '../../../core/errors.ts'
import type { AwsCredentials } from './types.ts'

/** Processes may open a browser themselves, so give the user time. */
const TIMEOUT = 5 * 60_000

/** Runs the `credential_process` of a profile. The command line comes from the user's own configuration file. */
export async function processCredentials(command: string, signal?: AbortSignal): Promise<AwsCredentials> {
  const output = await new Promise<string>((resolve, reject) => {
    exec(command, { timeout: TIMEOUT, maxBuffer: 1024 * 1024, windowsHide: true, ...(signal && { signal }) }, (e, stdout, stderr) => {
      if (!e) return resolve(stdout)
      if (signal?.aborted) return reject(new BackendError('canceled'))
      const reason = stderr.trim().split(/\r?\n/).pop()?.slice(0, 200)
      reject(new BackendError('login-failure', `The credential process failed${reason ? `: ${reason}` : '.'}`))
    })
  })
  let c: { Version?: number; AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: string }
  // The output is not repeated in messages, it may contain keys.
  try { c = JSON.parse(output) as typeof c } catch { throw new BackendError('login-failure', 'The credential process returned invalid JSON.') }
  if (c?.Version !== 1 || !c.AccessKeyId || !c.SecretAccessKey) throw new BackendError('login-failure', 'The credential process returned no credentials in version 1 format.')
  const expiresAt = Date.parse(c.Expiration ?? '')
  if (expiresAt <= Date.now()) throw new BackendError('login-failure', 'The credential process returned expired credentials.')
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, ...(c.SessionToken && { sessionToken: c.SessionToken }), ...(Number.isFinite(expiresAt) && { expiresAt }) }
}
