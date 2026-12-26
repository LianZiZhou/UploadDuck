import { BackendError } from '../../../core/errors.ts'
import { awsCodeOf } from './client.ts'
import { isMfaRejected } from './sts.ts'
import type { Mfa } from './sts.ts'
import type { AuthEnv } from './types.ts'
import { remember } from './settings.ts'

type Choice = { id: string; label: string }

/** Asks for one value; `choices` turns the field into a drop-down. */
export async function askFor(env: AuthEnv, title: string, reason: string, label: string, options: { value?: string; choices?: Choice[]; secret?: boolean } = {}): Promise<string> {
  const { value, choices, secret } = options
  if (secret) return (await env.context.login.prompt(env.host, env.descriptor, { title, reason, fields: { password: { label, secret } } })).password?.trim() ?? ''
  const answer = await env.context.login.prompt(env.host, env.descriptor, {
    title, reason, fields: { username: { label, ...(value !== undefined && { value }), ...(choices && { choices }) } },
  })
  const text = answer.username?.trim() ?? ''
  return choices?.find(c => c.id === text || c.label === text)?.id ?? text
}

/** Runs `attempt` with a code of the MFA device and asks again while the code is rejected. Asks for the device too when only a suggestion is known. */
export async function withMfa<T>(env: AuthEnv, known: { serial?: string; suggestion?: string }, reason: string, attempt: (mfa: Mfa) => Promise<T>): Promise<T> {
  const { serial } = known
  for (let message = reason, device = serial ?? known.suggestion; ;) {
    const answer = await env.context.login.prompt(env.host, env.descriptor, {
      title: 'Multi-Factor Authentication', reason: message,
      fields: {
        ...(!serial && { username: { label: 'MFA Device Identifier', ...(device && { value: device }) } }),
        password: { label: 'MFA Authentication Code', secret: false },
      },
    })
    device = serial ?? answer.username?.trim()
    const code = answer.password?.replace(/\s+/g, '') ?? ''
    if (!device || !code) { message = 'Enter the MFA device identifier and its current code.'; continue }
    if (!/^\d{6}$/.test(code)) { message = 'The code of an MFA device has six digits.'; continue }
    try {
      const result = await attempt({ serial: device, code })
      if (!serial) remember(env, { mfa_serial: device })
      return result
    } catch (e) {
      // An identifier entered here may be malformed.
      if (!isMfaRejected(e) && (serial || awsCodeOf(e) !== 'ValidationError')) throw e
      message = (e as BackendError).message
    }
  }
}
