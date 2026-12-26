import { BackendError } from '../../core/errors.ts'
import type { S3Session } from './session.ts'

/** Value of the `x-amz-mfa` header. A token is valid for one request only, so the result must not be stored. */
export async function promptMfa(s: S3Session, signal?: AbortSignal): Promise<string> {
  const serial = s.mfaSerial
  const { username, password } = await s.context.login.prompt(s.host, s.descriptor, {
    title: 'Provide additional login credentials',
    reason: 'Multi-Factor Authentication is required to delete versions in this bucket.',
    fields: { username: { label: 'MFA Authentication Device Serial Number', ...(serial && { value: serial }) }, password: { label: 'MFA Authentication Code' } },
  })
  if (signal?.aborted) throw new BackendError('canceled')
  if (!username?.trim() || !password?.trim()) throw new BackendError('login-canceled')
  s.mfaSerial = username.trim()
  return `${username.trim()} ${password.trim()}`
}
