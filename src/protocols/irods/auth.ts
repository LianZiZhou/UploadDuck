import { createHash } from 'node:crypto'
import { BackendError } from '../../core/errors.ts'
import type { Scheme } from './config.ts'
import type { IrodsConnection } from './connection.ts'
import { applyPatch, pointerValue } from './json-patch.ts'
import { pack, textOf } from './packing.ts'

const CHALLENGE_LENGTH = 64
const MAX_PASSWORD_LENGTH = 50
/** The plug-in interface takes at most this many characters of `key=value;` text. */
const MAX_CONTEXT = 1088
/** A dialog this long is a server that never finishes. */
const MAX_ROUNDS = 200

export interface Login {
  user: string
  zone: string
  scheme: Scheme
  password: string
  tokenHours?: number | undefined
  signal?: AbortSignal | undefined
  /** Asks the user a question of the server's PAM stack. */
  ask(question: string, secret: boolean): Promise<string>
}

/** MD5 over the challenge and the padded password. Zero bytes are replaced because the server compares C strings. */
export function nativeResponse(challenge: Uint8Array, password: string): Buffer {
  const input = Buffer.alloc(CHALLENGE_LENGTH + MAX_PASSWORD_LENGTH)
  Buffer.from(challenge).copy(input, 0, 0, CHALLENGE_LENGTH)
  input.write(password, CHALLENGE_LENGTH, 'utf8')
  const digest = createHash('md5').update(input).digest()
  digest.forEach((b, i) => { if (!b) digest[i] = 1 })
  return digest
}

export async function loginNative(connection: IrodsConnection, login: Pick<Login, 'user' | 'zone' | 'signal'>, password: string): Promise<void> {
  const { user, zone, signal } = login
  if (Buffer.byteLength(password) > MAX_PASSWORD_LENGTH) throw new BackendError('login-failure', `iRODS passwords have at most ${MAX_PASSWORD_LENGTH} characters.`)
  if (connection.atLeast(4, 3, 0)) {
    const request = { scheme: 'native', user_name: user, zone_name: zone }
    const { request_result: challenge } = await connection.callJson('AUTHENTICATION', { ...request, next_operation: 'auth_agent_auth_request' }, { signal })
    if (typeof challenge !== 'string') throw noChallenge()
    const digest = nativeResponse(Buffer.from(challenge), password).toString('base64')
    await connection.callJson('AUTHENTICATION', { ...request, digest, next_operation: 'auth_agent_auth_response' }, { signal })
  } else {
    const { body } = await connection.call('AUTH_REQUEST', '', { signal })
    const challenge = Buffer.from(textOf(body, 'challenge'), 'base64')
    if (!challenge.length) throw noChallenge()
    await connection.call('AUTH_RESPONSE', pack('authResponseInp_PI', [
      ['response', nativeResponse(challenge, password).toString('base64')], ['username', `${user}#${zone}`],
    ]), { signal })
  }
}

function noChallenge(): BackendError { return new BackendError('interoperability', 'The server sent no authentication challenge') }

/** Exchanges PAM credentials for a time-limited password that is used with the native scheme. */
export async function obtainToken(connection: IrodsConnection, login: Login): Promise<string> {
  if (!connection.secure) throw new BackendError('ssl-failure', 'PAM authentication requires an encrypted connection to the server')
  const token = login.scheme === 'pam_interactive' ? await converse(connection, login)
    : connection.atLeast(4, 3, 0) ? await pamPassword(connection, login) : await pamLegacy(connection, login)
  if (typeof token !== 'string' || !token) throw new BackendError('interoperability', 'The server issued no PAM token')
  return token
}

async function pamPassword(connection: IrodsConnection, { user, zone, password, tokenHours, signal }: Login): Promise<unknown> {
  const reply = await connection.callJson('AUTHENTICATION', {
    scheme: 'pam_password', user_name: user, zone_name: zone, a_pw: password, ...(tokenHours && { a_ttl: String(tokenHours) }), next_operation: 'auth_agent_auth_request',
  }, { signal })
  return reply.request_result
}

async function pamLegacy(connection: IrodsConnection, { user, password, tokenHours = 0, signal }: Login): Promise<unknown> {
  const context = `a_user=${user};a_pw=${password.replace(/[\\;=]/g, '\\$&')};a_ttl=${tokenHours}`
  if (Buffer.byteLength(context) < MAX_CONTEXT) {
    const { body } = await connection.call('AUTH_PLUG_REQ', pack('authPlugReqInp_PI', [['auth_scheme_', 'pam'], ['context_', context]]), { signal })
    return textOf(body, 'result_')
  }
  const { body } = await connection.call('PAM_AUTH_REQUEST', pack('pamAuthRequestInp_PI', [['pamUser', user], ['pamPassword', password], ['timeToLive', tokenHours]]), { signal })
  return textOf(body, 'irodsPamPassword')
}

/**
 * `pam_interactive`: the server walks through its PAM stack and names the next step in `next_operation`. Answers it
 * wants to see again are kept in the document `pstate`, which it edits with JSON patches.
 */
async function converse(connection: IrodsConnection, login: Login): Promise<unknown> {
  if (!connection.atLeast(4, 3, 0)) throw new BackendError('unsupported', 'Interactive PAM authentication requires iRODS 4.3 or later')
  const { signal } = login
  let known = login.password
  let state: Record<string, unknown> = await connection.callJson('AUTHENTICATION', {
    scheme: 'pam_interactive', user_name: login.user, zone_name: login.zone, pstate: {}, pdirty: false,
    ...(login.tokenHours && { a_ttl: String(login.tokenHours) }), next_operation: 'auth_agent_auth_request',
  }, { signal })
  const proceed = async (changes: Record<string, unknown> = {}): Promise<void> => {
    state = await connection.callJson('AUTHENTICATION', { ...state, ...changes, next_operation: 'auth_agent_auth_response' }, { signal })
  }
  await proceed()
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const operation = state.next_operation
    const message = record(state.msg)
    switch (operation) {
      case 'next': case 'running': case 'ready': case 'response':
        await proceed(patched(state, message, typeof state.resp === 'string' ? state.resp : ''))
        break
      case 'waiting': case 'waiting_pw': {
        const secret = operation === 'waiting_pw'
        let answer: string
        if (typeof message.retrieve === 'string') answer = pointerValue(state.pstate, message.retrieve)
        else if (secret && known) { answer = known; known = '' }
        else {
          const preset = typeof message.default_path === 'string' ? pointerValue(state.pstate, message.default_path) : ''
          answer = await login.ask(typeof message.prompt === 'string' && message.prompt.trim() ? message.prompt.trim() : secret ? 'Password' : 'Input', secret) || preset
        }
        await proceed({ ...patched(state, message, answer), resp: answer })
        break
      }
      case 'authenticated': return state.request_result
      case 'not_authenticated': throw new BackendError('login-failure', 'The user name or password is not correct.')
      case 'timeout': throw new BackendError('login-failure', 'The server stopped waiting for an answer.')
      case 'error': throw new BackendError('login-failure', 'The server reported an authentication error.')
      default: throw new BackendError('interoperability', `Unknown authentication step ${String(operation).slice(0, 64)}`)
    }
  }
  throw new BackendError('interoperability', 'The authentication dialog does not end')
}

function patched(state: Record<string, unknown>, message: Record<string, unknown>, answer: string): Record<string, unknown> {
  if (!Array.isArray(message.patch) || !message.patch.length) return {}
  const { patch, ...rest } = message
  return { pstate: applyPatch(state.pstate ?? {}, patch as unknown[], answer), pdirty: true, msg: rest }
}

function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' ? value as Record<string, unknown> : {} }
