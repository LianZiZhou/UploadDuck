import type { AuthEnv } from './types.ts'

/** First non-empty value of the bookmark, connection profile or preferences. */
export function setting(env: AuthEnv, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = (env.host.custom?.[key] ?? env.context.options.get(key))?.trim()
    if (value) return value
  }
  return undefined
}

/** Keeps an answer of the user in the bookmark, so that the next connection does not ask again. Not for secrets. */
export function remember(env: AuthEnv, values: Record<string, string>): void {
  env.host.custom = { ...env.host.custom, ...values }
}

export const roleOf = (env: AuthEnv): string | undefined => setting(env, 's3.assumerole.rolearn', 'role_arn') ?? (env.host.role?.trim() || undefined)
export const mfaOf = (env: AuthEnv): string | undefined => setting(env, 's3.assumerole.mfa', 'mfa_serial')
