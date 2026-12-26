import type { Credentials, LoginPrompt } from '../../../core/contracts/index.ts'

export interface LoginState { username: string; password: string; anonymous: boolean; identityFile: string; clientCertificate: string; save: boolean }

/** Only the fields that were shown and filled in are returned. */
export function loginAnswer(fields: LoginPrompt['fields'], s: LoginState): Credentials {
  if (fields.anonymous && s.anonymous) return { username: 'anonymous', anonymous: true }
  return {
    ...(fields.username && { username: fields.username.choices ? s.username : s.username.trim() }),
    ...(fields.password && { password: s.password }),
    ...(fields.identity && s.identityFile && { identityFile: s.identityFile }),
    ...(fields.certificate && s.clientCertificate && { clientCertificate: s.clientCertificate }),
    ...(fields.save && { save: s.save }),
  }
}
